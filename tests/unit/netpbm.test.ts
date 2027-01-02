import {it,expect} from 'vitest';
import {decodePnm,decodePnmHeader,encodePnm,pnmFrameBytes,pnmEncoderPixelFormats,PnmError,PnmUnsupportedError,PnmEncoderInputError} from '@edge-ffmpeg/avcodec';
import type {PnmCodec} from '@edge-ffmpeg/avcodec';
import {openPnmStream,PnmStreamUnsupportedError} from '@edge-ffmpeg/containers';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {decoderFixtures,binaryPnm,asciiPnm,pam,pgmyuv,concat,bytes} from '../helpers/netpbm-cases.js';
const limits={maxFrameBytes:1048576,maxPacketBytes:1048576},packet=(data:Uint8Array)=>({streamIndex:0,data,pts:9007199254740993n,dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1});
const text=(value:string)=>new TextEncoder().encode(value);
/**
 * Independent restatement of pnmdec.c for well-formed single images: whitespace/comment
 * token reading, then per-sample maxval scaling written as the formulas in the C source,
 * computed with BigInt so no JS integer shortcut is shared with the implementation.
 */
function naiveDecode(data:Uint8Array,codec:PnmCodec):{format:string;width:number;height:number;bytes:number[]}{
 let pos=0;const token=()=>{for(;;){while(' \n\r\t'.includes(String.fromCharCode(data[pos]!)))pos++;if(data[pos]===35){while(data[pos]!==10)pos++;continue;}break;}let s='';while(pos<data.length&&!' \n\r\t'.includes(String.fromCharCode(data[pos]!)))s+=String.fromCharCode(data[pos++]!);pos++;return s;};
 const magic=token();let width:number,height:number,maxval:number,depth:number;
 if(magic==='P7'){const tags:Record<string,string>={};for(let tag=token();tag!=='ENDHDR';tag=token())tags[tag]=token();width=Number(tags.WIDTH);height=Number(tags.HEIGHT);depth=Number(tags.DEPTH);maxval=Number(tags.MAXVAL);}
 else{width=Number(token());height=Number(token());maxval=Number(token());depth=magic==='P3'||magic==='P6'?3:1;}
 const ascii=magic==='P2'||magic==='P3',wide=maxval>255,yuv=codec==='pgmyuv';
 const samples:bigint[]=[];const total=yuv?width*height:width*height*depth;
 if(ascii)for(const value of new TextDecoder().decode(data.subarray(pos)).split(/[^0-9]+/).filter(Boolean).slice(0,total))samples.push(BigInt(value));
 else for(let i=0;i<total;i++)samples.push(wide?BigInt(data[pos+2*i]!)*256n+BigInt(data[pos+2*i+1]!):BigInt(data[pos+i]!));
 const m=BigInt(maxval),out:number[]=[],push16=(v:bigint)=>{out.push(Number(v&255n),Number(v>>8n));};
 if(magic==='P7'&&maxval===1){for(let y=0;y<height;y++){const row=new Array<number>(Math.ceil(width/8)).fill(0);for(let x=0;x<width;x++)if(samples[y*width+x]!&1n)row[x>>3]!+=128>>(x&7);out.push(...row);}return {format:'monob',width,height,bytes:out};}
 if(yuv){
  const format=!wide?'yuv420p':maxval<512?'yuv420p9le':maxval<1024?'yuv420p10le':'yuv420p16le',scale=format==='yuv420p16le',f=(65535n*32768n+m/2n)/m;
  const plane=(v:bigint)=>scale?((v*f+16384n)%4294967296n)>>15n:v;
  const lumaH=height*2/3,halfW=width/2,luma=samples.slice(0,width*lumaH),chroma=samples.slice(width*lumaH),u:bigint[]=[],v:bigint[]=[];
  for(let row=0;row<lumaH/2;row++){u.push(...chroma.slice(row*width,row*width+halfW));v.push(...chroma.slice(row*width+halfW,(row+1)*width));}
  for(const value of [...luma,...u,...v])if(wide)push16(plane(value));else out.push(Number(value));
  return {format,width,height:lumaH,bytes:out};
 }
 const base=depth===1?'gray':depth===2?'ya':depth===3?'rgb':'rgba',format=!wide?(base==='ya'?'ya8':base==='gray'?'gray':base==='rgb'?'rgb24':'rgba'):(base==='gray'?'gray16le':base==='ya'?'ya16le':base==='rgb'?'rgb48le':'rgba64le');
 for(const v of samples){
  if(ascii){if(wide)push16((65535n*v+m/2n)/m);else out.push(Number((255n*v+m/2n)/m));}
  else if(wide){if(maxval<65535){const f=(65535n*32768n+m/2n)/m;push16(((v*f+16384n)%4294967296n)>>15n);}else push16(v);}
  else if(maxval<255&&(base==='gray'||base==='rgb')){const f=(255n*128n+m/2n)/m;out.push(Number(((v*f+64n)>>7n)&255n));}
  else out.push(Number(v));
 }
 return {format,width,height,bytes:out};
}
const tight=(frame:ReturnType<typeof decodePnm>)=>frame.planes.flatMap(plane=>Array.from(plane));
it('decodes every fixture image like the independent restatement of pnmdec.c',()=>{
 let checked=0;
 for(const fixture of decoderFixtures()){
  if(fixture.name==='pgmyuv-ascii')continue;
  const header=decodePnmHeader(fixture.data,0,fixture.data.length,fixture.codec);expect(header.ok,fixture.name).toBe(true);
  // P7 BLACKANDWHITE rasters hold a byte per pixel although pnm_parser.c frames them by the packed monob size.
  const frameEnd=header.position+(header.pixelFormat==='monob'?header.width*header.height:pnmFrameBytes(header.pixelFormat!,header.width,header.height)),ascii=fixture.name.startsWith('p2')||fixture.name.startsWith('p3');
  // ASCII images extend to the next 'P' (the parser's boundary); binary images to their exact extent.
  const next=ascii?fixture.data.indexOf(80,1):-1,one=ascii?fixture.data.subarray(0,next<0?fixture.data.length:next):fixture.data.subarray(0,frameEnd);
  const frame=decodePnm(packet(one),fixture.codec,limits),expected=naiveDecode(one,fixture.codec);
  expect([frame.pixelFormat,frame.width,frame.height],fixture.name).toEqual([expected.format,expected.width,expected.height]);
  expect(tight(frame),fixture.name).toEqual(expected.bytes);checked++;
 }
 expect(checked).toBe(39);
});
it('ports ff_pnm_decode_header token, maxval and AVCodecContext side effects literally',()=>{
 const header=(value:string|Uint8Array,codec:PnmCodec='pgm')=>{const data=typeof value==='string'?text(value):value,avctx={pixelFormat:null as string|null,width:0,height:0};return {...decodePnmHeader(data,0,data.length,codec,avctx),avctx};};
 expect(header('P5 # c\n 4\t3\r255\nxx')).toMatchObject({ok:true,width:4,height:3,maxval:255,pixelFormat:'gray',position:16});
 expect(header('P5\n4 3\n0\nx')).toMatchObject({ok:true,maxval:255,pixelFormat:'gray'});
 expect(header('P5\n4 3\n70000\nx')).toMatchObject({ok:true,maxval:255});
 expect(header('P6\n4 3\n256\nx')).toMatchObject({ok:true,pixelFormat:'rgb48le'});
 for(const [maxval,format] of [[255,'yuv420p'],[511,'yuv420p9le'],[1023,'yuv420p10le'],[1024,'yuv420p16le']] as const)expect(header(`P5\n4 6\n${maxval}\nx`,'pgmyuv')).toMatchObject({ok:true,pixelFormat:format,width:4,height:4});
 // Rejected headers keep the pix_fmt and dimensions they already wrote (the parser context carries them).
 expect(header('P5\n5 6\n255\nx','pgmyuv')).toMatchObject({ok:false,avctx:{pixelFormat:'yuv420p',width:5,height:6}});
 expect(header('P5\n4 4\n255\nx','pgmyuv')).toMatchObject({ok:false,avctx:{height:4}});
 expect(header('P6\n0 4\n255\nx')).toMatchObject({ok:false,avctx:{pixelFormat:'rgb24',width:0}});
 // At the end of data the last byte is consumed but not stored ('25'), then the delimiter check fails.
 expect(header('P5\n4 4\n255')).toMatchObject({ok:false,position:10});
 // The end-of-data check precedes the maxval token, so a header ending exactly at the data end is accepted.
 expect(header('P5\n4 4\n255\n')).toMatchObject({ok:true,position:11});expect(header('P4\n4 4\n')).toMatchObject({ok:false});
 expect(header('Q5\n')).toMatchObject({ok:false,position:2});expect(header('P8\n1 1\n')).toMatchObject({ok:false,position:2});expect(header('P')).toMatchObject({ok:false,position:1});
 // A 40-byte token keeps 31 bytes and drops the 32nd; NUL ends strcmp/atoi views.
 expect(header(`P5\n${'1'.repeat(31)}9 3 255\nx`)).toMatchObject({ok:false});
 expect(header(concat(text('P5\n4'),new Uint8Array([0]),text('9 3\n255\nx')))).toMatchObject({ok:true,width:4,height:3});
 expect(header('P7\nWIDTH 2\nHEIGHT 3\nDEPTH 2\nMAXVAL 1000\nTUPLETYPE X\nENDHDR\nx','pam')).toMatchObject({ok:true,pixelFormat:'ya16le',width:2,height:3,maxval:1000});
 expect(header('P7\nWIDTH 2\nHEIGHT 3\nDEPTH 1\nMAXVAL 1\nTUPLTYPE B\nENDHDR\nx','pam')).toMatchObject({ok:true,pixelFormat:'monob'});
 for(const bad of ['P7\nWIDTH 2\nHEIGHT 3\nDEPTH 1\nMAXVAL 255\nENDHDR\nx','P7\nWIDTH 2\nHEIGHT 3\nDEPTH 1\nMAXVAL 65536\nTUPLTYPE G\nENDHDR\nx','P7\nWIDTH 2\nHEIGHT 3\nDEPTH 1\nMAXVAL 255\nTUPLTYPE G\nENDHDR','P7\nWIDTH 2\nBOGUS 3\nENDHDR\nx'])expect(header(bad,'pam').ok,bad).toBe(false);
 expect(header('P7\nWIDTH 2\nHEIGHT 3\nDEPTH 5\nMAXVAL 255\nTUPLTYPE G\nENDHDR\nx','pam')).toMatchObject({ok:false,avctx:{pixelFormat:null,width:2,height:3}});
 expect(header('PF\n2 2\n-1.0\nx')).toMatchObject({ok:true,float:true,avctx:{pixelFormat:'gbrpf32le'}});expect(header('Ph\n2 2\n1\nx')).toMatchObject({ok:true,float:true,avctx:{pixelFormat:'grayf32le'}});
});
it('leaves the codec context fields of a rejected packet in the caller\'s state, accumulated across packets',()=>{
 const state={pixelFormat:null as string|null,width:0,height:0};
 // Header parsed (ff_set_dimensions, pix_fmt), raster short: AVERROR_INVALIDDATA after the fields are written.
 expect(()=>decodePnm(packet(text('P6\n4 4\n255\nabc')),'ppm',limits,state)).toThrow(PnmError);
 expect(state).toEqual({pixelFormat:'rgb24',width:4,height:4});
 // A bad magic writes nothing: the earlier fields persist.
 expect(()=>decodePnm(packet(text('P9\n4 4\n')),'ppm',limits,state)).toThrow(PnmError);
 expect(state).toEqual({pixelFormat:'rgb24',width:4,height:4});
 // pix_fmt is set before the size is read; a zero width then fails without touching the dimensions.
 expect(()=>decodePnm(packet(text('P5\n0 2\n255\nab')),'pgm',limits,state)).toThrow(PnmError);
 expect(state).toEqual({pixelFormat:'gray',width:4,height:4});
 // 16-bit maxval upgrades the format; pgmyuv stores two thirds of the stacked height.
 expect(()=>decodePnm(packet(text('P5\n6 6\n1000\nab')),'pgmyuv',limits,state)).toThrow(PnmError);
 expect(state).toEqual({pixelFormat:'yuv420p10le',width:6,height:4});
 // A decoded picture writes the same fields; no state argument keeps the call pure.
 decodePnm(packet(text('P5\n2 1\n255\nab')),'pgm',limits,state);
 expect(state).toEqual({pixelFormat:'gray',width:2,height:1});
 expect(decodePnm(packet(text('P5\n2 1\n255\nab')),'pgm',limits).width).toBe(2);
});
it('reproduces pnmdec.c ASCII digit, overflow and truncation edges',()=>{
 const decode=(value:string|Uint8Array,codec:PnmCodec='pgm')=>decodePnm(packet(typeof value==='string'?text(value):value),codec,limits);
 // Five reads accumulate (the leading zero included); the sixth digit is consumed and dropped, the seventh starts the next sample.
 expect(Array.from(decode('P2\n2 1\n65535\n0123456 1                 ').planes[0]!)).toEqual([1234&255,1234>>8,6,0]);
 expect(()=>decode('P2\n2 1\n10\n3 11\n        ')).toThrow('value 11 larger than maxval 10');
 expect(()=>decode('P6\n2 2\n255\n'+'x'.repeat(11))).toThrow(PnmError);
 expect(()=>decode('P2\n4 4\n255\n1 2')).toThrow(PnmError);
 // Bytes above maxval wrap through the unsigned upgrade arithmetic.
 expect(Array.from(decode(concat(text('P5\n2 1\n100\n'),new Uint8Array([100,255]))).planes[0]!)).toEqual([255,(255*Math.trunc((255*128+50)/100)+64)>>>7&255]);
 const f=Math.trunc((65535*32768+128)/256),wrapped=Number(((65535n*BigInt(f)+16384n)%4294967296n)>>15n)&65535;
 expect(Array.from(decode(concat(text('P5\n1 1\n256\n'),new Uint8Array([255,255]))).planes[0]!)).toEqual([wrapped&255,wrapped>>8]);
 expect(()=>decode('PF\n2 2\n-1.0\n'+'\0'.repeat(48),'ppm')).toThrow(PnmUnsupportedError);
 const p4=decode(concat(text('P4\n9 2\n'),new Uint8Array([1,2,3,4])),'pam');expect([p4.pixelFormat,...p4.planes[0]!]).toEqual(['monow',1,2,3,4]);
 const p1=decode('P1\n3 2\n1 0 1 0 1 0','ppm');expect([p1.pixelFormat,...p1.planes[0]!]).toEqual(['monow',0xa0,0x40]);
});
it('encodes the native header and raster of every encoder pixel format',()=>{
 const frame=(format:string,width:number,height:number,seed:number)=>{const rows=format==='monob'?[[Math.ceil(width/8),height]]:format.startsWith('yuv420p')?[[width*(format==='yuv420p'?1:2),height],[Math.ceil(width/2)*(format==='yuv420p'?1:2),Math.ceil(height/2)],[Math.ceil(width/2)*(format==='yuv420p'?1:2),Math.ceil(height/2)]]:[[width*({gray:1,gray16be:2,ya8:2,ya16be:4,rgb24:3,rgba:4,rgb48be:6,rgba64be:8} as Record<string,number>)[format]!,height]];return {width,height,pixelFormat:format,planes:rows.map(([w,h],i)=>bytes(w!*h!,seed+i)),linesizes:rows.map(([w])=>w!),pts:{value:4n,timeBase:{num:1n,den:10n}},metadata:{}};};
 const expectations:Record<string,string>={'pgm gray':'P5\n7 5\n255\n','pgm gray16be':'P5\n7 5\n65535\n','ppm rgb24':'P6\n7 5\n255\n','ppm rgb48be':'P6\n7 5\n65535\n','pgmyuv yuv420p16be':'P5\n7 7\n65535\n'};
 let checked=0;
 for(const codec of ['pgm','ppm','pgmyuv','pam'] as const)for(const format of pnmEncoderPixelFormats[codec]){
  const input=frame(format,7,5,checked+1);
  if(format==='yuv420p'){expect(()=>encodePnm(input,codec,limits)).toThrow(PnmEncoderInputError);const even=frame(format,8,6,3),out=encodePnm(even,codec,limits);expect(Buffer.from(out.data)).toEqual(Buffer.concat([Buffer.from('P5\n8 9\n255\n'),...[0,1,2,3,4,5].map(row=>even.planes[0]!.subarray(row*8,row*8+8)),...[0,1,2].flatMap(row=>[even.planes[1]!.subarray(row*4,row*4+4),even.planes[2]!.subarray(row*4,row*4+4)])]));checked++;continue;}
  const out=encodePnm(input,codec,limits),key=`${codec} ${format}`;
  let expected:Buffer;
  if(codec==='pam'){
   const [depth,maxval,tuple]=({monob:[1,1,'BLACKANDWHITE'],gray:[1,255,'GRAYSCALE'],gray16be:[1,65535,'GRAYSCALE'],ya8:[2,255,'GRAYSCALE_ALPHA'],ya16be:[2,65535,'GRAYSCALE_ALPHA'],rgb24:[3,255,'RGB'],rgba:[4,255,'RGB_ALPHA'],rgb48be:[3,65535,'RGB'],rgba64be:[4,65535,'RGB_ALPHA']} as Record<string,[number,number,string]>)[format]!;
   const body=format==='monob'?Buffer.from(Array.from({length:35},(_,i)=>(input.planes[0]![Math.floor(i/7)]!>>(7-i%7))&1)):Buffer.from(input.planes[0]!);
   expected=Buffer.concat([Buffer.from(`P7\nWIDTH 7\nHEIGHT 5\nDEPTH ${depth}\nMAXVAL ${maxval}\nTUPLTYPE ${tuple}\nENDHDR\n`),body]);
  }else if(format==='yuv420p16be'){const p=input.planes;expected=Buffer.concat([Buffer.from(expectations[key]!),Buffer.from(p[0]!),...[0,1].flatMap(row=>[p[1]!.subarray(row*8,row*8+7),p[2]!.subarray(row*8,row*8+7)])]);}
  else expected=Buffer.concat([Buffer.from(expectations[key]!),Buffer.from(input.planes[0]!)]);
  expect(Buffer.from(out.data),key).toEqual(expected);expect([out.pts,out.dts,out.duration,out.flags,out.timeBase]).toEqual([4n,4n,1n,1,{num:1n,den:10n}]);checked++;
 }
 expect(checked).toBe(15);
 expect(()=>encodePnm(frame('rgb24',2,2,1),'pgm',limits)).toThrow('does not support');
 expect(()=>encodePnm(frame('gray',2,2,1),'pgm',{...limits,maxPacketBytes:8})).toThrow('budget');
 const short=frame('gray',4,4,1);short.linesizes[0]=2;expect(()=>encodePnm(short,'pgm',limits)).toThrow('storage');
 expect(()=>encodePnm({...frame('gray',2,2,1),metadata:{x:1}},'pgm',limits)).toThrow('metadata');
});
it('frames concatenated, ASCII, resynchronised and float streams like pnm_parser.c',async()=>{
 const collect=async(data:Uint8Array,codec:PnmCodec,read=7)=>{const stream=openPnmStream({size:BigInt(data.length),async readAt(at,length){return data.subarray(Number(at),Number(at)+Math.min(length,read));}},{codec,frameRate:{num:25n,den:1n},maxPacketBytes:1048576,maxReadBytes:4096});const out:number[]=[];for await(const item of stream)out.push(item.data.length);return {sizes:out,parameters:stream.parameters};};
 const a=binaryPnm(6,40,30,255,1),b=asciiPnm(2,5,4,255,2),c=pam(3,2,4,1000,3,'RGB_ALPHA'),y=pgmyuv(8,6,300,4);
 expect((await collect(concat(a,a,a),'ppm')).sizes).toEqual([a.length,a.length,a.length]);
 expect((await collect(concat(a,a),'ppm',4096)).sizes).toEqual([a.length,a.length]);
 expect((await collect(concat(b,b),'pgm')).sizes).toEqual([b.length,b.length]);
 expect((await collect(concat(c,c),'pam')).sizes).toEqual([c.length,c.length]);
 expect(await collect(concat(y,y),'pgmyuv')).toEqual({sizes:[y.length,y.length],parameters:{pixelFormat:'yuv420p9le',width:8,height:6}});
 expect((await collect(concat(text('junk'),a),'ppm')).sizes).toEqual([4+a.length]);
 expect(await collect(text('P5\n5 6\n255\nabcdefg'),'pgmyuv')).toEqual({sizes:[],parameters:{pixelFormat:'yuv420p',width:5,height:6}});
 await expect(collect(concat(text('PF\n2 2\n-1.0\n'),new Uint8Array(48)),'ppm')).rejects.toThrow(PnmStreamUnsupportedError);
 await expect(collect(concat(a,a),'ppm',4096).then(()=>openPnmStream({size:1n,readAt:async()=>new Uint8Array(1)},{codec:'ppm',frameRate:{num:25n,den:1n},maxPacketBytes:0,maxReadBytes:1}))).rejects.toThrow('budget');
 const big=binaryPnm(6,40,30,255,5);await expect(collect(big,'ppm').then(()=>(async()=>{const s=openPnmStream({size:BigInt(big.length),readAt:async(at,length)=>big.subarray(Number(at),Number(at)+length)},{codec:'ppm',frameRate:{num:25n,den:1n},maxPacketBytes:100,maxReadBytes:4096});for await(const item of s)void item;})())).rejects.toThrow('budget');
});
async function run(args:readonly string[],input:Uint8Array,signal?:AbortSignal){
 const chunks:Uint8Array[]=[];let opened=0,committed=false;
 const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:20000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){opened++;return {async write(data){chunks.push(data.slice());},async commit(){committed=true;},async abort(){chunks.length=0;}};}}});
 const result=await api.exec(args.map(arg=>arg==='IN'?'/input':arg==='OUT'?'/output':arg),signal?{signal}:{});
 return {...result,opened,committed,output:Buffer.concat(chunks)};
}
it('plans the PNM backend, refuses unported options before opening output and honours cancellation',async()=>{
 const ppm=binaryPnm(6,4,3,255,1);
 const ok=await run(['-f','ppm_pipe','-i','IN','-f','rawvideo','OUT'],ppm);expect([ok.exitCode,ok.output.length]).toEqual([0,36]);
 const probed=await run(['-i','IN','-c:v','pam','-f','image2pipe','OUT'],ppm);expect(probed.exitCode).toBe(0);expect(probed.output.subarray(0,3).toString()).toBe('P7\n');
 for(const args of [
  ['-f','ppm_pipe','-ss','1','-i','IN','-f','rawvideo','OUT'],['-f','ppm_pipe','-i','IN','-vf','null','-f','rawvideo','OUT'],['-f','ppm_pipe','-i','IN','-c:v','copy','-f','image2pipe','OUT'],
  ['-f','ppm_pipe','-i','IN','-f','nut','OUT'],['-f','ppm_pipe','-i','IN','-pix_fmt','+rgb24','-f','rawvideo','OUT'],['-filter_threads','1','-f','ppm_pipe','-i','IN','-f','rawvideo','OUT'],
  ['-f','ppm_pipe','-c:v','pgm','-i','IN','-f','rawvideo','OUT'],['-f','ppm_pipe','-i','IN','-c:v','pgmyuv','-f','framecrc','OUT'],
  ['-f','ppm_pipe','-i','IN','-map','1','-f','rawvideo','OUT'],['-f','ppm_pipe','-i','IN','-pix_fmt','nope','-f','rawvideo','OUT'],
 ]){const result=await run(args,ppm);expect(result.exitCode,args.join(' ')).not.toBe(0);expect([result.opened,result.committed],args.join(' ')).toEqual([0,false]);}
 const controller=new AbortController();controller.abort(new Error('stop PNM'));const aborted=await run(['-f','ppm_pipe','-i','IN','-f','rawvideo','OUT'],ppm,controller.signal);expect(aborted.exitCode).not.toBe(0);expect(aborted.committed).toBe(false);
 const tooSmall=decodePnm.bind(null,packet(ppm),'ppm');expect(()=>tooSmall({...limits,maxFrameBytes:8})).toThrow('budget');expect(()=>tooSmall({...limits,maxPacketBytes:8})).toThrow('budget');
});
