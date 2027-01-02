import {it,expect,describe} from 'vitest';
import {createHuffyuvDecoder,createHuffyuvEncoder,generateBitsTable,huffGenLenTable,HuffyuvError,readLenTable,storeTable} from '@edge-ffmpeg/avcodec';
import type {HuffyuvCodec,HuffyuvPredictor} from '@edge-ffmpeg/avcodec';
import {AviDemuxError,AviMuxError,isAviSignature,muxAviVideo,muxEncodedVideo,openAviVideo,planAviVideo} from '@edge-ffmpeg/containers';
import type {AviCodedVideoStream as AviVideoStream} from '@edge-ffmpeg/containers';
import {parseArgv} from '@edge-ffmpeg/cli';
import {ffvhuffFormats,frameAt,huffyuvFormats,prng,rawFrames} from '../helpers/huffyuv-cases.js';

/** Independent canonical restatement: longest codes first, counting up, halving when the length shrinks. */
function naiveCodes(len:Uint8Array):Map<number,string>{
 const order=[...len.keys()].filter(i=>len[i]!>0).sort((a,b)=>len[b]!-len[a]!||a-b),codes=new Map<number,string>();
 let code=0n,previous=order.length?len[order[0]!]!:0;
 for(const symbol of order){const l=len[symbol]!;code>>=BigInt(previous-l);previous=l;codes.set(symbol,code.toString(2).padStart(l,'0'));code++;}
 return codes;
}
/** Naive weighted Huffman cost by repeatedly merging the two smallest weights. */
function huffmanCost(weights:number[]):number{const list=[...weights];let cost=0;while(list.length>1){list.sort((a,b)=>a-b);const merged=list.shift()!+list.shift()!;cost+=merged;list.push(merged);}return cost;}
function naiveLengths(extradata:Uint8Array,count:number):Uint8Array[]{
 const tables:Uint8Array[]=[];let at=4;
 for(let t=0;t<count;t++){const len=new Uint8Array(256);let i=0;while(i<256){const byte=extradata[at++]!;let repeat=byte>>5;if(!repeat)repeat=extradata[at++]!;for(let k=0;k<repeat;k++)len[i++]=byte&31;}tables.push(len);}
 return tables;
}
/** Bit-string restatement of ffvhuff version-3 left prediction with static tables. */
function naiveFfvhuffLeft(frame:ReturnType<typeof frameAt>,planes:number,extradata:Uint8Array,shift:[number,number]):Uint8Array{
 const codes=naiveLengths(extradata,planes).map(naiveCodes);let bits='';
 for(let p=0;p<planes;p++){
  const chroma=p===1||p===2,w=chroma?frame.width>>shift[0]:frame.width,h=chroma?frame.height>>shift[1]:frame.height;let left=0;
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const value=frame.planes[p]![y*frame.linesizes[p]!+x]!;bits+=codes[p]!.get((value-left)&255)!;left=value;}
 }
 const words=Math.floor(Math.floor((bits.length+31)/8)/4);bits=bits.padEnd(words*32,'0');
 const out=new Uint8Array(words*4);for(let w=0;w<words;w++)for(let b=0;b<4;b++)out[w*4+3-b]=parseInt(bits.slice(w*32+b*8,w*32+b*8+8),2);
 return out;
}

describe('Huffman tables',()=>{
 it('generates complete prefix-free length tables that are optimal for the offset weights',()=>{
  const random=prng(7);
  for(let trial=0;trial<40;trial++){
   const stats=Array.from({length:256},(_,i)=>trial%4===0?0:trial%4===1?Math.trunc(100000000/(Math.min(i,256-i)**2+1)):random()%(trial*50+1));
   const len=huffGenLenTable(stats,256),bits=generateBitsTable(len,256);
   let kraft=0;for(const l of len){expect(l).toBeGreaterThan(0);expect(l).toBeLessThan(32);kraft+=2**-l;}
   expect(kraft).toBe(1);
   expect(len.reduce((sum,l,i)=>sum+l*(stats[i]!*16384+1),0)).toBe(huffmanCost(stats.map(s=>s*16384+1)));
   const naive=naiveCodes(len);for(let i=0;i<256;i++)expect(bits[i]!.toString(2).padStart(len[i]!,'0')).toBe(naive.get(i));
   const stored:number[]=[];storeTable(len,256,stored);const round=new Uint8Array(256);expect(readLenTable(round,Uint8Array.from(stored),0,stored.length,256)).toBe(stored.length);expect(round).toEqual(len);
  }
 });
 it('retries with larger offsets until every code is shorter than 32 bits',()=>{
  const fib=[1,1];for(let i=2;i<45;i++)fib.push(fib[i-1]!+fib[i-2]!);const stats=Array.from({length:256},(_,i)=>i<45?fib[i]!:0);
  const len=huffGenLenTable(stats,256);expect(Math.max(...len)).toBeLessThan(32);expect(len.reduce((s,l)=>s+2**-l,0)).toBe(1);
 });
 it('rejects malformed, oversubscribed and inexact tables',()=>{
  expect(()=>readLenTable(new Uint8Array(256),Uint8Array.from([0x08]),0,1,256)).toThrow(HuffyuvError);
  expect(()=>readLenTable(new Uint8Array(256),Uint8Array.from([0x08,255,0x08,255]),0,4,256)).toThrow('Error reading huffman table');
  expect(()=>generateBitsTable(new Uint8Array(256).fill(7),256)).toThrow('Error generating huffman table');
  expect(()=>generateBitsTable(Uint8Array.from([1,1,1,1]),4)).toThrow('Error generating huffman table');
  expect(()=>huffGenLenTable([2**60,1],2)).toThrow(HuffyuvError);
  expect(()=>storeTable(new Uint8Array(4),4,[])).toThrow(HuffyuvError);
 });
});

describe('HuffYUV encoder',()=>{
 it('matches a naive bit-string restatement of ffvhuff left prediction',()=>{
  for(const [pixelFormat,planes,shift]of [['gray',1,[0,0]],['yuv444p',3,[0,0]],['gbrp',3,[0,0]],['yuva420p',4,[1,1]]] as const)for(const [w,h]of [[1,1],[5,3],[33,7]] as const){
   const raw=rawFrames(pixelFormat,w,h,1,'noise'),frame=frameAt(raw,pixelFormat,w,h,0),encoder=createHuffyuvEncoder({codec:'ffvhuff',width:w,height:h,pixelFormat,maxPacketBytes:1<<20});
   expect(encoder.encode(frame)).toEqual(naiveFfvhuffLeft(frame,planes,encoder.extradata,[...shift]));
  }
 });
 it('writes the documented extradata header bytes',()=>{
  const header=(codec:HuffyuvCodec,pixelFormat:string,predictor:HuffyuvPredictor=0,context=false,interlaced=false)=>Array.from(createHuffyuvEncoder({codec,width:16,height:16,pixelFormat,predictor,context,interlaced,maxPacketBytes:1<<20}).extradata.subarray(0,4));
  expect(header('huffyuv','yuv422p')).toEqual([0,16,0x20,0]);
  expect(header('huffyuv','rgb24',1)).toEqual([65,24,0x20,0]);
  expect(header('huffyuv','bgra')).toEqual([64,32,0x20,0]);
  expect(header('ffvhuff','yuv420p',2,true)).toEqual([2,12,0x60,0]);
  expect(header('ffvhuff','yuv444p')).toEqual([0,0x70,0x21,1]);
  expect(header('ffvhuff','gray',0,false,true)).toEqual([0,0x70,0x10,1]);
  expect(header('ffvhuff','gbrp')).toEqual([0,0x70,0x22,1]);
  expect(header('ffvhuff','yuva420p',1,true)).toEqual([1,0x75,0x65,1]);
  expect(createHuffyuvEncoder({codec:'ffvhuff',width:16,height:16,pixelFormat:'gbrp',maxPacketBytes:1<<20}).bitsPerCodedSample).toBe(0);
 });
 it('refuses unsupported formats, options, dimensions, frames, budgets and cancellation explicitly',()=>{
  const base={codec:'ffvhuff' as const,width:8,height:8,pixelFormat:'yuv422p',maxPacketBytes:1<<20};
  for(const [options,pattern]of [
   [{...base,codec:'huffyuv' as const,pixelFormat:'yuv420p'},/does not accept/],[{...base,pixelFormat:'yuv422p10le'},/High bit depth/],[{...base,pixelFormat:'yuva444p'},/not implemented/],
   [{...base,pixelFormat:'rgb24',predictor:2 as const},/median/],[{...base,width:7},/even/],[{...base,codec:'huffyuv' as const,context:true},/context/],
   [{...base,predictor:3 as unknown as HuffyuvPredictor},/predictor/],[{...base,width:0},/dimensions/],[{...base,width:70000},/dimensions/],[{...base,maxPacketBytes:0},/budget/],
   [{...base,predictor:2 as const,height:1},/small/],[{...base,pixelFormat:'yuv420p',predictor:2 as const,height:3},/small/],[{...base,interlaced:true,height:5},/small/],
  ] as const)expect(()=>createHuffyuvEncoder(options as Parameters<typeof createHuffyuvEncoder>[0])).toThrow(pattern);
  const encoder=createHuffyuvEncoder(base),frame=frameAt(rawFrames('yuv422p',8,8,1,'noise'),'yuv422p',8,8,0);
  expect(()=>encoder.encode({...frame,pixelFormat:'yuv444p'})).toThrow(HuffyuvError);
  expect(()=>encoder.encode({...frame,linesizes:[4,4,4]})).toThrow(/stride/);
  expect(()=>encoder.encode({...frame,planes:[frame.planes[0]!]})).toThrow(/plane count/);
  expect(()=>createHuffyuvEncoder({...base,maxPacketBytes:16}).encode(frame)).toThrow(/budget/);
  const controller=new AbortController();controller.abort(new Error('stop-huffyuv'));
  expect(()=>createHuffyuvEncoder({...base,signal:controller.signal}).encode(frame)).toThrow('stop-huffyuv');
 });
 it('accepts padded strides without reading padding',()=>{
  const raw=rawFrames('gbrp',9,4,1,'noise'),frame=frameAt(raw,'gbrp',9,4,0),padded={...frame,planes:frame.planes.map(plane=>{const out=new Uint8Array(16*4).fill(0xaa);for(let y=0;y<4;y++)out.set(plane.subarray(y*9,y*9+9),y*16);return out;}),linesizes:[16,16,16]};
  for(const predictor of [0,1,2] as const){const options={codec:'ffvhuff' as const,width:9,height:4,pixelFormat:'gbrp',predictor,maxPacketBytes:1<<20};expect(createHuffyuvEncoder(options).encode(padded)).toEqual(createHuffyuvEncoder(options).encode(frame));}
 });
});

describe('HuffYUV decoder',()=>{
 it('round-trips every scoped format, predictor, context and interlace choice losslessly',()=>{
  let count=0;
  for(const codec of ['huffyuv','ffvhuff'] as const)for(const pixelFormat of codec==='huffyuv'?huffyuvFormats:ffvhuffFormats)for(const predictor of [0,1,2] as const)for(const context of codec==='ffvhuff'?[false,true]:[false])for(const interlaced of [false,true]){
   const rgb=pixelFormat==='rgb24'||pixelFormat==='bgra';if(rgb&&predictor===2)continue;if(interlaced&&predictor===2&&pixelFormat==='yuv420p')continue;
   const [w,h]=[pixelFormat==='yuv422p'&&predictor===2?12:10,8],raw=rawFrames(pixelFormat,w,h,3,'noise',count),encoder=createHuffyuvEncoder({codec,width:w,height:h,pixelFormat,predictor,context,interlaced,maxPacketBytes:1<<20});
   const decoder=createHuffyuvDecoder({codec,width:w,height:h,extradata:encoder.extradata,bitsPerCodedSample:encoder.bitsPerCodedSample||24,maxFrameBytes:1<<20});
   expect(decoder.info).toMatchObject({predictor,context,interlaced});
   for(let f=0;f<3;f++){
    const frame=frameAt(raw,pixelFormat,w,h,f),decoded=decoder.decode(encoder.encode(frame));
    if(pixelFormat==='rgb24'){expect(decoded.pixelFormat).toBe('bgr0');for(let i=0;i<w*h;i++){const rgb=frame.planes[0]!.subarray(3*i,3*i+3),bgr=decoded.planes[0]!.subarray(4*i,4*i+3);expect([bgr[2],bgr[1],bgr[0]]).toEqual(Array.from(rgb));}}
    else{expect(decoded.pixelFormat).toBe(pixelFormat);for(const [p,plane]of decoded.planes.entries())expect(plane).toEqual(frame.planes[p]);}
   }
   count++;
  }
  expect(count).toBe(100);
 });
 it('reproduces the bgr0 padding byte pattern of 24-bit streams',()=>{
  for(const predictor of [0,1] as const){
   const raw=rawFrames('rgb24',3,3,1,'noise'),encoder=createHuffyuvEncoder({codec:'huffyuv',width:3,height:3,pixelFormat:'rgb24',predictor,maxPacketBytes:1<<20});
   const decoded=createHuffyuvDecoder({codec:'huffyuv',width:3,height:3,extradata:encoder.extradata,bitsPerCodedSample:24,maxFrameBytes:1<<20}).decode(encoder.encode(frameAt(raw,'rgb24',3,3,0)));
   const alpha=[0,1,2].map(row=>decoded.planes[0]![row*12+3]);expect(alpha).toEqual(predictor===0?[255,255,255]:[254,254,255]);
  }
 });
 it('rejects unsupported streams, malformed packets, budgets and cancellation explicitly',()=>{
  const encoder=createHuffyuvEncoder({codec:'ffvhuff',width:8,height:8,pixelFormat:'yuv444p',maxPacketBytes:1<<20}),packet=encoder.encode(frameAt(rawFrames('yuv444p',8,8,1,'noise'),'yuv444p',8,8,0));
  const base={codec:'ffvhuff' as const,width:8,height:8,extradata:encoder.extradata,bitsPerCodedSample:24,maxFrameBytes:1<<20};
  const patched=(index:number,value:number)=>{const data=Uint8Array.from(encoder.extradata);data[index]=value;return data;};
  for(const [options,pattern]of [
   [{...base,extradata:new Uint8Array()},/version 0\/1/],[{...base,bitsPerCodedSample:15},/version 0\/1/],[{...base,extradata:patched(1,0x90)},/High bit depth/],
   [{...base,extradata:patched(1,0x73)},/version 3 format/],[{...base,extradata:patched(1,0x72)},/no frame layout/],[{...base,extradata:encoder.extradata.subarray(0,10)},/huffman table/],
   [{...base,extradata:patched(0,3)},/Unknown HuffYUV predictor/],[{...base,maxFrameBytes:10},/budget/],[{...base,width:0},/dimensions/],
  ] as const)expect(()=>createHuffyuvDecoder(options as Parameters<typeof createHuffyuvDecoder>[0])).toThrow(pattern);
  const yuva=createHuffyuvEncoder({codec:'ffvhuff',width:9,height:8,pixelFormat:'yuva420p',maxPacketBytes:1<<20});
  expect(()=>createHuffyuvDecoder({...base,width:9,extradata:yuva.extradata})).toThrow(/undefined/);
  const decoder=createHuffyuvDecoder(base);
  expect(()=>decoder.decode(packet.subarray(0,4))).toThrow(/minimum frame size/);
  expect(()=>decoder.decode(Uint8Array.from([...packet,0,0]))).toThrow(/multiple of four/);
  // Arbitrary bits still form valid codes; decoding is deterministic (corrupt-stream recovery is not certified).
  const garbage=new Uint8Array(packet.length).fill(0xff);expect(createHuffyuvDecoder(base).decode(garbage).planes).toEqual(createHuffyuvDecoder(base).decode(garbage).planes);
  const controller=new AbortController();controller.abort(new Error('stop-decode'));
  expect(()=>createHuffyuvDecoder({...base,signal:controller.signal}).decode(packet)).toThrow('stop-decode');
  expect(decoder.decode(packet).planes[0]!.length).toBe(64);
 });
});

describe('AVI single video stream container',()=>{
 const stream:AviVideoStream={width:6,height:4,codecTag:'FFVH',bitsPerCodedSample:0,extradata:Uint8Array.from([1,2,3]),timeBase:{num:1001n,den:30000n},bitRate:200000};
 async function mux(sizes:number[],bitexact=true){const chunks:Uint8Array[]=[];let commits=0;await muxAviVideo({async write(bytes){chunks.push(Uint8Array.from(bytes));},async commit(){commits++;},async abort(){chunks.length=0;}},stream,sizes,(async function*(){for(const [i,size]of sizes.entries())yield new Uint8Array(size).fill(i+1);})(),{bitexact,metadataProfile:'ffmpeg-9.0.2',maxWriteBytes:7});expect(commits).toBe(1);return Buffer.concat(chunks);}
 const handle=(data:Uint8Array)=>({size:BigInt(data.length),async readAt(at:bigint,length:number){return data.slice(Number(at),Number(at)+length);}});
 it('plans header counters, odd extradata and chunk padding, and demuxes its own output',async()=>{
  const sizes=[5,8,3],data=await mux(sizes),layout=planAviVideo(stream,sizes,{bitexact:true});
  expect(data.length).toBe(layout.totalBytes);expect(data.readUInt32LE(4)).toBe(data.length-8);expect(isAviSignature(data)).toBe(true);
  const avi=await openAviVideo(handle(data),{maxHeaderBytes:1<<20,maxPacketBytes:1<<20,maxReadBytes:5});
  expect(avi.info).toMatchObject({codec:'ffvhuff',codecTag:'FFVH',width:6,height:4,bitsPerCodedSample:24,frameCount:3,timeBase:{num:1001n,den:30000n}});
  expect(Array.from(avi.info.extradata)).toEqual([1,2,3]);
  const packets:Uint8Array[]=[];for await(const packet of avi.packets())packets.push(packet.data);
  expect(packets.map(packet=>packet.length)).toEqual(sizes);expect(packets[2]![0]).toBe(3);
  const software=await mux(sizes,false);expect(software.length-data.length).toBe(34);expect(software.includes(Buffer.from('ISFTLavf'.slice(0,4)))).toBe(true);
 });
 it('refuses invalid plans, mismatched packets and unsupported container features',async()=>{
  expect(()=>planAviVideo({...stream,codecTag:'AB'},[1],{bitexact:true})).toThrow(AviMuxError);
  expect(()=>planAviVideo({...stream,width:70000},[1],{bitexact:true})).toThrow(/too big/);
  expect(()=>planAviVideo({...stream,timeBase:{num:1n,den:1001n}},[1],{bitexact:true})).toThrow(/1000 fps/);
  expect(()=>planAviVideo(stream,[0],{bitexact:true})).toThrow(/packet size/);
  expect(()=>planAviVideo(stream,[1<<30],{bitexact:true})).toThrow(/OpenDML/);
  await expect(muxAviVideo({async write(){},async commit(){},async abort(){}},stream,[4],(async function*(){yield new Uint8Array(5);})(),{bitexact:true,maxWriteBytes:64})).rejects.toThrow(/planned layout/);
  const good=await mux([4,4]),options={maxHeaderBytes:1<<20,maxPacketBytes:1<<20,maxReadBytes:1<<20};
  const mutate=(edit:(data:Buffer)=>Buffer)=>edit(Buffer.from(good));
  const moviAt=good.indexOf('movi'),idx1At=good.indexOf('idx1'),strhAt=good.indexOf('strh'),strfAt=good.indexOf('strf');
  for(const [data,pattern]of [
   [mutate(d=>{d.write('MJPG',strfAt+8+16);return d;}),/codec tag/],
   [mutate(d=>{d.write('auds',strhAt+8);return d;}),/video stream/],
   [mutate(d=>{d.writeUInt32LE(5,strhAt+8+28);return d;}),/nonzero start/],
   [mutate(d=>{d.write('01wb',moviAt+4);return d;}),/movi chunk/],
   [mutate(d=>{d.writeUInt32LE(99,idx1At+8+8);return d;}),/idx1/],
   [mutate(d=>{d.write('AVIX',8);return d;}),/plain RIFF AVI/],
   [Buffer.concat([good,Buffer.from('RIFF\x04\x00\x00\x00AVIX')]),/OpenDML/],
   [good.subarray(0,100),/./],
  ] as const)await expect(openAviVideo(handle(data),options)).rejects.toThrow(pattern);
  await expect(openAviVideo(handle(good),{...options,maxPacketBytes:2})).rejects.toThrow(AviDemuxError);
 });
 it('writes framecrc headers with extradata and software lines for encoded packets',async()=>{
  for(const bitexact of [true,false]){
   const chunks:Uint8Array[]=[];await muxEncodedVideo({async write(bytes){chunks.push(Uint8Array.from(bytes));},async commit(){},async abort(){}},{codecName:'ffvhuff',width:6,height:4,extradata:Uint8Array.from([1,2,3]),timeBase:{num:1n,den:25n}},(async function*(){yield Uint8Array.from([9,9,9,9]);})(),{format:'framecrc',bitexact,metadataProfile:'ffmpeg-9.0.2',maxWriteBytes:64});
   const text=Buffer.concat(chunks).toString();
   expect(text).toBe(`#extradata 0:        3, 0x000a0006\n${bitexact?'':'#software: Lavf63.1.102\n'}#tb 0: 1/25\n#media_type 0: video\n#codec_id 0: ffvhuff\n#dimensions 0: 6x4\n#sar 0: 0/1\n0,          0,          0,        1,        4, 0x005a0024\n`);
  }
 });
 it('parses the HuffYUV encoder options on the command line',()=>{
  expect(parseArgv(['-i','/in','-context','1','-non_deterministic','0','-pred','median','/out']).outputs[0]!.options.map(option=>option.name)).toEqual(['-context','-non_deterministic','-pred']);
 });
});
