import {describe,expect,it} from 'vitest';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {ExecutionError,FFmpeg} from '@edge-ffmpeg/core';
import type {ReadHandle,VirtualFileSystem,WriteHandle} from '@edge-ffmpeg/core';
import {parseArgv} from '@edge-ffmpeg/cli';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {buildHuffmanCodes,createMjpegDecoder,encodeMjpeg,fdctNeon,jpegFdctIslow8,mjpegEncoderIdent,mjpegQscale,mjpegQuantMatrix,MjpegEncoderError,optimalHuffmanTable} from '@edge-ffmpeg/avcodec';
import type {MjpegEncoderOptions} from '@edge-ffmpeg/avcodec';
import {convertYuvRangeToJpeg,rangeToJpegSample,RangeConversionError} from '@edge-ffmpeg/swscale';
import {negotiateMjpegPixelFormat,parseMjpegEncoderOptions} from '../../packages/avformat/src/mjpeg-output.js';
const lcg=(seed:number)=>()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;};
function frame(format:string,width:number,height:number,seed=1,metadata:Record<string,unknown>={}):VideoFrameData{
 const layout=pixelLayout(format.replace(/^yuvj/,'yuv'),width,height),next=lcg(seed),data=Uint8Array.from({length:layout.bytes},(_,i)=>i%9<4?next():(i*5)&255);
 return {width,height,pixelFormat:format,planes:layout.planes.map(p=>data.subarray(p.offset,p.offset+p.bytes)),linesizes:layout.planes.map(p=>p.rowBytes),pts:null,metadata};
}
const base:MjpegEncoderOptions={qscale:3,huffman:'optimal',fdct:'neon',bitexact:false,maxFrameBytes:1<<24,maxPacketBytes:1<<24};
/** The forward DCT both integer versions approximate: 8 * (C u,v / 4) * sum f(x,y) cos cos, in natural order. */
function naiveDct(block:ArrayLike<number>):number[]{
 const out:number[]=[];
 for(let v=0;v<8;v++)for(let u=0;u<8;u++){
  let sum=0;for(let y=0;y<8;y++)for(let x=0;x<8;x++)sum+=block[y*8+x]!*Math.cos((2*x+1)*u*Math.PI/16)*Math.cos((2*y+1)*v*Math.PI/16);
  out.push(8*(u?1:Math.SQRT1_2)*(v?1:Math.SQRT1_2)*sum/4);
 }
 return out;
}
/** A baseline JPEG marker walk, independent of the encoder: segment markers in order with their payloads. */
function segments(data:Uint8Array):{marker:number;payload:Uint8Array}[]{
 const out:{marker:number;payload:Uint8Array}[]=[];let at=2;expect([data[0],data[1]]).toEqual([0xff,0xd8]);
 while(at<data.length){
  expect(data[at]).toBe(0xff);const marker=data[at+1]!;
  if(marker===0xd9){out.push({marker,payload:new Uint8Array(0)});expect(at+2).toBe(data.length);break;}
  const length=data[at+2]!*256+data[at+3]!,payload=data.subarray(at+4,at+2+length);out.push({marker,payload});at+=2+length;
  if(marker===0xda){while(!(data[at]===0xff&&data[at+1]!==0))at+=data[at]===0xff?2:1;}
 }
 return out;
}
describe('MJPEG encoder',()=>{
 it('computes the forward DCTs within rounding of the ideal transform and exactly on flat blocks',()=>{
  const next=lcg(9);let worstC=0,worstNeon=0;
  for(let n=0;n<600;n++){
   const input=Int16Array.from({length:64},(_,i)=>n%3===0?next():n%3===1?(i&1?255:0):((i*37+n)&255)),ideal=naiveDct(input);
   const c=Int16Array.from(input),neon=Int16Array.from(input);jpegFdctIslow8(c);fdctNeon(neon);
   for(let i=0;i<64;i++){worstC=Math.max(worstC,Math.abs(c[i]!-ideal[i]!));worstNeon=Math.max(worstNeon,Math.abs(neon[i]!-ideal[i]!));}
  }
  expect(worstC).toBeLessThan(2);expect(worstNeon).toBeLessThan(6);
  for(const value of [0,1,128,255]){
   for(const transform of [jpegFdctIslow8,fdctNeon]){const block=new Int16Array(64).fill(value);transform(block);expect(block[0]).toBe(64*value);expect(block.slice(1).every(v=>v===0)).toBe(true);}
  }
 });
 it('maps fixed quantizers and matrices like update_qscale and the MJPEG matrix scaling',()=>{
  for(let q=1;q<=31;q++)expect(mjpegQscale(Math.trunc(118*q),1,31)).toBe(q);
  expect([mjpegQscale(0,2,31),mjpegQscale(Math.trunc(118*0.5),1,31),mjpegQscale(Math.trunc(118*2.6),2,31),mjpegQscale(Math.trunc(118*200),2,31),mjpegQscale(Math.trunc(118*40),2,40)]).toEqual([2,1,3,31,40]);
  const intra=[8,16,19,22,26,27,29,34,16,16,22,24,27,29,34,37,19,22,26,27,29,34,34,38,22,22,26,27,29,34,37,40,22,26,27,29,32,35,40,48,26,27,29,32,35,40,48,58,26,27,29,34,38,46,56,69,27,29,35,38,46,56,69,83];
  for(const q of [1,2,5,31,69])expect(Array.from(mjpegQuantMatrix(q))).toEqual(intra.map((m,i)=>i?Math.min(255,Math.floor(m*q/8)):8));
 });
 it('builds length-limited optimal Huffman codes that no naive assignment beats',()=>{
  const next=lcg(3);
  for(let trial=0;trial<120;trial++){
   const symbols=1+trial%6,counts=new Int32Array(256);for(let k=0;k<symbols;k++)counts[(next()*7+k*13)&255]!+=1+(trial%4===0?1:next()*(trial%3?1:40));
   const {bits,values}=optimalHuffmanTable(counts),{size,code}=buildHuffmanCodes(bits,values);
   const used=[...counts.keys()].filter(s=>counts[s]),lengths=used.map(s=>size[s]!);
   expect(values.length).toBe(used.length);expect(lengths.every(l=>l>=1&&l<=16)).toBe(true);
   // The all-ones code stays free (the fake symbol 256) and codes are prefix free.
   expect(lengths.reduce((sum,l)=>sum+2**-l,0)).toBeLessThan(1);
   for(const a of used)for(const b of used)if(a!==b&&size[a]!<=size[b]!)expect(code[b]!>>(size[b]!-size[a]!)).not.toBe(code[a]);
   // Brute force: every length vector (1..8) with room for the reserved code costs at least as much.
   const cost=used.reduce((sum,s)=>sum+counts[s]!*size[s]!,0);let best=Infinity;
   const search=(index:number,kraft:number,total:number)=>{if(kraft>=1||total>=best)return;if(index===used.length){best=total;return;}for(let l=1;l<=used.length+1;l++)search(index+1,kraft+2**-l,total+l*counts[used[index]!]!);};
   search(0,0,0);expect(cost).toBe(best);
   // Values are ordered by code length.
   expect(Array.from(values).map(v=>size[v]!)).toEqual(Array.from(values).map(v=>size[v]!).sort((a,b)=>a-b));
  }
 });
 it('writes the baseline header, tables, comments and escaped scan the decoder reads back',()=>{
  for(const format of ['yuvj420p','yuvj422p','yuvj444p','yuv420p','yuv422p','yuv444p'])for(const [width,height] of [[1,1],[17,9],[40,33]] as const)for(const huffman of ['optimal','default'] as const){
   const source=frame(format,width,height,width+height),packet=encodeMjpeg(source,{...base,qscale:2,huffman,fdct:huffman==='optimal'?'neon':'islow'});
   const list=segments(packet.data),markers=list.map(s=>s.marker);
   expect(markers).toEqual([0xfe,0xdb,0xc4,0xc0,0xda,0xd9]);
   expect(new TextDecoder().decode(list[0]!.payload)).toBe(mjpegEncoderIdent+'\0');
   expect(list[1]!.payload.length).toBe(65);expect(list[3]!.payload[0]).toBe(8);
   expect([list[3]!.payload[1]!*256+list[3]!.payload[2]!,list[3]!.payload[3]!*256+list[3]!.payload[4]!]).toEqual([height,width]);
   const {frame:decoded}=createMjpegDecoder({idct:'c',maxFrameBytes:1<<24}).decode(packet.data);
   expect(decoded.pixelFormat).toBe(format.replace(/^yuv(?!j)/,'yuvj'));expect([decoded.width,decoded.height]).toEqual([width,height]);
   // q=2 keeps every sample close to the source.
   let worst=0;source.planes.forEach((plane,p)=>{const stride=source.linesizes[p]!,dstride=decoded.linesizes[p]!,rows=plane.length/stride;for(let y=0;y<rows;y++)for(let x=0;x<stride;x++)worst=Math.max(worst,Math.abs(plane[y*stride+x]!-decoded.planes[p]![y*dstride+x]!));});
   expect(worst,`${format} ${width}x${height}`).toBeLessThan(48);
   expect(packet.flags).toBe(1);
  }
  const options=encodeMjpeg(frame('yuv420p',16,16),{...base,bitexact:true,forceDuplicatedMatrix:true,sampleAspectRatio:{num:4n,den:3n},colorRange:'mpeg'});
  const list=segments(options.data);
  expect(list.map(s=>s.marker)).toEqual([0xe0,0xfe,0xdb,0xc4,0xc0,0xda,0xd9]);
  expect(Array.from(list[0]!.payload)).toEqual([0x4a,0x46,0x49,0x46,0,1,2,0,0,4,0,3,0,0]);
  expect(new TextDecoder().decode(list[1]!.payload)).toBe('CS=ITU601\0');
  expect(list[2]!.payload.length).toBe(130);
  const reduced=segments(encodeMjpeg(frame('yuvj420p',8,8),{...base,sampleAspectRatio:{num:200000n,den:3n}}).data)[0]!.payload;
  expect([reduced[8]!*256+reduced[9]!,reduced[10]!*256+reduced[11]!]).toEqual([65535,1]);
 });
 it('converts limited range to full range with the 15-bit scaler coefficients',()=>{
  expect([rangeToJpegSample(16,'luma'),rangeToJpegSample(235,'luma'),rangeToJpegSample(0,'luma'),rangeToJpegSample(255,'luma')]).toEqual([0,255,0,255]);
  expect([rangeToJpegSample(16,'chroma'),rangeToJpegSample(240,'chroma'),rangeToJpegSample(128,'chroma')]).toEqual([0,255,128]);
  for(let v=0;v<256;v++){
   // An independent restatement: ((v << 7) * ceil(floor(255 << 21 / range) / 128) + offset) >> 14, then (x + 64) >> 7.
   for(const [kind,max] of [['luma',235],['chroma',240]] as const){
    const coeff=Math.ceil(Math.floor(255*2097152/(max-16))/128),offset=255*2097152-max*128*coeff+8192,scaled=Math.min(32767,Math.floor((v*128*coeff+offset)/16384));
    expect(rangeToJpegSample(v,kind)).toBe(Math.max(0,Math.min(255,(scaled+64)>>7)));
    expect(Math.abs(rangeToJpegSample(v,kind)-Math.max(0,Math.min(255,(v-16)*255/(max-16))))).toBeLessThanOrEqual(1);
   }
  }
  const converted=convertYuvRangeToJpeg(frame('yuv422p',5,3),'yuvj422p',{maxFrameBytes:1<<20});
  expect([converted.pixelFormat,converted.metadata.colorRange]).toEqual(['yuvj422p',2]);
  expect(()=>convertYuvRangeToJpeg(frame('yuv420p',4,4,1,{colorRange:2}),'yuv420p',{maxFrameBytes:1<<20})).toThrow(RangeConversionError);
  expect(()=>convertYuvRangeToJpeg(frame('yuv420p',4,4),'yuv444p',{maxFrameBytes:1<<20})).toThrow(RangeConversionError);
  expect(()=>convertYuvRangeToJpeg(frame('yuv420p',64,64),'yuv420p',{maxFrameBytes:100})).toThrow(RangeConversionError);
 });
 it('rejects unsupported formats, sizes, budgets, settings and cancellation explicitly',()=>{
  expect(()=>encodeMjpeg(frame('gray',8,8),base)).toThrow(/does not support gray/);
  expect(()=>encodeMjpeg({...frame('yuv420p',8,8),width:65501},base)).toThrow(MjpegEncoderError);
  expect(()=>encodeMjpeg(frame('yuv420p',64,64),{...base,maxFrameBytes:100})).toThrow(/allocation budget/);
  expect(()=>encodeMjpeg(frame('yuv420p',64,64),{...base,maxPacketBytes:200})).toThrow(/allocation budget/);
  expect(()=>encodeMjpeg(frame('yuv420p',8,8),{...base,qscale:0})).toThrow(/qscale/);
  expect(()=>encodeMjpeg(frame('yuv420p',8,8),{...base,huffman:'adaptive' as never})).toThrow(/Huffman/);
  expect(()=>encodeMjpeg({...frame('yuv420p',8,8),linesizes:[4,4,4]},base)).toThrow(/stride/);
  const controller=new AbortController();controller.abort(new Error('stop'));
  expect(()=>encodeMjpeg(frame('yuv420p',8,8),{...base,signal:controller.signal})).toThrow('stop');
 });
 it('parses the encoder options and negotiates the pixel format like the pinned encoder',()=>{
  const parse=(text:string,arithmetic:'aarch64'|'scalar'|'x86_64'='aarch64')=>parseMjpegEncoderOptions(parseArgv([...text.split(' '),'/o']).outputs[0]!.options,arithmetic,'darwin-arm64');
  expect(parse('-q:v 5')).toEqual({qscale:5,huffman:'optimal',fdct:'neon',forceDuplicatedMatrix:false});
  expect(parse('-q:v 5','scalar').fdct).toBe('islow');
  expect(parse('-qscale:v 2 -huffman default -dct int -force_duplicated_matrix 1')).toEqual({qscale:2,huffman:'default',fdct:'islow',forceDuplicatedMatrix:true});
  expect([parse('-q 9 -q:v 4').qscale,parse('-q:v 4 -q 9').qscale,parse('-q:a 3 -q:v 12').qscale,parse('-q:v 1').qscale,parse('-q:v 1 -qmin 1').qscale,parse('-q:v 50 -qmax 40').qscale]).toEqual([4,9,12,2,1,40]);
  expect(parse('-q:v 3 -dct neon').fdct).toBe('neon');expect(parse('-q:v 3 -dct mmx').fdct).toBe('islow');
  const refusal=(text:string,arithmetic:'aarch64'|'x86_64'='aarch64')=>{try{parse(text,arithmetic);}catch(error){return error as ExecutionError;}return null;};
  for(const [text,code,message] of [['-qmin 2','unsupported-command',/fixed quantizer/],['-q:v -1','unsupported-command',/fixed quantizer/],['-q:v 2 -dct fastint','unsupported-command',/fastint/],['-q:v 2 -dct faan','unsupported-command',/faan/],
   ['-q:v 2 -qmin 5 -qmax 3','invalid-arguments',/qmin and or qmax/],['-q:v 2 -qmin 0','invalid-arguments',/qmin and or qmax/],['-q:v abc','invalid-arguments',/Expected number for q:v but found: abc/],['-q:v 1k','unsupported-command',/av_strtod/],['-q:v 2 -huffman 3','invalid-arguments',/huffman/],['-q:v:1 2','unsupported-command',/fixed quantizer/]] as const){
   const error=refusal(text);expect(error,text).toBeInstanceOf(ExecutionError);expect(error!.code,text).toBe(code);expect(error!.message,text).toMatch(message);
  }
  expect(refusal('-q:v 2','x86_64')!.message).toMatch(/linux-x64 profile/);
  expect(negotiateMjpegPixelFormat('yuv420p',null)).toEqual({pixelFormat:'yuv420p',rangeConvert:true});
  expect(negotiateMjpegPixelFormat('yuvj422p',null)).toEqual({pixelFormat:'yuvj422p',rangeConvert:false});
  expect(negotiateMjpegPixelFormat('yuvj444p','yuv444p')).toEqual({pixelFormat:'yuv444p',rangeConvert:false});
  expect(negotiateMjpegPixelFormat('yuv420p','yuvj420p')).toEqual({pixelFormat:'yuvj420p',rangeConvert:true});
  for(const [input,output] of [['rgb24',null],['gray',null],['yuv420p','yuv422p'],['yuv420p','nv12'],['yuv420p10le',null]] as const)expect(()=>negotiateMjpegPixelFormat(input,output)).toThrow(ExecutionError);
 });
 it('plans rawvideo to image2/mjpeg outputs and refuses before opening any output',async()=>{
  const files=new Map<string,Uint8Array>([['/in',frame('yuv420p',18,10).planes.reduce((all,plane)=>Uint8Array.from([...all,...plane]),new Uint8Array(0))]]);let opened=0;
  const filesystem:VirtualFileSystem={async openRead(path):Promise<ReadHandle>{const data=files.get(path);if(!data)throw new Error('missing '+path);return {size:BigInt(data.length),async readAt(at,length){return data.subarray(Number(at),Number(at)+length);}};},
   async openWrite(path):Promise<WriteHandle>{opened++;const chunks:Uint8Array[]=[];return {async write(chunk){chunks.push(Uint8Array.from(chunk));},async commit(){files.set(path,Uint8Array.from(chunks.flatMap(c=>[...c])));},async abort(){}};}};
  const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'aarch64'}),budget:{maxResidentBytes:1<<24,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:10000}});
  const raw=['-f','rawvideo','-pixel_format','yuv420p','-video_size','18x10','-i','/in'];
  const ok=await ffmpeg.exec([...raw,'-q:v','4','-frames:v','1','/thumb.jpg']);
  expect(ok.exitCode).toBe(0);expect(ok.outputs).toEqual(['/thumb.jpg']);
  const direct=encodeMjpeg(convertYuvRangeToJpeg(frame('yuv420p',18,10),'yuv420p',{maxFrameBytes:1<<20}),{...base,qscale:4});
  expect(Buffer.from(files.get('/thumb.jpg')!).equals(Buffer.from(direct.data))).toBe(true);
  const before=opened;
  for(const [args,message] of [[['-frames:v','1','/a.jpg'],/fixed quantizer/],[['-q:v','3','-vf','hflip','/a.jpg'],/after -vf/],[['-q:v','3','-c:v','mjpeg','-f','framecrc','/a'],/raw mjpeg muxer/],[['-q:v','3','-thread_type','slice','/a.mjpeg'],/slice threading/],[['-q:v','3','-pix_fmt','yuv444p','/a.jpg'],/chroma conversion/],[['-q:v','3','-c:v','rawvideo','-f','mjpeg','/a'],/takes only the mjpeg encoder/],[['-q:v','3','-f','rawvideo','/a'],/Unsupported raw video output option: -q:v/]] as const){
   const result=await ffmpeg.exec([...raw,...args]);
   expect(result.exitCode,args.join(' ')).toBe(1);expect(JSON.stringify(result.diagnostics),args.join(' ')).toMatch(message);expect(result.outputs).toEqual([]);
  }
  expect(opened).toBe(before);
  expect(parseArgv(['-i','/in','-q:v','2','-qscale:v','3','-qmin','1','-qmax','9','-huffman','default','-force_duplicated_matrix','1','-dct','int','/o']).outputs[0]!.options.map(o=>o.name)).toEqual(['-q:v','-qscale:v','-qmin','-qmax','-huffman','-force_duplicated_matrix','-dct']);
 });
});
