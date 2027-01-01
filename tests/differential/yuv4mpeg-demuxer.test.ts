import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {WriteHandle} from '@edge-ffmpeg/core';
import {FFprobe,createMediaBackend} from '@edge-ffmpeg/avformat';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
const ffmpeg=resolve('.build/reference/ffmpeg'),ffprobe=resolve('.build/reference/ffprobe');
/** Ramps, extremes and LCG noise so every plane and row offset is distinguishable. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%3===2?seed>>>24:i%7===0?0:i%7===3?255:(i*37+salt*13)&255;});};
const ascii=(text:string)=>new TextEncoder().encode(text);
const concat=(...parts:Uint8Array[])=>{const out=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;};
/** A YUV4MPEG2 file from a header line and frames of `bytes` (each preceded by its FRAME line). */
const y4mFile=(header:string,frames:number,bytes:number,salt:number,frameLine=()=> 'FRAME\n')=>concat(ascii(header+'\n'),...Array.from({length:frames},(_,k)=>concat(ascii(frameLine()),pattern(bytes,salt+k))));
interface Run {exitCode:number;bytes:Uint8Array|null;opened:number;diagnostics:readonly {code:string;message:string}[]}
async function runEdge(input:Uint8Array,argv:readonly string[]):Promise<Run>{
 let opened=0,sink:ReturnType<typeof collectingOutput>|undefined;
 const result=await new FFmpeg({filesystem:{async openRead(path){if(path!=='/in'&&path!=='/in.y4m')throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite():Promise<WriteHandle>{opened++;sink=collectingOutput();return sink.output;}},backend:createMediaBackend({pixelArithmetic:'scalar'}),budget:{maxResidentBytes:1<<23,maxBufferBytes:1<<17,maxPendingPackets:8,maxCpuTimeMs:20000}}).exec(argv);
 return {exitCode:result.exitCode,bytes:sink?.committed?sink.bytes():null,opened,diagnostics:result.diagnostics as Run['diagnostics']};
}
const native=(args:readonly string[],input?:Uint8Array)=>spawnSync(ffmpeg,['-hide_banner','-v','error','-cpuflags','0',...args],{timeout:20000,maxBuffer:1<<26,...(input?{input}:{})});
type Outcome='accepted'|'refused'|'scoped';
/**
 * Same exit status and bytes as Native; a Native failure must fail alike (its last message in Native's stderr, nothing
 * opened); a scoped refusal is an unsupported-command before any output while Native succeeds.
 */
function compare(label:string,reference:ReturnType<typeof native>,edge:Run,scoped?:RegExp):Outcome{
 expect(reference.error,label).toBeUndefined();
 if(edge.exitCode!==0&&reference.status===0&&scoped){
  expect(edge.opened,label).toBe(0);expect(edge.diagnostics.at(-1)?.code,label).toBe('unsupported-command');expect(edge.diagnostics.at(-1)?.message,label).toMatch(scoped);return 'scoped';
 }
 expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)+String(reference.stderr)).toBe(reference.status);
 if(reference.status===0){expect(edge.bytes,label).not.toBeNull();expect(Buffer.from(edge.bytes!).equals(reference.stdout),label).toBe(true);return 'accepted';}
 expect(edge.opened,label).toBe(0);expect(String(reference.stderr),label).toContain(edge.diagnostics.at(-1)!.message);return 'refused';
}
/** Native-written YUV4MPEG2 inputs: chroma siting, interlacing, aspect, range, rates and odd sizes. */
function nativeCorpus(root:string):{readonly name:string;readonly bytes:Uint8Array}[]{
 const rows:[string,string,number,number,number,readonly string[]][]=[
  ['420jpeg','yuv420p',6,4,10,[]],['420mpeg2','yuv420p',6,4,10,['-chroma_sample_location','left']],['420paldv','yuv420p',7,5,6,['-chroma_sample_location','topleft']],
  ['422','yuv422p',7,5,6,[]],['444','yuv444p',5,3,6,[]],['mono','gray',7,5,6,[]],['mono-1x1','gray',1,1,4,[]],['420-1x1','yuv420p',1,1,4,[]],
  ['tff','yuv420p',6,4,8,['-vf','setfield=tff']],['bff','yuv420p',6,4,8,['-flags','+ildct']],['bff-422','yuv422p',6,4,6,['-vf','setfield=bff']],
  ['sar','yuv420p',6,4,8,['-aspect','2:1']],['sar-10-11','yuv444p',6,4,6,['-vf','setsar=10/11']],['limited','yuv420p',6,4,8,['-color_range','tv']],['full','yuv420p',6,4,8,['-color_range','pc']],
  ['limited-mono','gray',6,4,6,['-color_range','tv']],['ntsc','yuv420p',6,4,12,['-r','30000/1001']],['slow','yuv422p',6,4,5,['-r','1/3']],['fast','yuv420p',6,4,12,['-r','120']],
  ['tff-mpeg2-sar','yuv420p',6,4,8,['-vf','setfield=tff,setsar=4/3','-chroma_sample_location','left']],
 ];
 return rows.map(([name,format,width,height,frames,options],index)=>{
  const raw=join(root,'corpus.raw');writeFileSync(raw,pattern(pixelLayout(format,width,height).bytes*frames,index*3+1));
  const made=native(['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',raw,...options,'-f','yuv4mpegpipe','-']);
  expect(made.status,name+String(made.stderr)).toBe(0);return {name,bytes:Uint8Array.from(made.stdout)};
 });
}
const decodeVariants:readonly (readonly string[])[]=[
 ['-f','framemd5'],['-f','framecrc'],['-f','rawvideo'],['-f','yuv4mpegpipe'],['-c:v','rawvideo','-f','yuv4mpegpipe'],['-bitexact','-f','framemd5'],
 ['-pix_fmt','yuv420p','-f','framemd5'],['-pix_fmt','yuv422p','-f','yuv4mpegpipe'],['-pix_fmt','yuv444p','-f','framecrc'],['-pix_fmt','gray','-f','yuv4mpegpipe'],['-pix_fmt','rgb24','-f','framemd5'],
 ['-vf','vflip','-f','framemd5'],['-vf','scale=4:2','-f','yuv4mpegpipe'],['-vf','hflip,format=yuv444p','-f','framecrc'],['-s','3x2','-f','rawvideo'],
 ['-r','10','-f','framemd5'],['-r','50','-f','yuv4mpegpipe'],['-frames:v','2','-f','framemd5'],['-frames:v','0','-f','yuv4mpegpipe'],['-t','0.05','-f','framecrc'],['-ss','0.04','-f','framemd5'],
 ['-aspect','16:9','-f','framemd5'],['-aspect','4:3','-f','yuv4mpegpipe'],['-flags','+ildct','-f','yuv4mpegpipe'],['-chroma_sample_location','topleft','-f','yuv4mpegpipe'],['-fps_mode','passthrough','-f','framemd5'],
 ['-c','copy','-f','framemd5'],['-c:v','copy','-f','framecrc'],['-c','copy','-f','rawvideo'],['-c','copy','-f','yuv4mpegpipe'],['-c','copy','-frames:v','3','-f','framemd5'],['-c','copy','-bitexact','-f','framecrc'],
];
const inputVariants:readonly (readonly string[])[]=[[],['-ss','0.08'],['-ss','0.13'],['-ss','10'],['-t','0.1']];
const scopedDecode=/sample aspect ratio|full range|chroma location|Seeking YUV4MPEG input with FRAME parameters|input option for stream copy/;
it('matches native decoding and stream copy of native YUV4MPEG2 files read by the y4m probe, across chroma, interlace, aspect, range and rates',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-y4m-demux-'));const counts={accepted:0,refused:0,scoped:0};
 try{
  const corpus=nativeCorpus(root),file=join(root,'input.y4m');
  for(const {name,bytes} of corpus){
   writeFileSync(file,bytes);
   for(const before of inputVariants)for(const variant of decodeVariants){
    const label=`${name}/${before.join(' ')}/${variant.join(' ')}`;
    counts[compare(label,native([...before,'-i',file,...variant,'-']),await runEdge(bytes,[...before,'-i','/in.y4m',...variant,'/out']),scopedDecode)]++;
   }
  }
  expect(counts).toEqual({accepted:2985,refused:0,scoped:215});
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native pipe input (-f yuv4mpegpipe -i pipe:0) including forward seeks',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-y4m-pipe-'));const counts={accepted:0,refused:0,scoped:0};
 try{
  for(const {name,bytes} of nativeCorpus(root).filter((_,index)=>index%3===0))
   for(const before of [[],['-ss','0.08'],['-ss','0.2'],['-ss','10']])for(const variant of [['-f','framemd5'],['-f','yuv4mpegpipe'],['-c','copy','-f','framecrc'],['-c','copy','-f','yuv4mpegpipe'],['-r','10','-f','framecrc'],['-pix_fmt','yuv444p','-f','rawvideo']]){
    const label=`pipe ${name}/${before.join(' ')}/${variant.join(' ')}`;
    counts[compare(label,native([...before,'-f','yuv4mpegpipe','-i','pipe:0',...variant,'-'],bytes),await runEdge(bytes,[...before,'-f','yuv4mpegpipe','-i','/in',...variant,'/out']),scopedDecode)]++;
   }
  expect(counts).toEqual({accepted:168,refused:0,scoped:0});
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native input seeks: yuv4_read_seek one frame back, ts_offset on copied packets, decode trimming',async()=>{
 referencePixelArithmetic();const counts={accepted:0,refused:0,scoped:0};
 for(const rate of ['25:1','30000:1001','1:3','7:2']){
  const bytes=y4mFile(`YUV4MPEG2 W6 H4 F${rate} Ip A0:0 C420jpeg`,9,36,rate.length);
  const root=mkdtempSync(join(tmpdir(),'edge-y4m-seek-')),file=join(root,'input.y4m');writeFileSync(file,bytes);
  try{
   for(const seek of ['0','0.01','0.02','0.03','0.04','0.05','0.06','0.1','0.19','0.2','0.33','0.36','1','2.9','3','4.5','7','27','100'])for(const variant of [['-c','copy','-f','framecrc'],['-c','copy','-f','framemd5'],['-c','copy','-f','rawvideo'],['-f','framecrc'],['-f','yuv4mpegpipe']]){
    const label=`${rate}/-ss ${seek}/${variant.join(' ')}`;
    counts[compare(label,native(['-ss',seek,'-i',file,...variant,'-']),await runEdge(bytes,['-ss',seek,'-i','/in.y4m',...variant,'/out']))]++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(counts).toEqual({accepted:380,refused:0,scoped:0});
},600000);
it('matches native stream clocks for header frame rates beyond av_parse_video_rate and the rawvideo rate probe',async()=>{
 referencePixelArithmetic();const counts={accepted:0,refused:0,scoped:0};
 const rates=['2:1','1:3','4:1','5:1','24:1','29:1','47:2','99:1','100:1','101:1','120:1','2000:1','1000000:1','100000:1001','30001:1000','30001:30000','65537:65536','1000001:1000000','123457:100','1001001:1000','2147483647:1','1:2147483647','2147483647:2147483646','0:0','25:0','-7:1'];
 for(const [index,[rate,frames]] of rates.flatMap(rate=>[[rate,45],[rate,3]] as const).entries()){
  const bytes=y4mFile(`YUV4MPEG2 W6 H4 F${rate} C420jpeg`,frames,36,index),root=mkdtempSync(join(tmpdir(),'edge-y4m-rate-')),file=join(root,'input.y4m');writeFileSync(file,bytes);
  try{
   for(const variant of [['-f','framecrc'],['-f','framemd5'],['-f','yuv4mpegpipe'],['-r','10','-f','framecrc'],['-fpsmax','30','-f','yuv4mpegpipe'],['-c','copy','-f','framecrc'],['-c','copy','-f','yuv4mpegpipe'],['-frames:v','3','-f','framecrc']]){
    const label=`F${rate}x${frames}/${variant.join(' ')}`;
    counts[compare(label,native(['-i',file,...variant,'-']),await runEdge(bytes,['-i','/in.y4m',...variant,'/out']))]++;
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 }
 expect(counts).toEqual({accepted:416,refused:0,scoped:0});
},600000);
/** Hand-written headers: every tag form yuv4_read_header parses, and its failures. */
const headerCases:readonly (readonly [string,number])[]=[
 ['YUV4MPEG2 W6 H4',36],['YUV4MPEG2 W6 H4 F25:1 Ip A0:0 C420jpeg XYSCSS=420JPEG',36],['YUV4MPEG2 H4 W6 C420',36],['YUV4MPEG2 W6 H4 C420mpeg2 I?',36],['YUV4MPEG2 W6 H4 C420paldv It A1:1',36],
 ['YUV4MPEG2 W6 H4 Cmono Ib',24],['YUV4MPEG2 W6 H4 C422 Ip A10:11',48],['YUV4MPEG2 W6 H4 C444 A2:4',72],['YUV4MPEG2 W6 H4 XYSCSS=422',48],['YUV4MPEG2 W6 H4 XYSCSS=444 C422',48],
 ['YUV4MPEG2 W6 H4 XYSCSS=420MPEG2',36],['YUV4MPEG2 W6 H4 XYSCSS=BOGUS',36],['YUV4MPEG2 W6 H4 XCOLORRANGE=FULL',36],['YUV4MPEG2 W6 H4 XCOLORRANGE=LIMITED C422',48],['YUV4MPEG2 W6 H4 XCOLORRANGE=foo',36],
 ['YUV4MPEG2 W6 H4 Xvendor=1 Z9 Q',36],['YUV4MPEG2 W6 H4 F0:0',36],['YUV4MPEG2 W6 H4 F30',36],['YUV4MPEG2 W6 H4 F-5:2',36],['YUV4MPEG2 W6 H4 F50:2',36],['YUV4MPEG2 W6 H4 F2147483647:1',36],
 ['YUV4MPEG2 W6 H4 A0:5',36],['YUV4MPEG2 W6 H4 A-4:3',36],['YUV4MPEG2 W6 H4 A3:0',36],['YUV4MPEG2 W6 H4 A300:1',36],['YUV4MPEG2 W6 H4 A4',36],['YUV4MPEG2 W6 H4 Cmonox',24],
 ['YUV4MPEG2 W06 H+4 C420jpegXYZ',36],['YUV4MPEG2  W6   H4  ',36],['YUV4MPEG2XW6 H4',36],
 // Failures: magic, size, missing dimensions, unknown colour space, mixed and invalid interlacing, picture size.
 ['YUV4MPEG3 W6 H4',36],['YUV4MPEG W6 H4',36],['YUV4MPEG2 H4',36],['YUV4MPEG2 W6',36],['YUV4MPEG2 W6 H4 Cfoo',36],['YUV4MPEG2 W6 H4 C',36],['YUV4MPEG2 W6 H4 Im',36],['YUV4MPEG2 W6 H4 Ix',36],['YUV4MPEG2 W6 H4 I',36],
 ['YUV4MPEG2 W0 H4',36],['YUV4MPEG2 W-6 H4',36],['YUV4MPEG2 W6 H99999999',36],['YUV4MPEG2 W6H4',36],['YUV4MPEG2 W'+'9'.repeat(130),0],
];
const scopedHeader=/pixel format is not implemented|sample aspect ratio|full range/;
it('matches native header parsing, defaults and header failures with ffmpeg',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-y4m-header-')),file=join(root,'input.y4m');const counts={accepted:0,refused:0,scoped:0};
 try{
  for(const [index,[header,bytes]] of headerCases.entries()){
   const input=bytes?y4mFile(header,3,bytes,index):ascii(header.length>128?header:header+'\n');writeFileSync(file,input);
   for(const variant of [['-f','framemd5'],['-f','yuv4mpegpipe'],['-c','copy','-f','yuv4mpegpipe'],['-c','copy','-f','framecrc'],['-pix_fmt','yuv444p','-f','framecrc']])
    // Without the magic, Native attributes a .y4m name by its extension score (1), which the route does not claim.
    for(const declared of header.startsWith('YUV4MPEG2')?[false,true]:[true]){
     const label=`${header}/${declared}/${variant.join(' ')}`;
     counts[compare(label,native([...(declared?['-f','yuv4mpegpipe']:[]),'-i',file,...variant,'-']),await runEdge(input,[...(declared?['-f','yuv4mpegpipe','-i','/in']:['-i','/in.y4m']),...variant,'/out']),scopedHeader)]++;
    }
  }
  expect(counts).toEqual({accepted:300,refused:130,scoped:0});
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native packet reading: FRAME parameters, truncated frames, invalid FRAME lines, empty and header-only inputs',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-y4m-packets-')),file=join(root,'input.y4m');const counts={accepted:0,refused:0,scoped:0};
 const header='YUV4MPEG2 W6 H4 F25:1 Ip A0:0 C420jpeg\n',frame=(salt:number)=>concat(ascii('FRAME\n'),pattern(36,salt));
 const inputs:readonly (readonly [string,Uint8Array])[]=[
  ['header only',ascii(header)],['short FRAME parameters',y4mFile(header.trim(),5,36,3,()=> 'FRAME Ixyz\n')],['long FRAME parameters',y4mFile(header.trim(),12,36,4,()=> 'FRAME Ip A1:1 Xsome=vendor data\n')],
  ['truncated payload',concat(ascii(header),frame(1),frame(2),frame(3).subarray(0,20))],['truncated FRAME line',concat(ascii(header),frame(1),frame(2),ascii('FRA'))],
  ['bad second magic',concat(ascii(header),frame(1),ascii('FRAMX\n'),pattern(36,2),frame(3))],['bad first magic',concat(ascii(header),ascii('XRAME\n'),pattern(36,2),frame(3))],
  ['FRAME line without newline',concat(ascii(header),frame(1),ascii('FRAME'+' '.repeat(90)),pattern(36,2))],['FRAME line of 80 bytes at the end',concat(ascii(header),frame(1),ascii('FRAME'+' '.repeat(75)))],
  ['trailing garbage',concat(ascii(header),frame(1),frame(2),pattern(50,9))],['lower-case frame',concat(ascii(header),frame(1),ascii('frame\n'),pattern(36,3))],
 ];
 try{
  for(const [name,input] of inputs){
   writeFileSync(file,input);
   for(const before of [[],['-ss','0.04']])for(const variant of [['-f','framemd5'],['-f','yuv4mpegpipe'],['-c','copy','-f','framecrc'],['-r','50','-f','framecrc']]){
    const label=`${name}/${before.join(' ')}/${variant.join(' ')}`;
    counts[compare(label,native([...before,'-i',file,...variant,'-']),await runEdge(input,[...before,'-i','/in.y4m',...variant,'/out']),/FRAME parameters/)]++;
   }
  }
  expect(counts).toEqual({accepted:76,refused:0,scoped:12});
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('refuses YUV4MPEG2 pixel formats without a frame pipeline here, and unported options, before any output',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-y4m-refuse-')),file=join(root,'input.y4m');let refusals=0;
 const rows:readonly (readonly [string,number,readonly string[]])[]=[
  ['YUV4MPEG2 W6 H4 C420p10',72,['-f','framemd5']],['YUV4MPEG2 W6 H4 C444alpha',96,['-f','framemd5']],['YUV4MPEG2 W8 H4 C411',64,['-c','copy','-f','framecrc']],['YUV4MPEG2 W6 H4 Cmono16',48,['-f','rawvideo']],
  ['YUV4MPEG2 W6 H4 XYSCSS=444P12',144,['-f','framemd5']],['YUV4MPEG2 W6 H4',36,['-f','matroska','-c:v','rawvideo','-bitexact']],['YUV4MPEG2 W6 H4',36,['-f','avi','-c:v','rawvideo']],
  ['YUV4MPEG2 W6 H4',36,['-c:v','bmp','-f','image2pipe']],['YUV4MPEG2 W6 H4',36,['-c','copy','-t','0.04','-f','framecrc']],
 ];
 try{
  for(const [header,bytes,variant] of rows){
   const input=y4mFile(header,3,bytes,5);writeFileSync(file,input);
   const reference=native(['-i',file,...variant,'-']),edge=await runEdge(input,['-i','/in.y4m',...variant,'/out']);
   expect(reference.status,header+String(reference.stderr)).toBe(0);
   expect(edge.exitCode,header).toBe(1);expect(edge.opened,header).toBe(0);expect(edge.diagnostics.at(-1)?.code,header).toBe('unsupported-command');refusals++;
  }
  expect(refusals).toBe(9);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('round-trips with the yuv4mpegpipe muxer: port-written files demux like native, and copy/decode reproduce them',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-y4m-roundtrip-')),file=join(root,'input.y4m');let checks=0;
 try{
  for(const [index,[format,width,height,extra]] of ([['yuv420p',6,4,[]],['yuv422p',7,5,['-flags','+ildct']],['yuv444p',5,3,['-aspect','5:3']],['gray',7,5,[]],['yuv420p',6,4,['-chroma_sample_location','left']]] as const).entries()){
   const raw=pattern(pixelLayout(format,width,height).bytes*5,index+40),muxed=await runEdge(raw,['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i','/in',...extra,'-f','yuv4mpegpipe','/out']);
   expect(muxed.exitCode).toBe(0);const y4m=muxed.bytes!;writeFileSync(file,y4m);
   const nativeWritten=native(['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i','pipe:0',...extra,'-f','yuv4mpegpipe','-'],raw);
   expect(Buffer.from(y4m).equals(nativeWritten.stdout)).toBe(true);
   for(const variant of [['-f','rawvideo'],['-f','framemd5'],['-f','yuv4mpegpipe'],['-c','copy','-f','yuv4mpegpipe']]){
    const edge=await runEdge(y4m,['-i','/in.y4m',...variant,'/out']);compare(`roundtrip ${format}/${variant.join(' ')}`,native(['-i',file,...variant,'-']),edge);checks++;
    if(variant.at(-1)==='rawvideo')expect(Buffer.from(edge.bytes!).equals(Buffer.from(raw)),`${format} ${extra.join(' ')} ${edge.bytes!.length} ${raw.length}`).toBe(true);
    if(variant.at(-1)==='yuv4mpegpipe')expect(Buffer.from(edge.bytes!).equals(Buffer.from(y4m))).toBe(true);
   }
  }
  expect(checks).toBe(20);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
/** ffprobe: stdout bytes, the stderr text (heap addresses normalized) and the exit status. */
it('matches native ffprobe -show_streams/-show_format for native and hand-written YUV4MPEG2 inputs',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-y4m-probe-'));let compared=0,refused=0;
 try{
  const inputs:(readonly [string,Uint8Array])[]=[...nativeCorpus(root).map(({name,bytes})=>[name,bytes] as const),
   ...headerCases.map(([header,bytes],index)=>[`header ${index}`,bytes?y4mFile(header,3,bytes,index):ascii(header.length>128?header:header+'\n')] as const),
   ['header only',ascii('YUV4MPEG2 W6 H4 F30000:1001\n')],['bad first frame',concat(ascii('YUV4MPEG2 W6 H4\nFRAMX\n'),pattern(36,1))],['partial first frame',concat(ascii('YUV4MPEG2 W6 H4\nFRAME\n'),pattern(20,1))],
   ['trailing garbage',concat(y4mFile('YUV4MPEG2 W6 H4 F24:1',3,36,2),pattern(100,3))],['long FRAME parameters',y4mFile('YUV4MPEG2 W6 H4',12,36,4,()=> 'FRAME Ip A1:1 Xvendor data\n')],
   // find_stream_info's standard-rate search (ff_rfps_calculate) for unreliable time bases.
   ...['30001:30000','1:3','2000:1','99:1','120:1','65537:65536','2147483647:2147483646'].flatMap(rate=>[45,3].map(frames=>[`F${rate}x${frames}`,y4mFile(`YUV4MPEG2 W6 H4 F${rate}`,frames,36,frames)] as const)),
   // Pixel formats without a frame pipeline here are refused by the port.
   ['420p10',y4mFile('YUV4MPEG2 W6 H4 C420p10',2,72,5)],['411',y4mFile('YUV4MPEG2 W8 H4 C411',2,64,6)]];
  for(const [name,bytes] of inputs){
   writeFileSync(join(root,'input.y4m'),bytes);
   const magic=bytes[0]===0x59&&Buffer.from(bytes.subarray(0,9)).toString('latin1')==='YUV4MPEG2';
   for(const options of magic?[[],['-of','json'],['-f','yuv4mpegpipe'],['-select_streams','v','-of','json=c=1']]:[['-f','yuv4mpegpipe'],['-f','yuv4mpegpipe','-of','json']]){
    const args=['-v','error',...options,'-show_streams','-show_format','input.y4m'];
    const reference=spawnSync(ffprobe,args,{cwd:root,timeout:20000});
    const result=await new FFprobe({filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+length);}};},async openWrite(){throw new Error('read only');}}}).exec(args);
    if(result.error?.code==='unsupported-command'){expect(reference.status,name).toBe(0);refused++;continue;}
    expect(result.exitCode,name).toBe(reference.status);
    expect(Buffer.from(result.stdout).toString('latin1'),name+options.join(' ')).toBe(reference.stdout.toString('latin1'));
    expect(result.stderr,name).toBe(String(reference.stderr).replace(/ @ 0x[0-9a-f]+\]/g,' @ 0x0]'));compared++;
   }
  }
  expect({compared,refused}).toEqual({compared:328,refused:8});
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
