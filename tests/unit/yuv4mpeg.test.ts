import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {encodeRawVideo} from '@edge-ffmpeg/avcodec';
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext,WriteHandle} from '@edge-ffmpeg/core';
import {yuv4mpegHeader,yuv4mpegInit,yuv4mpegFramePayload,yuv4mpegFrameHeader,yuv4mpegPixelFormatRefusal} from '@edge-ffmpeg/containers';
import type {Yuv4mpegStream} from '@edge-ffmpeg/containers';
import {attachYuv4mpegOutput,describeVideoOutput,prepareYuv4mpegOutput,yuv4mpegNoStreamError} from '../../packages/avformat/src/video-output/yuv4mpeg-output.js';
import {collectingOutput} from '../helpers/output.js';
/** Independent restatement read straight from the pinned yuv4mpegenc.c: the
 * colorspace string of every AV_PIX_FMT_* case in yuv4_write_header and the
 * yuv4_init class (official, strict-only) of every case label. */
const source=readFileSync('upstream/ffmpeg/libavformat/yuv4mpegenc.c','utf8');
const nativeName=(constant:string)=>{const name=constant.toLowerCase();return name==='gray8'?'gray':/(9|10|12|14|16)$/.test(name)?name+'le':name;};
function headerTable():Map<string,string>{
 const body=source.slice(source.indexOf('switch (st->codecpar->format)'),source.indexOf('ret = avio_printf')),table=new Map<string,string>();
 for(const match of body.matchAll(/case AV_PIX_FMT_(\w+):\s*colorspace = "([^"]+)";/g))table.set(nativeName(match[1]!),match[2]!);
 return table;
}
function initClasses():{official:Set<string>;strict:Set<string>}{
 const body=source.slice(source.indexOf('static int yuv4_init'));const official=new Set<string>(),strict=new Set<string>();
 const groups=body.split(/break;/);for(const name of groups[1]!.matchAll(/case AV_PIX_FMT_(\w+):/g))official.add(nativeName(name[1]!));for(const name of groups[2]!.matchAll(/case AV_PIX_FMT_(\w+):/g))strict.add(nativeName(name[1]!));
 return {official,strict};
}
/** Naive av_reduce for the small rationals used here: Euclid's gcd. */
const gcd=(a:bigint,b:bigint):bigint=>b?gcd(b,a%b):a;
function naiveHeader(stream:Yuv4mpegStream,table:Map<string,string>):string{
 const g=gcd(stream.timeBase.den,stream.timeBase.num),aspect=stream.sampleAspectRatio.num===0n&&stream.sampleAspectRatio.den===1n?'0:0':`${stream.sampleAspectRatio.num}:${stream.sampleAspectRatio.den}`;
 const field={2:'t',4:'t',3:'b',5:'b'}[stream.fieldOrder as 2|3|4|5]??'p';
 let colorspace=table.get(stream.pixelFormat)??'',range=['',' XCOLORRANGE=LIMITED',' XCOLORRANGE=FULL'][stream.colorRange]??'';
 if(stream.pixelFormat==='yuv420p')colorspace=stream.chromaLocation===3?' C420paldv XYSCSS=420PALDV':stream.chromaLocation===1?' C420mpeg2 XYSCSS=420MPEG2':' C420jpeg XYSCSS=420JPEG';
 if(stream.pixelFormat.startsWith('yuvj'))range=' XCOLORRANGE=FULL';
 return `YUV4MPEG2 W${stream.width} H${stream.height} F${stream.timeBase.den/g}:${stream.timeBase.num/g} I${field} A${aspect}${colorspace}${range}\n`;
}
describe('yuv4mpegpipe muxer port',()=>{
 it('writes yuv4_write_header for every pixel format, field order, range, chroma location, rate and aspect',()=>{
  const table=headerTable();expect(table.size).toBe(27);let checked=0;
  for(const pixelFormat of [...table.keys(),'yuv420p'])for(const fieldOrder of [0,1,2,3,4,5] as const)for(const colorRange of [0,1,2])for(const chromaLocation of [0,1,2,3,6])
   for(const [timeBase,sampleAspectRatio] of [[{num:1n,den:25n},{num:0n,den:1n}],[{num:1001n,den:30000n},{num:4n,den:3n}],[{num:2n,den:50n},{num:0n,den:0n}],[{num:3n,den:1n},{num:16n,den:15n}]] as const){
    const stream:Yuv4mpegStream={width:7,height:5,pixelFormat,timeBase,sampleAspectRatio,fieldOrder,colorRange,chromaLocation};
    expect(yuv4mpegHeader(stream),JSON.stringify(stream,(_,v)=>typeof v==='bigint'?String(v):v)).toBe(naiveHeader(stream,table));checked++;
   }
  expect(checked).toBe(28*6*3*5*4);
  // av_reduce bounds the rate to INT_MAX, unlike the naive gcd.
  expect(yuv4mpegHeader({width:1,height:1,pixelFormat:'gray',timeBase:{num:1n,den:4294967296n},sampleAspectRatio:{num:0n,den:1n},fieldOrder:1,colorRange:2,chromaLocation:0})).toBe('YUV4MPEG2 W1 H1 F2147483647:1 Ip A0:0 Cmono XCOLORRANGE=FULL\n');
  expect(()=>yuv4mpegHeader({width:0,height:1,pixelFormat:'gray',timeBase:{num:1n,den:25n},sampleAspectRatio:{num:0n,den:1n},fieldOrder:1,colorRange:0,chromaLocation:0})).toThrow(RangeError);
  expect(()=>yuv4mpegHeader({width:1,height:1,pixelFormat:'gray',timeBase:{num:0n,den:25n},sampleAspectRatio:{num:0n,den:1n},fieldOrder:1,colorRange:0,chromaLocation:0})).toThrow(RangeError);
 });
 it('classifies codecs and pixel formats like yuv4_init, including the -strict gate',()=>{
  const {official,strict}=initClasses();expect([official.size,strict.size]).toEqual([7,20]);
  for(const codec of ['wrapped_avframe','rawvideo'])for(const level of [2,1,0,-1,-2]){
   for(const format of official)expect(yuv4mpegInit(codec,format,level),format).toEqual({ok:true});
   for(const format of strict)expect(yuv4mpegInit(codec,format,level),format).toEqual(level>=0?{ok:false,exitCode:234,message:`'${format}' is not an official yuv4mpegpipe pixel format. Use '-strict -1' to encode to this pixel format.`}:{ok:true,warning:'Warning: generating non standard YUV stream. Mjpegtools will not work.'});
   expect(yuv4mpegInit(codec,'yuv411p',level)).toEqual({ok:true,warning:'Warning: generating rarely used 4:1:1 YUV stream, some mjpegtools might not work.'});
   for(const format of ['rgb24','yuva420p','nv12','gray16be','monow','pal8','gbrp','yuv420p10be'])expect(yuv4mpegInit(codec,format,level),format).toEqual({ok:false,exitCode:183,message:yuv4mpegPixelFormatRefusal});
  }
  for(const codec of ['bmp','png','copy',''])expect(yuv4mpegInit(codec,'yuv420p',-2)).toEqual({ok:false,exitCode:183,message:'ERROR: Codec not supported.'});
 });
 it('serializes wrapped frames like yuv4_write_packet: tight rows from padded linesizes, equal to the rawvideo packet',()=>{
  let checked=0;
  for(const pixelFormat of ['gray','yuv420p','yuv422p','yuv444p'])for(const [width,height] of [[1,1],[5,3],[7,5],[6,4],[2,9]] as const){
   const layout=pixelLayout(pixelFormat,width,height),padding=3,planes=layout.planes.map((plane,p)=>Uint8Array.from({length:(plane.rowBytes+padding)*plane.height},(_,i)=>(i*29+p*71+width)&255));
   const frame:VideoFrameData={width,height,pixelFormat,planes,linesizes:layout.planes.map(plane=>plane.rowBytes+padding),pts:null,metadata:{}};
   // Naive: every plane, every row, drop the padding.
   const expected=Uint8Array.from(layout.planes.flatMap((plane,p)=>Array.from({length:plane.height},(_,row)=>[...planes[p]!.subarray(row*(plane.rowBytes+padding),row*(plane.rowBytes+padding)+plane.rowBytes)]).flat()));
   const payload=yuv4mpegFramePayload(frame,width,height);expect(payload).toEqual(expected);
   const tight:VideoFrameData={...frame,planes:layout.planes.map((plane,p)=>Uint8Array.from(Array.from({length:plane.height},(_,row)=>[...planes[p]!.subarray(row*(plane.rowBytes+padding),row*(plane.rowBytes+padding)+plane.rowBytes)]).flat())),linesizes:layout.planes.map(plane=>plane.rowBytes)};
   expect(encodeRawVideo(tight,{num:25n,den:1n},{maxFrameBytes:1<<20}).data).toEqual(payload);checked++;
  }
  expect(checked).toBe(20);
  const frame:VideoFrameData={width:2,height:2,pixelFormat:'gray',planes:[new Uint8Array(4)],linesizes:[2],pts:null,metadata:{}};
  expect(()=>yuv4mpegFramePayload(frame,3,2)).toThrow(/EINVAL/);expect(()=>yuv4mpegFramePayload({...frame,pixelFormat:'rgb24'},2,2)).toThrow(RangeError);expect(()=>yuv4mpegFramePayload({...frame,planes:[new Uint8Array(3)]},2,2)).toThrow(/Malformed/);
  expect(new TextDecoder().decode(yuv4mpegFrameHeader)).toBe('FRAME\n');
 });
});
const command=(output:readonly string[],url='/out.y4m')=>({global:[],inputs:[{url:'/in',options:[{name:'-f',value:'rawvideo'}]}],outputs:[{url,options:Array.from({length:output.length/2},(_,i)=>({name:output[2*i]!,value:output[2*i+1]!}))}]});
describe('yuv4mpegpipe output selection and framing',()=>{
 it('rewrites the selected output to rawvideo and resolves codec, strict, flags and chroma location',()=>{
  expect(prepareYuv4mpegOutput(command(['-f','rawvideo']),'darwin-arm64')).toBeNull();
  expect(prepareYuv4mpegOutput(command([],'/out.raw'),'darwin-arm64')).toBeNull();
  const plain=prepareYuv4mpegOutput(command([],'/OUT.Y4M'),'darwin-arm64')!;
  expect(plain.request).toEqual({url:'/OUT.Y4M',codec:'wrapped_avframe',strict:0,interlacedFlags:false,chromaLocation:0});expect(plain.command.outputs[0]!.options).toEqual([{name:'-f',value:'rawvideo'},{name:'-c:v',value:'rawvideo'}]);
  const full=prepareYuv4mpegOutput(command(['-vf','null','-c:v','rawvideo','-strict','unofficial','-strict:v','2','-strict:a','foo','-chroma_sample_location:v','topleft','-flags','+ildct','-flags','-ildct+ilme','-f','yuv4mpegpipe']),'darwin-arm64')!;
  expect(full.request).toEqual({url:'/out.y4m',codec:'rawvideo',strict:-1,interlacedFlags:true,chromaLocation:3});
  expect(full.command.outputs[0]!.options).toEqual([{name:'-vf',value:'null'},{name:'-f',value:'rawvideo'},{name:'-c:v',value:'rawvideo'}]);
  expect(prepareYuv4mpegOutput(command(['-flags','ildct','-flags','-ildct','-f','yuv4mpegpipe']),'darwin-arm64')!.request.interlacedFlags).toBe(false);
  expect(prepareYuv4mpegOutput(command(['-chroma_sample_location','1.5','-f','yuv4mpegpipe']),'darwin-arm64')!.request.chromaLocation).toBe(2);
  const refusal=(options:readonly string[])=>{try{prepareYuv4mpegOutput(command([...options,'-f','yuv4mpegpipe']),'darwin-arm64');}catch(error){return error instanceof ExecutionError?[error.code,error.exitCode]:error;}return null;};
  expect(refusal(['-c:v','copy'])).toEqual(['unsupported-command',1]);expect(refusal(['-c:v','bmp'])).toEqual(['invalid-data',183]);expect(refusal(['-c:v','h264'])).toEqual(['unsupported-command',1]);
  expect(refusal(['-strict','foo'])).toEqual(['invalid-arguments',234]);expect(refusal(['-strict','-2147483649'])).toEqual(['invalid-arguments',222]);expect(refusal(['-chroma_sample_location','none-1'])).toEqual(['invalid-arguments',222]);
  expect(refusal(['-flags','+psnr'])).toEqual(['unsupported-command',1]);expect(refusal(['-flags','+nope'])).toEqual(['invalid-arguments',234]);expect(refusal(['-strict:x','1'])).toEqual(['unsupported-command',1]);
  expect(()=>prepareYuv4mpegOutput({...command(['-f','yuv4mpegpipe']),global:[{name:'-filter_complex',value:'null'}]},'darwin-arm64')).toThrow(/filter_complex/);
 });
 it('opens nothing until described, refuses before opening, and frames packets across arbitrary write splits',async()=>{
  let opens=0;const sink=collectingOutput(),diagnostics:string[]=[];
  const base:BackendContext={filesystem:{async openRead(){throw new Error('unused');},async openWrite():Promise<WriteHandle>{opens++;return sink.output;}},signal:new AbortController().signal,budget:{maxResidentBytes:1<<20,maxBufferBytes:1<<16,maxPendingPackets:4,maxCpuTimeMs:1000},reportDiagnostic:entry=>diagnostics.push(entry.message)};
  const prepared=prepareYuv4mpegOutput(command(['-f','yuv4mpegpipe','-strict','-1']),'darwin-arm64')!,context=attachYuv4mpegOutput(base,prepared.request);
  const spread={...context,filesystem:{...context.filesystem}};
  const handle=await spread.filesystem.openWrite('/out.y4m');expect(opens).toBe(0);
  await expect(handle.write(new Uint8Array(1))).rejects.toThrow(/not implemented for this input/);expect(opens).toBe(0);
  expect(()=>describeVideoOutput(spread,'/out.y4m',{width:3,height:3,pixelFormat:'rgb24',timeBase:{num:1n,den:25n},sampleAspectRatio:{num:0n,den:1n}})).toThrow(ExecutionError);expect(opens).toBe(0);
  describeVideoOutput(spread,'/other',{width:3,height:3,pixelFormat:'rgb24',timeBase:{num:1n,den:25n},sampleAspectRatio:{num:0n,den:1n}});
  describeVideoOutput(spread,'/out.y4m',{width:3,height:3,pixelFormat:'yuv420p',timeBase:{num:1n,den:25n},sampleAspectRatio:{num:0n,den:1n},colorRange:1});
  describeVideoOutput(spread,'/out.y4m',{width:3,height:3,pixelFormat:'gray',timeBase:{num:2n,den:25n},sampleAspectRatio:{num:4n,den:3n},configured:false});
  const frameBytes=9,payload=Uint8Array.from({length:frameBytes*3},(_,i)=>i);
  for(const [at,end] of [[0,4],[4,13],[13,14],[14,27]] as const)await handle.write(payload.subarray(at,end));
  expect(opens).toBe(1);await handle.commit();expect(sink.committed).toBe(true);
  const frames=[0,1,2].map(i=>['FRAME\n',...payload.subarray(i*9,i*9+9)]);
  expect(Buffer.from(sink.bytes())).toEqual(Buffer.concat([Buffer.from('YUV4MPEG2 W3 H3 F25:2 Ip A4:3 Cmono\n'),...frames.map(([marker,...bytes])=>Buffer.concat([Buffer.from(marker as string),Buffer.from(bytes as number[])]))]));
  expect(diagnostics).toEqual([]);
  // A configured graph forces JPEG on gray; YUV keeps the forwarded range; partial frames never commit; an unopened abort is inert.
  for(const [pixelFormat,colorRange,configured,expected] of [['gray',undefined,true,' Cmono XCOLORRANGE=FULL'],['yuv444p',1,true,' C444 XYSCSS=444 XCOLORRANGE=LIMITED'],['yuv422p',undefined,true,' C422 XYSCSS=422']] as const){
   const local=collectingOutput(),ctx=attachYuv4mpegOutput({...base,filesystem:{...base.filesystem,async openWrite(){return local.output;}}},prepared.request),out=await ctx.filesystem.openWrite('/out.y4m');
   describeVideoOutput(ctx,'/out.y4m',{width:2,height:2,pixelFormat,timeBase:{num:1n,den:25n},sampleAspectRatio:{num:0n,den:1n},...(colorRange?{colorRange}:{}),configured});await out.commit();
   expect(new TextDecoder().decode(local.bytes())).toBe(`YUV4MPEG2 W2 H2 F25:1 Ip A0:0${expected}\n`);
  }
  const partial=attachYuv4mpegOutput({...base,filesystem:{...base.filesystem,async openWrite(){return collectingOutput().output;}}},prepared.request),partialHandle=await partial.filesystem.openWrite('/out.y4m');describeVideoOutput(partial,'/out.y4m',{width:2,height:2,pixelFormat:'gray',timeBase:{num:1n,den:25n},sampleAspectRatio:{num:0n,den:1n}});
  await partialHandle.write(new Uint8Array(3));await expect(partialHandle.commit()).rejects.toThrow(/Partial/);
  const unopened=await attachYuv4mpegOutput(base,prepared.request).filesystem.openWrite('/out.y4m');const before=opens;await unopened.abort(new Error('stop'));expect(opens).toBe(before);
 });
 it('follows enc_open field order: ildct/ilme or an interlaced frame without TOP_FIELD_FIRST is AV_FIELD_BT',async()=>{
  // Naive restatement of ffmpeg_enc.c: (flags & (ILDCT|ILME)) || (frame & INTERLACED) ? (TFF ? 't' : 'b') : 'p'; no frame here is TFF.
  const restated=(flags:boolean,interlaced:boolean|undefined)=>flags||interlaced===true?'b':'p';
  for(const flags of [false,true])for(const interlaced of [undefined,false,true]){
   const request=prepareYuv4mpegOutput(command(['-f','yuv4mpegpipe',...(flags?['-flags','+ilme']:[])]),'darwin-arm64')!.request,local=collectingOutput();
   const base:BackendContext={filesystem:{async openRead(){throw new Error('unused');},async openWrite(){return local.output;}},signal:new AbortController().signal,budget:{maxResidentBytes:1<<20,maxBufferBytes:1<<16,maxPendingPackets:4,maxCpuTimeMs:1000}};
   const ctx=attachYuv4mpegOutput(base,request),out=await ctx.filesystem.openWrite('/out.y4m');
   describeVideoOutput(ctx,'/out.y4m',{width:2,height:2,pixelFormat:'yuv444p',timeBase:{num:1n,den:25n},sampleAspectRatio:{num:0n,den:1n},...(interlaced===undefined?{}:{interlaced})});await out.commit();
   expect(new TextDecoder().decode(local.bytes()),`${flags}/${interlaced}`).toBe(`YUV4MPEG2 W2 H2 F25:1 I${restated(flags,interlaced)} A0:0 C444 XYSCSS=444\n`);
  }
  const error=yuv4mpegNoStreamError();expect([error.code,error.exitCode,error.message]).toEqual(['invalid-arguments',234,'Output file does not contain any stream']);
 });
});
