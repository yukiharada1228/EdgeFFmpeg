import {expect,it} from 'vitest';
import {createV210Decoder,decodeR210,decodeV210x,encodeR210,encodeV210,r210AlignedWidth,r210PacketBytes,resolveV210Stride,v210PacketBytes,v210Stride,V210Error} from '@edge-ffmpeg/avcodec';
import {highDepthPixelLayout,isHighDepthPixelFormat,pixelLayout} from '@edge-ffmpeg/avutil';
import type {MediaPacket,VideoFrameData} from '@edge-ffmpeg/avutil';
import {muxPackedVideo,openFixedPacketVideo,v210DemuxPacketBytes} from '@edge-ffmpeg/containers';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {wantsPackedTenBitVideo} from '../../packages/avformat/src/packed-ten-bit-video.js';
import {parseArgv} from '@edge-ffmpeg/cli';
const options={maxFrameBytes:1<<22},rate={num:25n,den:1n};
const sample=(seed:number)=>{let state=seed>>>0||1;return ()=>{state^=state<<13;state>>>=0;state^=state>>>17;state^=state<<5;state>>>=0;return state;};};
/** Padded planar frame with 16-bit (or 8-bit) samples from a generator. */
function frame(pixelFormat:string,width:number,height:number,value:(plane:number,x:number,y:number)=>number,padding=6):VideoFrameData{
 const deep=pixelFormat!=='yuv422p',layout=deep?highDepthPixelLayout(pixelFormat,width,height):pixelLayout(pixelFormat,width,height),size=deep?2:1;
 const planes=layout.planes.map((plane,index)=>{const stride=plane.rowBytes+padding,data=new Uint8Array(stride*plane.height);for(let y=0;y<plane.height;y++)for(let x=0;x<plane.width;x++){const v=value(index,x,y);data[y*stride+x*size]=v&255;if(deep)data[y*stride+x*size+1]=v>>>8&255;}return {data,stride};});
 return {width,height,pixelFormat,planes:planes.map(plane=>plane.data),linesizes:planes.map(plane=>plane.stride),pts:{value:4n,timeBase:{num:1n,den:25n}},metadata:{}};
}
const get=(f:VideoFrameData,plane:number,x:number,y:number)=>f.pixelFormat==='yuv422p'?f.planes[plane]![y*f.linesizes[plane]!+x]!:f.planes[plane]![y*f.linesizes[plane]!+2*x]!|f.planes[plane]![y*f.linesizes[plane]!+2*x+1]!<<8;
/** Adler-32 with a zero seed (framecrc), restated directly. */
const adler=(data:Uint8Array)=>{let a=0,b=0;for(const byte of data){a=(a+byte)%65521;b=(b+a)%65521;}return ((b*65536+a)>>>0).toString(16).padStart(8,'0');};
const packet=(data:Uint8Array):MediaPacket=>({streamIndex:0,data,pts:2n,dts:2n,duration:1n,timeBase:{num:1n,den:25n},flags:1});
/** Independent v210 restatement: each line is the component sequence Cb0 Y0 Cr0 Y1 Cb1 Y2 Cr1 Y3 ...,
 * three 10-bit values per little-endian word, lines padded with zero to 48-pixel multiples. */
function naiveV210(f:VideoFrameData):Uint8Array{
 const eight=f.pixelFormat==='yuv422p',lineBytes=Math.ceil(f.width/48)*128,out=new Uint8Array(lineBytes*f.height);
 const clip=(v:number)=>eight?Math.min(Math.max(v,1),254)*4:Math.min(Math.max(v,4),1019);
 for(let y=0;y<f.height;y++){
  const sequence:number[]=[];
  for(let x=0;x<f.width;x+=2)sequence.push(clip(get(f,1,x/2,y)),clip(get(f,0,x,y)),clip(get(f,2,x/2,y)),clip(get(f,0,x+1,y)));
  for(let i=0;i<sequence.length;i+=3){const word=(sequence[i]??0)|(sequence[i+1]??0)<<10|(sequence[i+2]??0)<<20,offset=y*lineBytes+i/3*4;out[offset]=word&255;out[offset+1]=word>>>8&255;out[offset+2]=word>>>16&255;out[offset+3]=word>>>24;}
 }
 return out;
}
/** Inverse restatement: samples in sequence order, pixel pairs Cb Y Cr Y, stopping at the line width. */
function naiveV210Decode(data:Uint8Array,width:number,height:number,stride:number):number[][]{
 const y:number[]=[],u:number[]=[],v:number[]=[];
 for(let row=0;row<height;row++){
  const sequence:number[]=[];for(let offset=row*stride;sequence.length<2*width+3;offset+=4){const word=(data[offset]??0)|(data[offset+1]??0)<<8|(data[offset+2]??0)<<16|(data[offset+3]??0)<<24;sequence.push(word&1023,word>>>10&1023,word>>>20&1023);}
  for(let x=0,i=0;x<width;x+=2,i+=4){u.push(sequence[i]!);y.push(sequence[i+1]!);v.push(sequence[i+2]!);if(x+1<width)y.push(sequence[i+3]!);}
 }
 return [y,u,v];
}
const planesOf=(f:VideoFrameData)=>f.planes.map((plane,index)=>{const values:number[]=[],layout=highDepthPixelLayout(f.pixelFormat,f.width,f.height).planes[index]!;for(let y=0;y<layout.height;y++)for(let x=0;x<layout.width;x++)values.push(get(f,index,x,y));return values;});
it('packs v210 like an independent component-sequence restatement for every remainder and clip edge',()=>{
 for(const pixelFormat of ['yuv422p10le','yuv422p'])for(const width of [2,4,6,8,10,12,14,46,48,50,94,96,98])for(const height of [1,3]){
  const next=sample(width*13+height),f=frame(pixelFormat,width,height,()=>{const r=next();return pixelFormat==='yuv422p'?r&255:[0,1,3,4,5,1018,1019,1020,1023,1024,65535][r%11]!*(r&1)+(r>>>8&1023)*(1-(r&1));});
  const encoded=encodeV210(f,rate,options);
  expect(Buffer.from(encoded.data).equals(Buffer.from(naiveV210(f))),`${pixelFormat} ${width}x${height}`).toBe(true);
  expect(encoded.data.length).toBe(v210PacketBytes(width,height));expect(encoded.pts).toBe(4n);expect(encoded.timeBase).toEqual({num:1n,den:25n});
 }
 expect(()=>encodeV210(frame('yuv422p10le',3,2,()=>0),rate,options)).toThrow('v210 needs even width');
 expect(()=>encodeV210(frame('gbrp10le',4,2,()=>0),rate,options)).toThrow(/does not support pixel format gbrp10le/);
 expect(()=>encodeV210(frame('yuv422p10le',48,4,()=>0),rate,{maxFrameBytes:256})).toThrow(/exceed/);
 expect(()=>encodeV210({...frame('yuv422p10le',4,2,()=>0),linesizes:[2,8,8]},rate,options)).toThrow(/stride or storage/);
 expect([1,6,7,47,48,49,96,97].map(width=>v210Stride(width))).toEqual([128,128,128,128,128,256,256,384]);
 expect([v210Stride(7,6),v210Stride(7,12),v210Stride(7,24)]).toEqual([32,32,64]);expect(()=>v210Stride(7,8)).toThrow();
});
it('unpacks v210 like the inverse restatement, with small-padding, custom and strideless strides',()=>{
 for(const width of [1,2,3,4,5,6,7,11,12,13,47,48,49])for(const height of [4,5]){
  const size=v210PacketBytes(width,height),next=sample(width*7+height),data=Uint8Array.from({length:size},()=>next()&255);
  const decoded=createV210Decoder({width,height,...options}).decode(packet(data));
  expect(decoded.pixelFormat).toBe('yuv422p10le');expect(decoded.pts).toEqual({value:2n,timeBase:{num:1n,den:25n}});
  expect(planesOf(decoded),`${width}x${height}`).toEqual(naiveV210Decode(data,width,height,v210Stride(width)));
 }
 // A packet of exactly 6/12/24-pixel aligned lines is accepted once with a warning.
 const warnings:string[]=[],decoder=createV210Decoder({width:2,height:4,...options,onWarning:message=>warnings.push(message)}),small=Uint8Array.from({length:64},(_,i)=>i*7&255);
 expect(planesOf(decoder.decode(packet(small)))).toEqual(naiveV210Decode(small,2,4,16));decoder.decode(packet(small));
 expect(warnings).toEqual(['Broken v210 with too small padding (16 byte) detected']);
 expect(resolveV210Stride(7,4,32*4)).toEqual({stride:32,warningAlign:12});expect(resolveV210Stride(7,4,64*4)).toEqual({stride:64,warningAlign:24});
 expect(()=>resolveV210Stride(7,4,100)).toThrow('packet too small');
 const custom=Uint8Array.from({length:36*4},(_,i)=>i*5&255);
 expect(planesOf(createV210Decoder({width:10,height:4,customStride:36,...options}).decode(packet(custom)))).toEqual(naiveV210Decode(custom,10,4,36));
 // Strideless: one line of width*height pixels, then cut into lines.
 const strideless=Uint8Array.from({length:128},(_,i)=>i*3&255),[y,u,v]=naiveV210Decode(strideless,12,1,0);
 expect(planesOf(createV210Decoder({width:4,height:3,customStride:-1,...options}).decode(packet(strideless)))).toEqual([y,u,v]);
 expect(()=>createV210Decoder({width:3,height:4,customStride:-1,...options}).decode(packet(strideless))).toThrow('Strideless v210 is not supported for size 3x4');
 expect(()=>createV210Decoder({width:4,height:3,...options}).decode(packet(new Uint8Array(384)))).toThrow(/undecoded/);
 expect(()=>createV210Decoder({width:96,height:4,customStride:4,...options}).decode(packet(new Uint8Array(16)))).toThrow(/beyond the packet padding/);
 expect(()=>createV210Decoder({width:10,height:4,customStride:-2,...options})).toThrow('Invalid v210 custom_stride');
 expect(()=>createV210Decoder({width:10,height:4,customStride:2147483647,...options})).toThrow('Invalid v210 custom_stride');
});
it('decodes v210x as big-endian words at bits 22/12/2, left-justified, with the phase continuing across lines',()=>{
 for(const [width,height]of [[2,1],[2,3],[4,2],[6,1],[8,3],[10,2],[48,2]] as const){
  const size=v210DemuxPacketBytes(width,height),next=sample(width+height*9),data=Uint8Array.from({length:size},()=>next()&255),sequence:number[]=[];
  for(let offset=0;sequence.length<2*width*height;offset+=4){const word=(data[offset]!<<24|data[offset+1]!<<16|data[offset+2]!<<8|data[offset+3]!)>>>0;sequence.push((word>>>22&1023)<<6,(word>>>12&1023)<<6,(word>>>2&1023)<<6);}
  const y:number[]=[],u:number[]=[],v:number[]=[];for(let i=0;i<width*height/2;i++){u.push(sequence[4*i]!);y.push(sequence[4*i+1]!);v.push(sequence[4*i+2]!);y.push(sequence[4*i+3]!);}
  const decoded=decodeV210x(packet(data),{width,height,...options});expect(decoded.pixelFormat).toBe('yuv422p16le');expect(planesOf(decoded),`${width}x${height}`).toEqual([y,u,v]);
 }
 expect(()=>decodeV210x(packet(new Uint8Array(64)),{width:3,height:2,...options})).toThrow('v210x needs even width');
 expect(()=>decodeV210x(packet(new Uint8Array(20)),{width:4,height:2,...options})).toThrow('Packet too small');
});
it('packs and unpacks r210/r10k like independent word formulas, including unmasked sample spill',()=>{
 for(const codec of ['r210','r10k'] as const)for(const [width,height]of [[1,1],[3,2],[63,1],[64,2],[65,2]] as const){
  const next=sample(width*3+height+codec.length),f=frame('gbrp10le',width,height,()=>{const r=next();return r&1?r>>>4&1023:r>>>8&65535;}),encoded=encodeR210(f,codec,rate,options),aligned=r210AlignedWidth(codec,width);
  expect(encoded.data.length).toBe(r210PacketBytes(codec,width,height));expect(aligned).toBe(codec==='r10k'?width:Math.ceil(width/64)*64);
  const view=new DataView(encoded.data.buffer);
  for(let y=0;y<height;y++)for(let x=0;x<aligned;x++){
   const word=view.getUint32((y*aligned+x)*4,false),g=get(f,0,x,y),b=get(f,1,x,y),r=get(f,2,x,y);
   const expected=x>=width?0n:codec==='r210'?BigInt(r)<<20n|BigInt(g)<<10n|BigInt(b):BigInt(r)<<22n|BigInt(g)<<12n|BigInt(b)<<2n;
   expect(word,`${codec} ${width}x${height} ${x},${y}`).toBe(Number(expected&0xffffffffn));
  }
  const decoded=decodeR210(packet(encoded.data),{codec,width,height,...options});
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
   const word=view.getUint32((y*aligned+x)*4,false),shift=codec==='r210'?0:2;
   expect([get(decoded,0,x,y),get(decoded,1,x,y),get(decoded,2,x,y)]).toEqual([word>>>(10+shift)&1023,word>>>shift&1023,word>>>(20+shift)&1023]);
  }
 }
 expect(()=>decodeR210(packet(new Uint8Array(255)),{codec:'r210',width:1,height:1,...options})).toThrow('packet too small');
 expect(()=>encodeR210(frame('yuv422p10le',4,1,()=>0),'r10k',rate,options)).toThrow(/does not support pixel format/);
});
it('lays out the 16-bit-container formats without widening the general pixelLayout',()=>{
 expect(highDepthPixelLayout('yuv422p10le',5,3).planes.map(plane=>[plane.width,plane.rowBytes,plane.offset])).toEqual([[5,10,0],[3,6,30],[3,6,48]]);
 expect(highDepthPixelLayout('gbrp10le',5,3).bytes).toBe(90);expect(highDepthPixelLayout('yuv422p16le',4,1).bits).toBe(16);
 expect(isHighDepthPixelFormat('gbrp10le')).toBe(true);expect(isHighDepthPixelFormat('gbrp12le')).toBe(false);
 expect(()=>pixelLayout('gbrp10le',2,2)).toThrow('Unsupported video pixel format');expect(()=>highDepthPixelLayout('yuv422p12le',2,2)).toThrow('Unsupported video pixel format');
 expect(v210DemuxPacketBytes(10,4)).toBe(512);expect(v210DemuxPacketBytes(49,1)).toBe(256);
});
it('demuxes fixed packets with a flagged short tail and muxes rawvideo/framecrc with bounded writes',async()=>{
 const data=Uint8Array.from({length:23},(_,i)=>i),reads:number[]=[];
 const video=await openFixedPacketVideo({size:23n,async readAt(offset,length){reads.push(length);return data.slice(Number(offset),Number(offset)+Math.min(length,3));}},{packetBytes:10,frameRate:{num:30000n,den:1001n},maxReadBytes:4,maxFrameBytes:10});
 expect(video.info).toMatchObject({fullPackets:2n,tailBytes:3,timeBase:{num:1001n,den:30000n}});
 const packets:MediaPacket[]=[];for await(const p of video.packets())packets.push(p);
 expect(packets.map(p=>[p.pts,p.data.length,p.flags])).toEqual([[0n,10,1],[1n,10,1],[2n,3,3]]);expect(Math.max(...reads)).toBeLessThanOrEqual(4);
 const without:MediaPacket[]=[];for await(const p of video.packets(0n,5n,false))without.push(p);expect(without.length).toBe(2);
 const chunks:Uint8Array[]=[];let committed=false;
 async function* source(){yield* packets;}
 await muxPackedVideo({async write(c){chunks.push(c.slice());},async commit(){committed=true;},async abort(){throw new Error('unexpected abort');}},source(),{codecId:'v210',width:10,height:4,timeBase:{num:1001n,den:30000n},framecrc:true,bitexact:true,maxPacketBytes:10,maxWriteBytes:7});
 expect(committed).toBe(true);expect(Math.max(...chunks.map(c=>c.length))).toBeLessThanOrEqual(7);
 expect(Buffer.concat(chunks).toString()).toBe('#tb 0: 1001/30000\n#media_type 0: video\n#codec_id 0: v210\n#dimensions 0: 10x4\n#sar 0: 0/1\n'+packets.map(p=>`0, ${String(p.pts).padStart(10)}, ${String(p.pts).padStart(10)},        1, ${String(p.data.length).padStart(8)}, 0x${adler(p.data)}${p.flags===3?', F=0x3':''}\n`).join(''));
 let aborted=false;
 await expect(muxPackedVideo({async write(){},async commit(){},async abort(){aborted=true;}},source(),{codecId:'v210',width:10,height:4,timeBase:{num:1n,den:25n},framecrc:false,bitexact:true,maxPacketBytes:10,maxWriteBytes:7})).rejects.toThrow('Invalid packed video output packet');expect(aborted).toBe(true);
});
function memoryFilesystem(files:Record<string,Uint8Array>){
 const log:string[]=[],written:Record<string,Uint8Array>={};
 const filesystem:VirtualFileSystem={async openRead(path){log.push('read '+path);const data=files[path];if(!data)throw new Error('missing');return {size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+length);}};},
  async openWrite(path){log.push('write '+path);const chunks:Uint8Array[]=[];return {async write(chunk){chunks.push(chunk.slice());},async commit(){written[path]=Buffer.concat(chunks);},async abort(){}};}};
 return {filesystem,log,written};
}
it('routes only packed 10-bit commands and refuses unscoped requests before opening any file',async()=>{
 const route=(text:string)=>wantsPackedTenBitVideo(parseArgv(text.split(' ')));
 expect(route('-f v210 -s 10x4 -i /a -f rawvideo /b')).toBe(true);expect(route('-f v210x -s 10x4 -i /a -f framecrc /b')).toBe(true);
 expect(route('-f rawvideo -s 10x4 -i /a -c:v v210 -f rawvideo /b')).toBe(true);expect(route('-f rawvideo -pix_fmt gbrp10le -s 10x4 -i /a -f rawvideo /b')).toBe(true);
 expect(route('-f rawvideo -s 10x4 -c:v r10k -i /a -f rawvideo /b')).toBe(true);expect(route('-f rawvideo -s 10x4 -i /a -c:v avrp -f rawvideo /b')).toBe(true);
 expect(route('-f rawvideo -s 10x4 -i /a -c:v rawvideo -f rawvideo /b')).toBe(false);expect(route('-f rawvideo -pix_fmt yuv422p -s 10x4 -i /a -f framecrc /b')).toBe(false);
 for(const [command,pattern]of [
  ['-f v210 -s 10x4 -i /in -f mov /out','mov muxer is not implemented'],
  ['-f v210 -s 10x4 -i /in -c:v avui -f rawvideo /out','avui encoder is not implemented'],
  ['-f v210 -s 10x4 -i /in -r 30 -f rawvideo /out','Unsupported packed 10-bit output option: -r'],
  ['-f v210 -s 10x4 -i /in -i /in2 -f rawvideo /out','one input and one output'],
  ['-f v210 -s 10x4 -i /in -f rawvideo /in','paths must differ'],
  ['-f v210 -s 10x4 -custom_stride 1e3 -i /in -f rawvideo /out','custom_stride'],
  ['-f v210x -s 10x4 -custom_stride 64 -i /in -f rawvideo /out','custom_stride is a v210 decoder option'],
  ['-loglevel error -f v210 -s 10x4 -i /in -f rawvideo /out','Unsupported packed 10-bit global option'],
  ['-f v210 -s 10x4 -i /in -c:v v210 -pix_fmt yuv422p -f rawvideo /out','output pixel format yuv422p'],
  ['-f v210 -s 10x4 -i /in -c copy -pix_fmt yuv422p10le -f rawvideo /out','Stream copy cannot change the pixel format'],
  ['-f v210 -s 4800x4000 -i /in -f rawvideo /out','budget'],
 ] as const){
  const {filesystem,log}=memoryFilesystem({'/in':new Uint8Array(512)}),result=await new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:1<<20,maxPendingPackets:2,maxCpuTimeMs:1000}}).exec(command.split(' '));
  expect(result.exitCode,command).not.toBe(0);expect(JSON.stringify(result.diagnostics),command).toContain(pattern);expect(log,command).toEqual([]);
 }
});
it('refuses frame limits before a decisive corrupt tail after sizing the input, and maps custom_stride range errors to 222 before any I/O',async()=>{
 const run=async(command:string,files:Record<string,Uint8Array>)=>{const {filesystem,log}=memoryFilesystem(files),result=await new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:1<<20,maxPendingPackets:2,maxCpuTimeMs:1000}}).exec(command.split(' '));return {result,log};};
 const tail={'/in':new Uint8Array(512*3+100)};
 for(const command of ['-xerror -f v210 -s 10x4 -i /in -frames:v 2 -f rawvideo /out','-xerror -f v210 -s 10x4 -i /in -c copy -frames:v 1 -f rawvideo /out','-max_error_rate 0 -f v210 -s 10x4 -i /in -frames:v 0 -f rawvideo /out']){
  const {result,log}=await run(command,tail);expect(result.exitCode,command).toBe(1);expect(JSON.stringify(result.diagnostics)).toContain('read-ahead timing');expect(log,command).toEqual(['read /in']);
 }
 // The limit equals the full-packet count (3): the tail is reached, as probed on Native.
 for(const [command,status]of [['-xerror -f v210 -s 10x4 -i /in -frames:v 3 -f rawvideo /out',183],['-max_error_rate 0 -f v210 -s 10x4 -i /in -frames:v 3 -f rawvideo /out',69],['-f v210 -s 10x4 -i /in -frames:v 1 -f rawvideo /out',0]] as const){
  const {result,log}=await run(command,tail);expect(result.exitCode,command).toBe(status);expect(log,command).toEqual(['read /in','write /out']);
 }
 for(const value of ['-2','-1.5','-1e1','2147483648']){
  const {result,log}=await run(`-f v210 -s 10x4 -custom_stride ${value} -i /in -f rawvideo /out`,tail);
  expect(result.exitCode,value).toBe(222);expect(result.diagnostics[0]?.message).toBe(`Value ${Number(value).toFixed(6)} for parameter 'custom_stride' out of range [-1 - 2.14748e+09]`);expect(log).toEqual([]);
 }
 const copy=await run('-f v210 -s 10x4 -custom_stride -2 -i /in -c copy -f rawvideo /out',tail);expect(copy.result.exitCode).toBe(1);expect(copy.log).toEqual([]);
});
it('executes v210 round trips in memory, honours cancellation and reports the small-padding warning',async()=>{
 const width=10,height=4,raw=Uint8Array.from({length:highDepthPixelLayout('yuv422p10le',width,height).bytes*2},(_,i)=>i*29&255),{filesystem,written}=memoryFilesystem({'/in.yuv':raw});
 const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:1<<20,maxPendingPackets:2,maxCpuTimeMs:1000}});
 expect((await ffmpeg.exec(['-f','rawvideo','-pix_fmt','yuv422p10le','-s','10x4','-i','/in.yuv','-c:v','v210','-f','rawvideo','/a.v210'])).exitCode).toBe(0);
 const encoded=written['/a.v210']!;expect(encoded.length).toBe(1024);
 expect(Buffer.from(encoded.subarray(0,512)).equals(Buffer.from(naiveV210(frame('yuv422p10le',width,height,(plane,x,y)=>{const l=highDepthPixelLayout('yuv422p10le',width,height).planes[plane]!;return raw[l.offset+y*l.rowBytes+2*x]!|raw[l.offset+y*l.rowBytes+2*x+1]!<<8;}))))).toBe(true);
 const decodeFs=memoryFilesystem({'/a.v210':encoded}),decoded=await new FFmpeg({filesystem:decodeFs.filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:1<<20,maxPendingPackets:2,maxCpuTimeMs:1000}}).exec(['-f','v210','-s','10x4','-i','/a.v210','-f','framecrc','-bitexact','/a.crc']);
 expect(decoded.exitCode).toBe(0);expect(Buffer.from(decodeFs.written['/a.crc']!).toString()).toMatch(/^#tb 0: 1\/25\n#media_type 0: video\n#codec_id 0: rawvideo\n#dimensions 0: 10x4\n#sar 0: 0\/1\n0, +0, +0, +1, +160, 0x[0-9a-f]{8}\n0, +1, +1, +1, +160, 0x[0-9a-f]{8}\n$/);
 const small=memoryFilesystem({'/s.v210':new Uint8Array(512+64)}),warned=await new FFmpeg({filesystem:small.filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:1<<20,maxPendingPackets:2,maxCpuTimeMs:1000}}).exec(['-f','v210','-s','2x4','-i','/s.v210','-f','framecrc','/s.crc']);
 expect(warned.exitCode).toBe(0);expect(warned.diagnostics).toContainEqual({code:'v210-padding',message:'Broken v210 with too small padding (16 byte) detected'});
 const controller=new AbortController();controller.abort();
 await expect(new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:1<<20,maxPendingPackets:2,maxCpuTimeMs:1000}}).exec(['-f','rawvideo','-pix_fmt','yuv422p10le','-s','10x4','-i','/in.yuv','-c:v','v210','-f','rawvideo','/c.v210'],{signal:controller.signal}).then(result=>result.exitCode)).resolves.not.toBe(0);
 expect(written['/c.v210']).toBeUndefined();
 expect(new V210Error('x')).toBeInstanceOf(Error);
});
