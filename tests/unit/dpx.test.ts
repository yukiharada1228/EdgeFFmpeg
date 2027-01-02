import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,describe,expect,it} from 'vitest';
import {DPX_HEADER_SIZE,DpxEncodeError,ImageCodecBudgetError,ImageCodecDecodeError,ImageCodecUnsupportedError,createDpxDecoder,dpxDecoderPixelFormats,dpxEncoderIdent,dpxEncoderPixelFormats,dpxEncoderStoredPixelFormats,dpxPacketBytes,encodeDpx,imageCodecPlaneRows} from '@edge-ffmpeg/avcodec';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {dpxProbeScore,imagePipeProbeScore} from '@edge-ffmpeg/containers';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {image2InputCodecs} from '../../packages/avformat/src/image2-input.js';
import {imageCodecEncoderTarget,imageCodecPacketBytes,parseImageCodecEncoderOptions} from '../../packages/avformat/src/image-codec-output.js';
import {image2Encoders} from '../../packages/avformat/src/image2-output.js';
import {noise} from '../helpers/tiff-synth.js';
import {dpx10RgbPayload,dpx8Payload,writeDpx} from '../helpers/dpx-synth.js';

// Independent restatement: a naive DPX reader written from the SMPTE 268M field layout (magic and byte order, the
// image element's descriptor, bit depth, packing and data offset, 32-bit aligned rows, 10-bit components as fields of
// one 32-bit word per RGB pixel) checks what the encoder writes; the decoder is checked against pictures computed
// directly from the synthesized files' samples.
const options={maxFrameBytes:1<<24};
const frame=(pixelFormat:string,width:number,height:number,planes:Uint8Array[],linesizes:number[]):VideoFrameData=>({width,height,pixelFormat,planes,linesizes,pts:null,metadata:{}});
function naiveDpx(file:Uint8Array){
 const little=String.fromCharCode(...file.subarray(0,4))==='XPDS',view=new DataView(file.buffer,file.byteOffset,file.byteLength);
 const u32=(at:number)=>view.getUint32(at,little),u16=(at:number)=>view.getUint16(at,little);
 const width=u32(772),height=u32(776),descriptor=file[800]!,bits=file[803]!,offset=u32(808);
 const creatorEnd=file.indexOf(0,160),creator=String.fromCharCode(...file.subarray(160,creatorEnd<0||creatorEnd>260?260:creatorEnd));
 const components=descriptor===6?1:descriptor===50?3:4;
 const rows:Uint8Array[]=[];const rgb10:number[][]=[];
 if(bits===8){const stride=Math.ceil(width*components/4)*4;for(let y=0;y<height;y++)rows.push(file.subarray(offset+y*stride,offset+y*stride+width*components));}
 else for(let i=0;i<width*height;i++){const word=u32(offset+4*i);rgb10.push([(word>>>22)&1023,(word>>>12)&1023,(word>>>2)&1023,word&3]);}
 return {little,magic:String.fromCharCode(...file.subarray(0,4)),headerSize:u32(4),version:String.fromCharCode(...file.subarray(8,12)),fileSize:u32(16),ditto:u32(20),genericSize:u32(24),creator,encryption:u32(660),
  orientation:u16(768),elements:u16(770),width,height,descriptor,transfer:file[801]!,colorimetric:file[802]!,bits,packing:u16(804),encoding:u16(806),offset,aspect:[u32(1628),u32(1632)],rows,rgb10,length:file.length};
}
/** Tight samples of a decoded picture's first plane rows. */
const planeRows=(plane:Uint8Array,linesize:number,rowBytes:number,height:number)=>Array.from({length:height},(_,y)=>plane.subarray(y*linesize,y*linesize+rowBytes));

describe('dpxenc.c encode_frame',()=>{
 it('writes the generic header, the creator field and 32-bit aligned 8-bit rows for every stored format',()=>{
  for(const [format,components,descriptor] of [['gray',1,6],['rgb24',3,50],['rgba',4,51],['abgr',4,52]] as const)for(const [w,h] of [[1,1],[5,3],[37,4],[8,2]] as const)for(const bitexact of [false,true]){
   const linesize=w*components+7,data=noise(linesize*h,w+h);
   const packet=encodeDpx(frame(format,w,h,[data],[linesize]),{bitexact,sampleAspectRatio:{num:0n,den:1n}});
   const file=naiveDpx(packet);
   expect(file).toMatchObject({little:true,magic:'XPDS',headerSize:1664,version:'V1.0',fileSize:packet.length,ditto:1,genericSize:1664,encryption:0xffffffff,orientation:0,elements:1,width:w,height:h,descriptor,transfer:4,colorimetric:4,bits:8,packing:0,encoding:0,offset:1664,aspect:[0,1]});
   expect(file.creator).toBe(bitexact?'':'Lavc63.1.102');
   expect(packet.length).toBe(1664+Math.ceil(w*components/4)*4*h);
   expect(packet.length).toBe(dpxPacketBytes(format,w,h));
   for(let y=0;y<h;y++)expect([...file.rows[y]!]).toEqual([...data.subarray(y*linesize,y*linesize+w*components)]);
   // The row padding and every unnamed header byte are zero.
   const stride=Math.ceil(w*components/4)*4;for(let y=0;y<h;y++)expect(packet.subarray(1664+y*stride+w*components,1664+(y+1)*stride).every(byte=>byte===0)).toBe(true);
   const named=new Set([...Array(28).keys(),...Array.from({length:100},(_,i)=>160+i),660,661,662,663,...Array.from({length:44},(_,i)=>768+i),1628,1629,1630,1631,1632,1633,1634,1635]);
   for(let at=0;at<1664;at++)if(!named.has(at))expect(packet[at],`header byte ${at}`).toBe(0);
  }
  expect(dpxEncoderIdent).toBe('Lavc63.1.102');expect(DPX_HEADER_SIZE).toBe(1664);
 });
 it('packs gbrp10le into method A words with the G << 12 | B << 2 | R << 22 overlap of out-of-range samples',()=>{
  for(const [w,h] of [[1,1],[7,3],[16,5]] as const)for(const wild of [false,true]){
   const planes=[0,1,2].map(p=>{const d=noise(2*w*h+6*h,w*3+p+(wild?9:0));if(!wild)for(let i=1;i<d.length;i+=2)d[i]!&=3;return d;}),linesizes=[2*w+6,2*w+6,2*w+6];
   const packet=encodeDpx(frame('gbrp10le',w,h,planes,linesizes),{bitexact:true,sampleAspectRatio:{num:16n,den:9n}});
   const file=naiveDpx(packet);
   expect(file).toMatchObject({descriptor:50,bits:10,packing:1,aspect:[16,9],fileSize:1664+4*w*h,length:1664+4*w*h});
   for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const sample=(p:number)=>planes[p]![y*linesizes[p]!+2*x]!+256*planes[p]![y*linesizes[p]!+2*x+1]!;
    const g=sample(0),b=sample(1),r=sample(2);
    const word=new DataView(packet.buffer).getUint32(1664+4*(y*w+x),true);
    // Plain arithmetic restatement of the three shifted fields OR'd together, modulo 2^32.
    expect(word).toBe(Number((BigInt(g)*4096n|BigInt(b)*4n|BigInt(r)*4194304n)%4294967296n));
    if(!wild)expect(file.rgb10[y*w+x]).toEqual([r,g,b,0]);
   }
  }
 });
 it('maps the transfer and colorimetric codes and refuses formats it does not store',()=>{
  const f=frame('gray',2,1,[new Uint8Array(2)],[2]),sar={num:0n,den:1n};
  for(const [trc,code] of [[1,6],[2,4],[5,10],[6,9],[8,2],[4,4],[13,4]] as const)expect(naiveDpx(encodeDpx(f,{bitexact:true,sampleAspectRatio:sar,colorTransfer:trc})).transfer).toBe(code);
  for(const [primaries,code] of [[1,6],[2,4],[5,10],[6,9],[4,4],[9,4]] as const)expect(naiveDpx(encodeDpx(f,{bitexact:true,sampleAspectRatio:sar,colorPrimaries:primaries})).colorimetric).toBe(code);
  for(const format of ['rgb48le','gbrp12le','gray16be','yuv420p'])expect(()=>encodeDpx(frame(format,2,2,[new Uint8Array(64)],[16]),{bitexact:true,sampleAspectRatio:sar})).toThrow(DpxEncodeError);
  expect(dpxPacketBytes('rgb48le',2,2)).toBe(Number.POSITIVE_INFINITY);
  expect(dpxEncoderPixelFormats).toEqual(['gray','rgb24','rgba','abgr','gray16le','gray16be','rgb48le','rgb48be','rgba64le','rgba64be','gbrp10le','gbrp10be','gbrp12le','gbrp12be']);
  expect(dpxEncoderStoredPixelFormats).toEqual(['gray','rgb24','rgba','abgr','gbrp10le']);
  const aborted=new AbortController();aborted.abort();
  expect(()=>encodeDpx(frame('rgb24',2,2,[new Uint8Array(12)],[6]),{bitexact:true,sampleAspectRatio:sar,signal:aborted.signal})).toThrow();
 });
});

describe('dpx.c decode_frame',()=>{
 it('decodes 8-bit files of both byte orders, aligned and unaligned, to the pixel format of each descriptor',()=>{
  for(const [descriptor,components,format] of [[50,3,'rgb24'],[51,4,'rgba'],[52,4,'abgr'],[6,1,'gray'],[1,1,'gray'],[4,1,'gray']] as const)for(const big of [true,false])for(const aligned of [true,false])for(const [w,h] of [[5,3],[8,2],[1,1]] as const){
   const samples=noise(w*h*components,w*descriptor+h);
   const decoder=createDpxDecoder(options),picture=decoder.decode(writeDpx({width:w,height:h,descriptor,bits:8,big,payload:dpx8Payload(w,h,components,samples,aligned)}));
   expect(picture).toMatchObject({width:w,height:h,pixelFormat:format,complete:true});
   expect(planeRows(picture.planes[0]!,picture.linesizes[0]!,w*components,h).flatMap(row=>[...row])).toEqual([...samples]);
   expect(decoder.buffersAllocated).toBe(1);
  }
 });
 it('unpacks 10-bit methods A and B of both byte orders to gbrp10le, padding bits ignored',()=>{
  for(const method of ['A','B'] as const)for(const big of [true,false])for(const pad of [0,1,2,3])for(const [w,h] of [[1,1],[6,4],[13,2]] as const){
   const bytes=noise(6*w*h,w+h+pad),rgb=new Uint16Array(3*w*h);for(let i=0;i<rgb.length;i++)rgb[i]=(bytes[2*i]!|(bytes[2*i+1]!<<8))&1023;
   const picture=createDpxDecoder(options).decode(writeDpx({width:w,height:h,descriptor:50,bits:10,big,packing:method==='A'?1:2,payload:dpx10RgbPayload(rgb,big,method,pad)}));
   expect(picture.pixelFormat).toBe('gbrp10le');
   const sample=(plane:number,x:number,y:number)=>picture.planes[plane]![y*picture.linesizes[plane]!+2*x]!|(picture.planes[plane]![y*picture.linesizes[plane]!+2*x+1]!<<8);
   for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const i=3*(y*w+x);
    if(method==='A'||pad===0)expect([sample(2,x,y),sample(0,x,y),sample(1,x,y)]).toEqual([rgb[i],rgb[i+1],rgb[i+2]]);
    // Method B with padding bits: read10in32 rotates them into the later components (the Native differential pins the values).
    else expect(sample(2,x,y)).toBe(rgb[i]);
   }
  }
 });
 it('reduces and validates the aspect ratio like av_reduce and av_image_check_sar',()=>{
  const base={width:6,height:4,descriptor:50,bits:8,payload:dpx8Payload(6,4,3,noise(72,1))};
  const cases:readonly [readonly [number,number],readonly [bigint,bigint]][]=[[[4,3],[4n,3n]],[[8,6],[4n,3n]],[[0,1],[0n,1n]],[[0xffffffff,1],[0n,1n]],[[1,100000],[0n,1n]],[[100000,1],[0n,1n]],[[1000000,999999],[1n,1n]],[[65537,65536],[65536n,65535n]],[[131074,131072],[65536n,65535n]],[[65536,3],[0n,1n]],[[5,65536],[0n,1n]],[[3,5],[3n,5n]],[[3,0],[0n,1n]]];
  for(const [sar,[num,den]] of cases){const picture=createDpxDecoder(options).decode(writeDpx({...base,sar}));expect(picture.sampleAspectRatio,String(sar)).toEqual({num,den});}
 });
 it('fails like Native: statuses, messages and the codec context a failed packet leaves',()=>{
  const spec={width:6,height:4,descriptor:50,bits:8,payload:dpx8Payload(6,4,3,noise(72,1))};
  const good=writeDpx(spec);
  const status=(data:Uint8Array)=>{const decoder=createDpxDecoder(options);try{decoder.decode(data);return 'ok';}catch(error){if(error instanceof ImageCodecDecodeError)return `${error.status} ${error.message}`;if(error instanceof ImageCodecUnsupportedError)return 'unsupported';throw error;}};
  expect(status(good.subarray(0,1634))).toBe('INVALIDDATA Packet too small for DPX header');
  expect(status(writeDpx({...spec,magic:'SDPY'}))).toBe('INVALIDDATA DPX marker not found');
  const moved=good.slice();new DataView(moved.buffer).setUint32(4,moved.length);
  expect(status(moved)).toBe('INVALIDDATA Invalid data start offset');
  new DataView(moved.buffer).setUint32(4,moved.length-1);expect(status(moved)).toBe('INVALIDDATA Overread buffer. Invalid header?');
  expect(status(writeDpx({...spec,width:0}))).toMatch(/^EINVAL Picture size 0x4 is invalid/);
  expect(status(writeDpx({...spec,encoding:1}))).toBe('PATCHWELCOME Encoding 1');
  expect(status(writeDpx({...spec,descriptor:9}))).toBe('PATCHWELCOME Descriptor 9');
  expect(status(writeDpx({...spec,bits:32}))).toMatch(/^INVALIDDATA/);
  expect(status(writeDpx({...spec,bits:64}))).toMatch(/^INVALIDDATA/);
  expect(status(writeDpx({...spec,bits:1}))).toBe('PATCHWELCOME Depth 1');
  expect(status(writeDpx({...spec,bits:7}))).toMatch(/^INVALIDDATA/);
  expect(status(writeDpx({...spec,bits:10,packing:0}))).toBe('EPERM Packing to 32bit required');
  expect(status(good.subarray(0,good.length-1))).toBe('ok');
  expect(status(good.subarray(0,1664+18*3+16))).toBe('INVALIDDATA Overread buffer. Invalid header?');
  expect(status(writeDpx({width:4,height:2,descriptor:100,bits:10,payload:new Uint8Array(64)}))).toBe('PATCHWELCOME Unsupported format 100101');
  for(const [descriptor,bits] of [[50,16],[51,16],[6,16],[50,12],[51,10],[6,10],[6,12],[100,8],[102,8],[103,8]] as const)expect(status(writeDpx({width:4,height:2,descriptor,bits,payload:new Uint8Array(256)})),`${descriptor} ${bits}`).toBe('unsupported');
  // ff_set_dimensions and the aspect ratio stay in the context; the pixel format is only set by a decoded picture.
  const decoder=createDpxDecoder(options);
  expect(()=>decoder.decode(writeDpx({...spec,descriptor:9,sar:[2,1]}))).toThrow(ImageCodecDecodeError);
  expect(decoder.context).toMatchObject({width:6,height:4,pixelFormat:null,sampleAspectRatio:{num:2n,den:1n}});
  decoder.decode(good);expect(decoder.context.pixelFormat).toBe('rgb24');
  expect(()=>createDpxDecoder({maxFrameBytes:10}).decode(good)).toThrow(ImageCodecBudgetError);
  expect(dpxDecoderPixelFormats).toEqual(['gray','rgb24','rgba','abgr','gbrp10le']);
  expect(imageCodecPlaneRows('gbrp10le',5,2)).toEqual([[10,2],[10,2],[10,2]]);expect(imageCodecPlaneRows('abgr',5,2)).toEqual([[20,2]]);
 });
 it('round-trips every stored format through the encoder and the decoder',()=>{
  for(const format of ['gray','rgb24','rgba','abgr','gbrp10le'])for(const [w,h] of [[1,1],[7,5],[32,3]] as const){
   const rows=imageCodecPlaneRows(format,w,h),planes=rows.map(([bytes,count],p)=>{const d=noise(bytes*count,p+w);if(format==='gbrp10le')for(let i=1;i<d.length;i+=2)d[i]!&=3;return d;});
   const picture=createDpxDecoder(options).decode(encodeDpx(frame(format,w,h,planes,rows.map(([bytes])=>bytes)),{bitexact:false,sampleAspectRatio:{num:3n,den:2n}}));
   expect(picture.pixelFormat).toBe(format);
   // ff_set_sar drops 3:2 on a one-row picture (av_image_check_sar scales the height to zero).
   expect(picture.sampleAspectRatio).toEqual(h>1?{num:3n,den:2n}:{num:0n,den:1n});
   picture.planes.forEach((plane,p)=>expect([...plane],`${format} plane ${p}`).toEqual([...planes[p]!]));
  }
 });
});

describe('dpx_pipe and the port wiring',()=>{
 it('probes like dpx_probe',()=>{
  const good=writeDpx({width:2,height:1,descriptor:50,bits:8,payload:new Uint8Array(8)});
  expect(dpxProbeScore(good)).toBe(51);expect(imagePipeProbeScore('dpx',good)).toBe(51);
  expect(dpxProbeScore(writeDpx({width:2,height:1,descriptor:50,bits:8,big:false,payload:new Uint8Array(8)}))).toBe(51);
  expect(dpxProbeScore(good.subarray(0,0x30b))).toBe(0);expect(dpxProbeScore(good.subarray(0,0x30c))).toBe(51);
  expect(dpxProbeScore(writeDpx({width:0,height:1,descriptor:50,bits:8,payload:new Uint8Array(8)}))).toBe(0);
  expect(dpxProbeScore(writeDpx({width:0x80000000,height:1,descriptor:50,bits:8,payload:new Uint8Array(8)}))).toBe(0);
  expect(dpxProbeScore(writeDpx({width:2,height:1,descriptor:50,bits:8,magic:'SDPx',payload:new Uint8Array(8)}))).toBe(0);
 });
 it('registers the decoder, the encoder, its negotiated formats, its flags and its packet bound',()=>{
  expect(image2InputCodecs).toContain('dpx');expect(image2Encoders).toContain('dpx');
  expect(imageCodecEncoderTarget('dpx','bgr24')).toBe('rgb24');expect(imageCodecEncoderTarget('dpx','abgr')).toBe('abgr');
  expect(imageCodecEncoderTarget('dpx','monob')).toBe('gray');expect(imageCodecEncoderTarget('dpx','yuva420p')).toBe('rgba');
  for(const format of ['rgb48be','gray16le','gray10le','gbrp10le'])expect(imageCodecEncoderTarget('dpx',format)).toBeNull();
  const profile='darwin-arm64' as const;
  expect(parseImageCodecEncoderOptions('dpx',[{name:'-flags',value:'+bitexact'}],profile)).toEqual({codec:'dpx',rle:false,bitexact:true});
  expect(parseImageCodecEncoderOptions('dpx',[{name:'-flags',value:'+bitexact'},{name:'-flags',value:'-bitexact'}],profile).bitexact).toBe(false);
  expect(parseImageCodecEncoderOptions('dpx',[{name:'-rle',value:'junk'}],profile)).toEqual({codec:'dpx',rle:false,bitexact:false});
  expect(()=>parseImageCodecEncoderOptions('dpx',[{name:'-flags',value:'+gray'}],profile)).toThrow(/codec flags other than bitexact/);
  expect(()=>parseImageCodecEncoderOptions('targa',[{name:'-flags',value:'+bitexact'}],profile)).toThrow(/-flags/);
  expect(imageCodecPacketBytes({codec:'dpx',rle:false,bitexact:false},'rgb24',5,3)).toBe(1664+16*3);
 });
});

describe('the DPX execution paths',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-dpx-unit-'));
 afterAll(()=>rmSync(root,{recursive:true,force:true}));
 const api=async()=>new FFmpeg({filesystem:await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22}),backend:createMediaBackend({pixelArithmetic:'aarch64'}),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000}});
 it('decodes through dpx_pipe, probes and image2, encodes from rgb24 and gbrp10le, and refuses before any output',async()=>{
  const ffmpeg=await api();
  writeFileSync(join(root,'a.dpx'),writeDpx({width:3,height:2,descriptor:50,bits:8,payload:dpx8Payload(3,2,3,Uint8Array.from({length:18},(_,i)=>i))}));
  let result=await ffmpeg.exec(['-y','-f','dpx_pipe','-i','/a.dpx','-f','rawvideo','/a.raw']);
  expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
  result=await ffmpeg.exec(['-y','-i','/a.dpx','-f','framemd5','/a.md5']);expect(result.exitCode).toBe(0);
  writeFileSync(join(root,'b.dpx'),writeDpx({width:3,height:2,descriptor:50,bits:16,payload:new Uint8Array(36)}));
  result=await ffmpeg.exec(['-y','-i','/b.dpx','-f','framemd5','/b.md5']);
  expect(result.exitCode).toBe(1);expect(result.outputs).toEqual([]);expect(String((result.diagnostics.at(-1) as {message?:string}).message)).toMatch(/DPX pictures decoded as rgb48be/);
  writeFileSync(join(root,'in.raw'),new Uint8Array(6*4*2));
  result=await ffmpeg.exec(['-y','-f','rawvideo','-pix_fmt','gbrp10le','-s','4x2','-i','/in.raw','-bitexact','/c.dpx']);
  expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
  result=await ffmpeg.exec(['-y','-f','rawvideo','-pix_fmt','rgb24','-s','4x2','-i','/in.raw','-frames:v','1','/d.dpx']);
  expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
  result=await ffmpeg.exec(['-y','-f','rawvideo','-pix_fmt','rgb48le','-s','4x2','-i','/in.raw','-frames:v','1','/e.dpx']);
  expect(result.exitCode).toBe(1);expect(result.outputs).toEqual([]);
 });
});
