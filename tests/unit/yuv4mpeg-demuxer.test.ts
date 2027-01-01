import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {BackendContext,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {MAX_FRAME_HEADER,parseYuv4mpegHeader,readYuv4mpegPacket,scanYuv4mpegFrames,yuv4mpegBufferSize,yuv4mpegDuration,yuv4mpegPixelFormats,yuv4mpegProbe,yuv4mpegProbeScore,yuv4mpegSeekPosition} from '@edge-ffmpeg/containers';
import type {Yuv4mpegHeader} from '@edge-ffmpeg/containers';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {yuv4mpegStreamRates} from '../../packages/avformat/src/raw-video-rate.js';
import {attachYuv4mpegOutput,describeVideoOutput,prepareYuv4mpegOutput} from '../../packages/avformat/src/video-output/yuv4mpeg-output.js';
import {collectingOutput} from '../helpers/output.js';
const ascii=(text:string)=>Uint8Array.from(text,c=>c.charCodeAt(0));
const concat=(...parts:Uint8Array[])=>{const out=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;};
const handleOf=(bytes:Uint8Array,chunk=7):ReadHandle=>({size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+Math.min(length,chunk));}});
/** The two pix_fmt_array tables of yuv4_read_header, read from the pinned source itself, in order. */
const source=readFileSync('upstream/ffmpeg/libavformat/yuv4mpegdec.c','utf8');
const nativeName=(constant:string)=>{const name=constant.toLowerCase();return name==='gray8'?'gray':name==='gray16'?'gray16le':/(9|10|12|14|16)$/.test(name)?name+'le':name;};
const chromaNames:Record<string,number>={UNSPECIFIED:0,LEFT:1,CENTER:2,TOPLEFT:3};
const tables=source.split('pix_fmt_array[] = {').slice(1).map(body=>[...body.slice(0,body.indexOf('};')).matchAll(/\{ "(\w+)",\s*AV_PIX_FMT_(\w+)(?:,\s*AVCHROMA_LOC_(\w+))?\s*\}/g)].map(match=>({name:match[1]!,pixelFormat:nativeName(match[2]!),chroma:match[3]?chromaNames[match[3]]!:0})));
const [colorTable,altTable]=tables as [{name:string;pixelFormat:string;chroma:number}[],{name:string;pixelFormat:string;chroma:number}[]];
/** Naive restatement of the header scan for space-separated, well-formed tokens. */
function naiveHeader(line:string):{width:number;height:number;pixelFormat:string;rate:[number,number];sar:[number,number];chroma:number;range:number;field:number}{
 let width=-1,height=-1,rate:[number,number]=[0,0],sar:[number,number]=[0,0],pixelFormat:string|null=null,alt:string|null=null,chroma=0,range=0,field=0;
 for(const token of line.split(' ').slice(1).filter(Boolean)){
  const tag=token[0],rest=token.slice(1);
  if(tag==='W')width=Number.parseInt(rest,10);else if(tag==='H')height=Number.parseInt(rest,10);
  else if(tag==='F')rate=rest.split(':').map(Number) as [number,number];else if(tag==='A')sar=rest.split(':').map(Number) as [number,number];
  else if(tag==='I')field={'?':0,p:1,t:2,b:3}[rest[0] as '?']!;
  else if(tag==='C'){const entry=colorTable.find(row=>rest.startsWith(row.name))!;pixelFormat=entry.pixelFormat;if(entry.chroma)chroma=entry.chroma;}
  else if(tag==='X'&&rest.startsWith('YSCSS=')){const entry=altTable.find(row=>rest.slice(6).startsWith(row.name));if(entry)alt=entry.pixelFormat;}
  else if(tag==='X'&&rest.startsWith('COLORRANGE='))range=rest.slice(11).startsWith('FULL')?2:rest.slice(11).startsWith('LIMITED')?1:0;
 }
 if(rate[0]<=0||rate[1]<=0)rate=[25,1];
 const g=(a:number,b:number):number=>b?g(b,a%b):a,d=g(rate[0],rate[1]);
 return {width,height,pixelFormat:pixelFormat??alt??'yuv420p',rate:[rate[0]/d,rate[1]/d],sar:sar[0]===0&&sar[1]===0?[0,1]:sar,chroma,range,field};
}
const header=(line:string):Yuv4mpegHeader=>{const parsed=parseYuv4mpegHeader(ascii(line+'\n'));if(!parsed.ok)throw new Error(parsed.log);return parsed.header;};
describe('yuv4mpegdec.c header',()=>{
 it('restates both colour space tables from the pinned source and maps every tag like yuv4_read_header',()=>{
  expect(colorTable.length).toBe(28);expect(altTable.length).toBe(20);
  expect(new Set([...colorTable,...altTable].map(row=>row.pixelFormat))).toEqual(new Set(yuv4mpegPixelFormats));
  for(const row of colorTable){const parsed=header(`YUV4MPEG2 W6 H4 C${row.name}`);expect([parsed.pixelFormat,parsed.chromaLocation],row.name).toEqual([row.pixelFormat,row.chroma]);}
  for(const row of altTable){const parsed=header(`YUV4MPEG2 W6 H4 XYSCSS=${row.name}`);expect([parsed.pixelFormat,parsed.chromaLocation],row.name).toEqual([row.pixelFormat,0]);}
  // "C" wins over XYSCSS whatever the order; the first av_strstart match decides ("420p10x" is 420p10, "monox" is mono).
  expect(header('YUV4MPEG2 XYSCSS=444 W6 H4 C422').pixelFormat).toBe('yuv422p');expect(header('YUV4MPEG2 W6 H4 C420p10x').pixelFormat).toBe('yuv420p10le');expect(header('YUV4MPEG2 W6 H4 Cmonox').pixelFormat).toBe('gray');
 });
 it('agrees with a naive token restatement over 6600 well-formed headers',()=>{
  let count=0;
  for(const size of ['W6 H4','H5 W7','W1 H1'])for(const rate of ['','F25:1','F30000:1001','F0:0','F1:3','F50:2'])for(const aspect of ['','A0:0','A1:1','A10:11','A0:7'])
   for(const interlace of ['','Ip','It','Ib','I?'])for(const colour of ['','C420jpeg','C420mpeg2','C420paldv','C420','C422','C444','Cmono','XYSCSS=422','XYSCSS=420MPEG2 C444','XCOLORRANGE=FULL Cmono','XCOLORRANGE=LIMITED'])for(const tail of ['','Xvendor=1']){
    if(size!=='W6 H4'&&(tail||colour.includes(' ')))continue;
    const line=['YUV4MPEG2',size,rate,aspect,interlace,colour,tail].filter(Boolean).join(' '),naive=naiveHeader(line),parsed=header(line);
    expect({width:parsed.width,height:parsed.height,pixelFormat:parsed.pixelFormat,rate:[Number(parsed.frameRate.num),Number(parsed.frameRate.den)],sar:[parsed.sampleAspectRatio.num,parsed.sampleAspectRatio.den],chroma:parsed.chromaLocation,range:parsed.colorRange,field:parsed.fieldOrder},line).toEqual(naive);
    expect(parsed.timeBase).toEqual({num:parsed.frameRate.den,den:parsed.frameRate.num});
    expect(parsed.dataOffset).toBe(line.length+1);expect(parsed.packetSize).toBe(parsed.frameBytes+6);
    count++;
   }
  expect(count).toBe(6600);
 });
 it('returns the statuses and av_log lines of every header failure',()=>{
  const failure=(bytes:Uint8Array)=>{const parsed=parseYuv4mpegHeader(bytes);if(parsed.ok)throw new Error('accepted');return [parsed.status,parsed.log,parsed.context];};
  expect(failure(ascii('YUV4MPEG2 W6 H4'))).toEqual(['EINVAL','Header too large.','demuxer']);
  expect(failure(ascii('YUV4MPEG2 W'+'1'.repeat(118)+'\n'))).toEqual(['EINVAL','Header too large.','demuxer']);
  expect(parseYuv4mpegHeader(ascii('YUV4MPEG2 W'+'1'.repeat(7)+' H'+'2'.repeat(106)+'\n')).ok).toBe(false);
  expect(failure(new Uint8Array(0))).toEqual(['EINVAL','Header too large.','demuxer']);
  expect(failure(ascii('YUV4MPEG3 W6 H4\n'))).toEqual(['EINVAL','Invalid magic number for yuv4mpeg.','demuxer']);
  expect(failure(ascii('YUV\n'))).toEqual(['EINVAL','Invalid magic number for yuv4mpeg.','demuxer']);
  // Tags are read from the 11th byte on: 'YUV4MPEG2XW6 H4' still has both dimensions, 'YUV4MPEG2W6 H4' loses W.
  expect(parseYuv4mpegHeader(ascii('YUV4MPEG2XW6 H4\n')).ok).toBe(true);
  for(const line of ['YUV4MPEG2 H4','YUV4MPEG2 W6','YUV4MPEG2','YUV4MPEG2W6 H4','YUV4MPEG2 W6H4'])expect(failure(ascii(line+'\n')),line).toEqual(['INVALIDDATA','YUV4MPEG has invalid header.','demuxer']);
  for(const line of ['YUV4MPEG2 W6 H4 Cfoo','YUV4MPEG2 W6 H4 C'])expect(failure(ascii(line+'\n')),line).toEqual(['INVALIDDATA','YUV4MPEG stream contains an unknown pixel format.','demuxer']);
  expect(failure(ascii('YUV4MPEG2 W6 H4 Im\n'))).toEqual(['ENOTSUP','YUV4MPEG stream contains mixed interlaced and non-interlaced frames.','demuxer']);
  for(const line of ['YUV4MPEG2 W6 H4 Ix','YUV4MPEG2 W6 H4 I'])expect(failure(ascii(line+'\n')),line).toEqual(['EINVAL','YUV4MPEG has invalid header.','demuxer']);
  expect(failure(ascii('YUV4MPEG2 W0 H4\n'))).toEqual(['EBUSY','Picture size 0x4 is invalid','IMGUTILS']);
  expect(failure(ascii('YUV4MPEG2 W-6 H4\n'))).toEqual(['EBUSY','Picture size 4294967290x4 is invalid','IMGUTILS']);
  // strtol saturates at LONG_MAX, narrowed to int -1: the dimension is then "missing".
  expect(failure(ascii('YUV4MPEG2 W99999999999999999999 H4\n'))).toEqual(['INVALIDDATA','YUV4MPEG has invalid header.','demuxer']);
  // av_image_check_size2: (8w + 1024) * (h + 128) must stay below INT_MAX.
  expect(parseYuv4mpegHeader(ascii('YUV4MPEG2 W16000 H16000\n')).ok).toBe(true);expect(failure(ascii('YUV4MPEG2 W16000 H16650\n'))[0]).toBe('EBUSY');
 });
 it('keeps sscanf, strtol and default semantics of the F, A, W and H tags',()=>{
  expect(header('YUV4MPEG2 W6 H4 F30').frameRate).toEqual({num:25n,den:1n});
  expect(header('YUV4MPEG2 W6 H4 F-5:2').frameRate).toEqual({num:25n,den:1n});
  expect(header('YUV4MPEG2 W6 H4 F50:20').frameRate).toEqual({num:5n,den:2n});
  expect(header('YUV4MPEG2 W6 H4 F2147483647:2147483646').timeBase).toEqual({num:2147483646n,den:2147483647n});
  expect(header('YUV4MPEG2 W6 H4 A4').sampleAspectRatio).toEqual({num:4,den:0});
  expect(header('YUV4MPEG2 W6 H4 A2:4').sampleAspectRatio).toEqual({num:2,den:4});
  expect(header('YUV4MPEG2 W6 H4 A-4:3').sampleAspectRatio).toEqual({num:-4,den:3});
  expect(header('YUV4MPEG2 W06 H+4').width).toBe(6);expect(header('YUV4MPEG2 W06 H+4').height).toBe(4);
  expect(header('YUV4MPEG2 W6.9 H4').width).toBe(6);
  expect(header('YUV4MPEG2 W6 H4 XCOLORRANGE=foo').colorRange).toBe(0);
 });
 it('computes av_image_get_buffer_size like pixelLayout for the pipelined formats and the duration like the C division',()=>{
  for(const format of ['yuv420p','yuv422p','yuv444p','gray'])for(const [w,h] of [[1,1],[2,2],[7,5],[6,4],[33,17]] as const)expect(yuv4mpegBufferSize(format,w,h),`${format} ${w}x${h}`).toBe(pixelLayout(format,w,h).bytes);
  expect(yuv4mpegBufferSize('yuv420p10le',7,5)).toBe((35+2*4*3)*2);expect(yuv4mpegBufferSize('yuva444p',3,3)).toBe(36);expect(yuv4mpegBufferSize('yuv411p',9,2)).toBe(18+2*3*2);expect(yuv4mpegBufferSize('gray16le',3,3)).toBe(18);
  const parsed=header('YUV4MPEG2 W6 H4');
  expect(yuv4mpegDuration(parsed,BigInt(parsed.dataOffset))).toBe(0n);expect(yuv4mpegDuration(parsed,BigInt(parsed.dataOffset+41))).toBe(0n);expect(yuv4mpegDuration(parsed,BigInt(parsed.dataOffset+42*5+41))).toBe(5n);
 });
 it('probes the magic with AVPROBE_SCORE_MAX and scores a y4m name 1 otherwise',()=>{
  expect(yuv4mpegProbe(ascii('YUV4MPEG2'))).toBe(100);expect(yuv4mpegProbe(ascii('YUV4MPEG2 W1'))).toBe(100);expect(yuv4mpegProbe(ascii('YUV4MPEG'))).toBe(0);expect(yuv4mpegProbe(ascii('yuv4mpeg2'))).toBe(0);
  expect(yuv4mpegProbeScore(ascii('garbage'),'a.Y4M')).toBe(1);expect(yuv4mpegProbeScore(ascii('garbage'),'a.y4m.raw')).toBe(0);expect(yuv4mpegProbeScore(ascii('YUV4MPEG2'),'x')).toBe(100);
 });
});
/** Naive yuv4_read_packet loop over a byte string. */
function naivePackets(bytes:Uint8Array,dataOffset:number,packetSize:number):{offsets:number[];pts:number[];end:string}{
 const offsets:number[]=[],pts:number[]=[];let position=dataOffset;
 for(;;){
  const newline=bytes.subarray(position,position+MAX_FRAME_HEADER).indexOf(10);
  if(newline<0)return {offsets,pts,end:bytes.length-position<MAX_FRAME_HEADER?'eof':'invalid'};
  if(String.fromCharCode(...bytes.subarray(position,position+5))!=='FRAME')return {offsets,pts,end:'invalid'};
  const payload=position+newline+1;if(bytes.length-payload<packetSize-6)return {offsets,pts,end:'eof'};
  offsets.push(payload);pts.push(Math.floor((position-dataOffset)/packetSize));position=payload+packetSize-6;
 }
}
describe('yuv4mpegdec.c packets and seeking',()=>{
 it('reads packets like a naive restatement across FRAME parameters, truncation and invalid lines',async()=>{
  const parsed=header('YUV4MPEG2 W6 H4 F25:1');let seed=7;const random=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed>>>16;};let cases=0;
  for(let trial=0;trial<300;trial++){
   const parts=[ascii('YUV4MPEG2 W6 H4 F25:1\n')],frames=random()%9;
   for(let k=0;k<frames;k++){const kind=random()%10;parts.push(ascii(kind===0?'FRAME Ixyz\n':kind===1?'FRAME'+' '.repeat(random()%90)+'\n':kind===2?'FRAMX\n':kind===3?'FRA':'FRAME\n'));parts.push(Uint8Array.from({length:kind===4?random()%36:36},()=>random()&255));}
   const bytes=concat(...parts),naive=naivePackets(bytes,parsed.dataOffset,parsed.packetSize);
   const scan=await scanYuv4mpegFrames(handleOf(bytes),parsed,{maxFrames:100});
   expect({offsets:scan.frames.map(frame=>frame.offset),pts:scan.frames.map(frame=>Number(frame.pts)),end:scan.end},String(trial)).toEqual(naive);cases++;
  }
  expect(cases).toBe(300);
  // 80 bytes without a newline are INVALIDDATA, even when they end the input (reading the last byte does not set
  // eof_reached); the input ending within them is EOF.
  const line=ascii('FRAME'+' '.repeat(75));
  expect(await readYuv4mpegPacket(handleOf(concat(ascii('YUV4MPEG2 W6 H4 F25:1\n'),line,ascii('x'))),parsed,parsed.dataOffset)).toBe('invalid');
  expect(await readYuv4mpegPacket(handleOf(concat(ascii('YUV4MPEG2 W6 H4 F25:1\n'),line)),parsed,parsed.dataOffset)).toBe('invalid');
  expect(await readYuv4mpegPacket(handleOf(concat(ascii('YUV4MPEG2 W6 H4 F25:1\n'),line.subarray(0,79))),parsed,parsed.dataOffset)).toBe('eof');
  await expect(scanYuv4mpegFrames(handleOf(concat(ascii('YUV4MPEG2 W6 H4 F25:1\n'),ascii('FRAME\n'),new Uint8Array(36),ascii('FRAME\n'),new Uint8Array(36))),parsed,{maxFrames:1})).rejects.toThrow(/budget/);
 });
 it('seeks like yuv4_read_seek: one packet back with AVSEEK_FLAG_BACKWARD, -1 below zero',()=>{
  const parsed=header('YUV4MPEG2 W6 H4 F25:1');
  for(const pts of [0n,1n,2n,9n,1000n]){
   expect(yuv4mpegSeekPosition(parsed,pts,true)).toBe((pts>1n?pts-1n:0n)*42n+BigInt(parsed.dataOffset));
   expect(yuv4mpegSeekPosition(parsed,pts,false)).toBe(pts*42n+BigInt(parsed.dataOffset));
  }
  expect(yuv4mpegSeekPosition(parsed,-1n,false)).toBeNull();expect(yuv4mpegSeekPosition(parsed,-5n,true)).toBe(BigInt(parsed.dataOffset));
 });
 it('leaves the r_frame_rate and decoder rate find_stream_info leaves in Native (standard-rate search for unreliable time bases)',()=>{
  const rates=(rate:string,frames:number)=>{const [num,den]=rate.split(':').map(BigInt) as [bigint,bigint];const result=yuv4mpegStreamRates({num,den},Array.from({length:frames},(_,i)=>BigInt(i)),36);return [`${result.rFrameRate.num}/${result.rFrameRate.den}`,`${result.decodedRate.num}/${result.decodedRate.den}`];};
  // Observed with the pinned ffprobe/ffmpeg: reliable time bases keep the rate; unreliable ones snap within 1 %.
  expect(rates('30001:1000',45)).toEqual(['30001/1000','30001/1000']);expect(rates('99:1',3)).toEqual(['99/1','99/1']);
  expect(rates('30001:30000',3)).toEqual(['1/1','1/1']);expect(rates('30001:30000',45)).toEqual(['1/1','1/1']);expect(rates('1000001:1000000',3)).toEqual(['1/1','1/1']);
  expect(rates('1001001:1000',3)).toEqual(['1001001/1000','1001001/1000']);expect(rates('1:3',60)).toEqual(['1/3','1/3']);expect(rates('2000:1',60)).toEqual(['2000/1','2000/1']);
  expect(rates('25:1',0)).toEqual(['25/1','25/1']);
 });
});
describe('YUV4MPEG input route',()=>{
 const budget={maxResidentBytes:1<<22,maxBufferBytes:1<<16,maxPendingPackets:8,maxCpuTimeMs:10000};
 async function run(input:Uint8Array,argv:readonly string[],options:{readonly budget?:typeof budget;readonly signal?:AbortSignal}={}){
  let opened=0;const sink=collectingOutput();
  const result=await new FFmpeg({filesystem:{async openRead(){return handleOf(input,4096);},async openWrite():Promise<WriteHandle>{opened++;return sink.output;}},backend:createMediaBackend({pixelArithmetic:'scalar'}),budget:options.budget??budget}).exec(argv,options.signal?{signal:options.signal}:undefined);
  return {exitCode:result.exitCode,opened,diagnostics:result.diagnostics,bytes:sink.committed?sink.bytes():null};
 }
 const file=(line:string,frames:number,bytes:number)=>concat(ascii(line+'\n'),...Array.from({length:frames},(_,k)=>concat(ascii('FRAME\n'),Uint8Array.from({length:bytes},(_,i)=>(i*7+k*13)&255))));
 it('refuses pixel formats without a frame pipeline, unported options and outputs before any output opens',async()=>{
  for(const [line,bytes] of [['YUV4MPEG2 W6 H4 C420p12',72],['YUV4MPEG2 W6 H4 C422p16',96],['YUV4MPEG2 W6 H4 C444alpha',96],['YUV4MPEG2 W8 H4 C411',64],['YUV4MPEG2 W6 H4 Cmono9',48]] as const){
   const result=await run(file(line,2,bytes),['-i','/in.y4m','-f','framemd5','/out']);
   expect(result.exitCode,line).toBe(1);expect(result.opened).toBe(0);expect(result.diagnostics.at(-1)?.message).toMatch(/pixel format is not implemented/);
  }
  const plain=file('YUV4MPEG2 W6 H4',3,36);
  for(const [argv,message] of [
   [['-framerate','10','-f','yuv4mpegpipe','-i','/in','-f','framemd5','/out'],/input option: -framerate/],[['-i','/in.y4m','-f','avi','/out'],/outputs only/],[['-i','/in.y4m','/out.mkv'],/outputs only/],
   [['-i','/in.y4m','-c:v','bmp','-f','framecrc','/out'],/rawvideo encoder only/],[['-i','/in.y4m','-c','copy','-vf','vflip','-f','framecrc','/out'],/stream copy: -vf/],[['-i','/in.y4m','-c','copy','-t','1','-f','framecrc','/out'],/stream copy: -t/],
   [['-t','1','-i','/in.y4m','-c','copy','-f','framecrc','/out'],/input option for stream copy: -t/],[['-i','/in.y4m','-filter_complex','null','-f','framecrc','/out'],/filter_complex/],[['-i','/in.y4m','-f','framemd5','/in.y4m'],/distinct/],
  ] as const){
   const result=await run(plain,argv);expect(result.exitCode,argv.join(' ')).not.toBe(0);expect(result.opened,argv.join(' ')).toBe(0);expect(result.diagnostics.at(-1)?.message,argv.join(' ')).toMatch(message);
  }
  // Inputs the scoped model does not carry: a SAR with filters, full range YUV to RGB, left chroma resized to y4m, FRAME parameters with -ss.
  for(const [line,argv,message] of [
   ['YUV4MPEG2 W6 H4 A4:3',['-vf','vflip','-f','framemd5'],/sample aspect ratio/],['YUV4MPEG2 W6 H4 XCOLORRANGE=FULL',['-pix_fmt','rgb24','-f','framemd5'],/full range/],
   ['YUV4MPEG2 W6 H4 C420mpeg2',['-s','4x2','-f','yuv4mpegpipe'],/chroma location/],
  ] as const){const result=await run(file(line,3,36),['-i','/in.y4m',...argv,'/out']);expect(result.exitCode).toBe(1);expect(result.opened).toBe(0);expect(result.diagnostics.at(-1)?.message).toMatch(message);}
  const params=concat(ascii('YUV4MPEG2 W6 H4\n'),...Array.from({length:3},()=>concat(ascii('FRAME Ip\n'),new Uint8Array(36))));
  const seek=await run(params,['-ss','0.04','-i','/in.y4m','-f','framemd5','/out']);expect(seek.diagnostics.at(-1)?.message).toMatch(/FRAME parameters/);expect(seek.opened).toBe(0);
  const shifted=concat(ascii('YUV4MPEG2 W6 H4\n'),...Array.from({length:12},()=>concat(ascii('FRAME Ip A1:1 Xlong parameters\n'),new Uint8Array(36))));
  const shift=await run(shifted,['-i','/in.y4m','-f','framemd5','/out']);expect(shift.diagnostics.at(-1)?.message).toMatch(/shift the packet timestamps/);expect(shift.opened).toBe(0);
 });
 it('fails header errors with the demuxer line, the av_err2str text and AVERROR exit statuses, opening nothing',async()=>{
  for(const [line,exitCode,log,text] of [
   ['YUV4MPEG2 W6 H4 Cfoo',183,'YUV4MPEG stream contains an unknown pixel format.','Invalid data found when processing input'],['YUV4MPEG2 W6 H4 Im',211,'YUV4MPEG stream contains mixed interlaced and non-interlaced frames.','Operation not supported'],
   ['YUV4MPEG2 W6 H4 Iq',234,'YUV4MPEG has invalid header.','Invalid argument'],['YUV4MPEG2 W0 H4',240,'Picture size 0x4 is invalid','Resource busy'],
  ] as const){
   const result=await run(ascii(line+'\n'),['-f','yuv4mpegpipe','-i','/in','-f','framemd5','/out']);
   expect(result.exitCode,line).toBe(exitCode);expect(result.opened).toBe(0);expect(result.diagnostics.map(entry=>entry.message)).toEqual(expect.arrayContaining([log,`Error opening input: ${text}`]));
  }
  // ENOTSUP is 95 on Linux.
  const linux=await new FFmpeg({filesystem:{async openRead(){return handleOf(ascii('YUV4MPEG2 W6 H4 Im\n'));},async openWrite():Promise<WriteHandle>{throw new Error('opened');}},backend:createMediaBackend({pixelArithmetic:'x86_64'}),budget}).exec(['-f','yuv4mpegpipe','-i','/in','-f','framemd5','/out']);
  expect(linux.exitCode).toBe(161);
 });
 it('reports invalid data after the last packet, honours the frame table and buffer budgets, and cancels',async()=>{
  const broken=concat(file('YUV4MPEG2 W6 H4',2,36),ascii('FRAMX\n'),new Uint8Array(36));
  const result=await run(broken,['-i','/in.y4m','-c','copy','-f','framecrc','/out']);
  expect(result.exitCode).toBe(0);expect(result.diagnostics.map(entry=>entry.message)).toContain('Error during demuxing: Invalid data found when processing input');
  expect(new TextDecoder().decode(result.bytes!).trim().split('\n').filter(line=>!line.startsWith('#')).length).toBe(2);
  const xerror=await run(broken,['-xerror','-i','/in.y4m','-c','copy','-f','framecrc','/out']);expect(xerror.exitCode).toBe(1);expect(xerror.opened).toBe(0);
  const table=await run(file('YUV4MPEG2 W6 H4',8,36),['-i','/in.y4m','-f','framemd5','/out'],{budget:{...budget,maxResidentBytes:64*4,maxBufferBytes:128}});
  expect(table.diagnostics.at(-1)?.code).toBe('resource-budget');expect(table.opened).toBe(0);
  const frame=await run(file('YUV4MPEG2 W64 H64 C444',1,64*64*3),['-i','/in.y4m','-f','framemd5','/out'],{budget:{...budget,maxBufferBytes:4096}});
  expect(frame.diagnostics.at(-1)?.code).toBe('resource-budget');expect(frame.opened).toBe(0);
  const controller=new AbortController();controller.abort();
  const cancelled=await run(file('YUV4MPEG2 W6 H4',2,36),['-i','/in.y4m','-f','framemd5','/out'],{signal:controller.signal});expect(cancelled.exitCode).not.toBe(0);expect(cancelled.opened).toBe(0);
 });
 it('carries the input field order, chroma location and range into the yuv4mpegpipe header like enc_open and pick_format',async()=>{
  const base:BackendContext={filesystem:{async openRead(){throw new Error('unused');},async openWrite():Promise<WriteHandle>{throw new Error('unused');}},signal:new AbortController().signal,budget};
  const request=prepareYuv4mpegOutput({global:[],inputs:[{url:'/in',options:[]}],outputs:[{url:'/out.y4m',options:[]}]},'darwin-arm64')!.request;
  const headerFor=async(input:{fieldOrder:0|1|2|3;chromaLocation:number;colorRange:0|1|2;gray:boolean},pixelFormat:string,configured=true,flags=false,preset=0)=>{
   const sink=collectingOutput(),context=attachYuv4mpegOutput({...base,filesystem:{...base.filesystem,async openWrite(){return sink.output;}}},{...request,interlacedFlags:flags,chromaLocation:preset,input}),out=await context.filesystem.openWrite('/out.y4m');
   describeVideoOutput(context,'/out.y4m',{width:2,height:2,pixelFormat,timeBase:{num:1n,den:25n},sampleAspectRatio:{num:0n,den:1n},configured});await out.commit();
   return new TextDecoder().decode(sink.bytes()).trim().split(' ').slice(4).join(' ');
  };
  const yuv={fieldOrder:1 as const,chromaLocation:2,colorRange:0 as const,gray:false};
  expect(await headerFor({...yuv,fieldOrder:2},'yuv420p')).toBe('It A0:0 C420jpeg XYSCSS=420JPEG');
  expect(await headerFor({...yuv,fieldOrder:3},'yuv420p')).toBe('Ib A0:0 C420jpeg XYSCSS=420JPEG');
  expect(await headerFor({...yuv,fieldOrder:2},'yuv420p',true,true)).toBe('It A0:0 C420jpeg XYSCSS=420JPEG');
  expect(await headerFor({...yuv,fieldOrder:1},'yuv420p',true,true)).toBe('Ib A0:0 C420jpeg XYSCSS=420JPEG');
  expect(await headerFor({...yuv,chromaLocation:1},'yuv420p')).toBe('Ip A0:0 C420mpeg2 XYSCSS=420MPEG2');
  expect(await headerFor({...yuv,chromaLocation:1},'yuv420p',true,false,3)).toBe('Ip A0:0 C420paldv XYSCSS=420PALDV');
  expect(await headerFor({...yuv,colorRange:1},'yuv444p')).toBe('Ip A0:0 C444 XYSCSS=444 XCOLORRANGE=LIMITED');
  expect(await headerFor({...yuv,colorRange:1},'gray')).toBe('Ip A0:0 Cmono XCOLORRANGE=FULL');
  expect(await headerFor({...yuv,colorRange:1,gray:true},'gray')).toBe('Ip A0:0 Cmono XCOLORRANGE=LIMITED');
  expect(await headerFor({...yuv,colorRange:2,gray:true},'yuv420p')).toBe('Ip A0:0 C420jpeg XYSCSS=420JPEG');
  // No configuring frame: the encoder sees none of the frame properties.
  expect(await headerFor({fieldOrder:2,chromaLocation:1,colorRange:2,gray:false},'yuv420p',false)).toBe('Ip A0:0 C420jpeg XYSCSS=420JPEG');
 });
});
