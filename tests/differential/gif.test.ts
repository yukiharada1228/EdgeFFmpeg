import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend,WriteHandle} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
const ffmpeg=resolve('.build/reference/ffmpeg');
/** Deterministic LCG bytes. */
const noise=(length:number,seed:number,modulo=256)=>{let state=seed>>>0;return Uint8Array.from({length},()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return (state>>>24)%modulo;});};
/** Smooth ramps with a moving block, so offsetting and transdiff see unchanged and changed regions. */
function movingFrames(format:string,width:number,height:number,count:number,salt:number):Uint8Array{
 const layout=pixelLayout(format,width,height),out=new Uint8Array(layout.bytes*count);
 for(let frame=0;frame<count;frame++)for(const plane of layout.planes){
  const base=frame*layout.bytes+plane.offset;
  if(format==='pal8'&&plane.width===256){for(let i=0;i<256;i++){const color=noise(3,i*31+salt);out.set([color[0]!,color[1]!,color[2]!,255],base+i*4);}continue;}
  for(let y=0;y<plane.height;y++)for(let x=0;x<plane.rowBytes;x++){
   const inside=x>=frame*3&&x<frame*3+Math.max(2,plane.rowBytes>>2)&&y>=plane.height>>2&&y<(plane.height>>2)+Math.max(1,plane.height>>1);
   out[base+y*plane.rowBytes+x]=inside?(x*37+y*11+frame*53+salt)&255:(x*5+y*3+salt)&255;
  }
 }
 return out;
}
/** pal8 frames with a chosen palette per frame (BGRA little-endian entries) and an index pattern. */
function pal8Frames(width:number,height:number,count:number,palette:(frame:number)=>Uint32Array,index:(frame:number,x:number,y:number)=>number):Uint8Array{
 const pixels=width*height,out=new Uint8Array((pixels+1024)*count);
 for(let frame=0;frame<count;frame++){const base=frame*(pixels+1024);for(let y=0;y<height;y++)for(let x=0;x<width;x++)out[base+y*width+x]=index(frame,x,y);new Uint8Array(palette(frame).buffer).forEach((value,i)=>{out[base+pixels+i]=value;});}
 return out;
}
function palette(seed:number,alpha:ReadonlyMap<number,number>=new Map(),duplicates=false):Uint32Array{
 const result=new Uint32Array(256);
 for(let i=0;i<256;i++){const color=noise(3,seed*1000+i);const rgb=duplicates&&i%3===0?0x0a141e:color[0]!<<16|color[1]!<<8|color[2]!;result[i]=((alpha.get(i)??255)<<24|rgb)>>>0;}
 return result;
}
interface Run {exitCode:number;bytes:Uint8Array|null;opened:number;diagnostics:readonly {code:string;message:string}[]}
/** Frontend over in-memory inputs; counts destination opens so refusals can prove nothing was opened. */
async function runEdge(files:ReadonlyMap<string,Uint8Array>,argv:readonly string[],backend:ExecutionBackend=createMediaBackend({pixelArithmetic:referencePixelArithmetic()})):Promise<Run>{
 let opened=0,sink:ReturnType<typeof collectingOutput>|undefined;
 const result=await new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,65536));}};},async openWrite():Promise<WriteHandle>{opened++;sink=collectingOutput();return sink.output;}},backend,budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<21,maxPendingPackets:8,maxCpuTimeMs:60000}}).exec(argv);
 return {exitCode:result.exitCode,bytes:sink?.committed?sink.bytes():null,opened,diagnostics:result.diagnostics as Run['diagnostics']};
}
const native=(args:readonly string[],input?:Uint8Array)=>spawnSync(ffmpeg,['-hide_banner','-nostdin','-v','error',...args],{timeout:60000,maxBuffer:1<<27,...(input?{input}:{})});
type Outcome='accepted'|'refused'|'scoped';
/**
 * accepted: both succeed with identical bytes. refused: Native fails and the candidate fails with the same exit status without
 * opening the destination (Native leaves an empty file). scoped: the candidate refuses an unported path as unsupported before
 * opening anything.
 */
function judge(label:string,reference:ReturnType<typeof native>,edge:Run,failures:string[]):Outcome|null{
 if(reference.error){failures.push(`${label}: native ${reference.error.message}`);return null;}
 if(edge.exitCode!==0&&edge.opened!==0){failures.push(`${label}: refusal opened the output ${JSON.stringify(edge.diagnostics)}`);return null;}
 if(reference.status===0){
  if(edge.exitCode===0){if(Buffer.from(edge.bytes!).equals(reference.stdout))return 'accepted';failures.push(`${label}: bytes differ (${edge.bytes!.length} vs ${reference.stdout.length})`);return null;}
  if(edge.diagnostics.at(-1)?.code==='unsupported-command'||edge.diagnostics.at(-1)?.code==='resource-budget')return 'scoped';
  failures.push(`${label}: candidate failed ${JSON.stringify(edge.diagnostics)}`);return null;
 }
 if(edge.exitCode===reference.status)return 'refused';
 failures.push(`${label}: native exit ${reference.status} ${String(reference.stderr).slice(0,200)} vs ${edge.exitCode} ${JSON.stringify(edge.diagnostics)}`);return null;
}
const tally=()=>({accepted:0,refused:0,scoped:0});
const optionVariants:readonly (readonly string[])[]=[
 [],['-gifflags','0'],['-gifflags','offsetting'],['-gifflags','-offsetting'],['-gifimage','1'],['-global_palette','0'],['-loop','-1'],['-loop','7','-final_delay','33']
];
const gifFormats=['rgb8','bgr8','rgb4_byte','bgr4_byte','gray','pal8'];
it('matches native GIF bytes for testsrc and the other video sources through -f lavfi and -filter_complex',async()=>{
 const failures:string[]=[],counts=tally();
 const graphs=['testsrc=s=32x24:r=10:d=0.5','testsrc=s=160x120:r=25:d=1','testsrc=s=79x40:r=30000/1001:d=0.5','testsrc=s=17x5:r=1:d=3','testsrc=s=1x1:r=5:d=0.6','testsrc=s=320x240:r=7:d=1','testsrc=s=96x48:r=300:d=0.05','testsrc=s=64x48:r=1/3:d=10','testsrc=s=200x100:r=100:d=0.2'];
 const variants=[...optionVariants,...gifFormats.map(format=>['-pix_fmt',format]),['-t','0.3'],['-frames:v','2'],['-pix_fmt','rgb4_byte','-global_palette','0'],['-pix_fmt','pal8','-gifflags','transdiff']];
 for(const graph of graphs)for(const variant of variants){
  const label=`lavfi ${graph} ${variant.join(' ')}`,outcome=judge(label,native(['-f','lavfi','-i',graph,...variant,'-f','gif','-']),await runEdge(new Map(),['-f','lavfi','-i',graph,...variant,'/out.gif']),failures);
  if(outcome)counts[outcome]++;
 }
 for(const graph of graphs)for(const variant of [[],['-pix_fmt','pal8'],['-gifflags','0','-loop','-1']]){
  const label=`filter_complex ${graph} ${variant.join(' ')}`,outcome=judge(label,native(['-filter_complex',graph,...variant,'-f','gif','-']),await runEdge(new Map(),['-filter_complex',graph,...variant,'/out.gif']),failures);
  if(outcome)counts[outcome]++;
 }
 for(const graph of ['color=c=red:s=16x16:d=0.3','color=c=0x336699@0.5:s=33x17:r=12:d=0.25','rgbtestsrc=s=37x21:d=0.2','nullsrc=s=16x16:d=0.12'])for(const variant of [[],['-pix_fmt','pal8'],['-pix_fmt','gray'],['-pix_fmt','bgr4_byte']]){
  const label=`lavfi ${graph} ${variant.join(' ')}`,outcome=judge(label,native(['-f','lavfi','-i',graph,...variant,'-f','gif','-']),await runEdge(new Map(),['-f','lavfi','-i',graph,...variant,'/out.gif']),failures);
  if(outcome)counts[outcome]++;
 }
 // Scalar swscale arithmetic (-cpuflags 0) on both sides.
 for(const graph of graphs.slice(0,4))for(const variant of [[],['-pix_fmt','pal8'],['-pix_fmt','rgb4_byte']]){
  const label=`scalar ${graph} ${variant.join(' ')}`,outcome=judge(label,native(['-cpuflags','0','-f','lavfi','-i',graph,...variant,'-f','gif','-']),await runEdge(new Map(),['-cpuflags','0','-f','lavfi','-i',graph,...variant,'/out.gif']),failures);
  if(outcome)counts[outcome]++;
 }
 expect(failures.join('\n'),String(failures.length)).toBe('');
 expect(counts).toEqual({accepted:graphs.length*variants.length+graphs.length*3+16+12,refused:0,scoped:0});
},900000);
it('matches native GIF bytes for declared rawvideo across pixel formats, conversions, filters, clocks and encoder/muxer options',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-gif-raw-')),failures:string[]=[],counts=tally();
 try{
  const sources:readonly (readonly [string,number,number])[]=[['yuv420p',24,18],['rgb24',23,17],['bgr24',32,24],['gray',23,17],['rgba',20,10],['bgra',16,12],['yuv444p',19,11],['yuv422p',22,14],['nv12',20,12],['pal8',23,17],['rgb8',23,17],['bgr8',30,20],['rgb4_byte',23,17],['bgr4_byte',16,16],['monow',24,10],['monob',17,9],['gray16be',23,17],['rgb565le',21,13],['yuva420p',18,12],['ya8',15,9],['gbrp',14,10]];
  const variants:readonly (readonly string[])[]=[...optionVariants,...gifFormats.map(format=>['-pix_fmt',format]),['-vf','hflip'],['-vf','scale=31:17'],['-s','16x12'],['-r','4'],['-r','25'],['-fps_mode','passthrough'],['-enc_time_base','1/1000'],['-frames:v','2'],['-t','0.25'],['-ss','0.1'],['-aspect','4:3']];
  for(const [format,width,height] of sources){
   const input=movingFrames(format,width,height,5,width*7+height),file=join(root,'input.raw');writeFileSync(file,input);const files=new Map([['/in',input]]);
   for(const variant of variants){
    const before=['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-framerate','10'],label=`${format}/${width}x${height}/${variant.join(' ')}`;
    const outcome=judge(label,native([...before,'-i',file,...variant,'-f','gif','-']),await runEdge(files,[...before,'-i','/in',...variant,'/out.gif']),failures);
    if(outcome)counts[outcome]++;
   }
   for(const variant of [[],['-pix_fmt','pal8']]){
    const before=['-cpuflags','0','-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-framerate','10'],label=`scalar ${format}/${variant.join(' ')}`;
    const outcome=judge(label,native([...before,'-i',file,...variant,'-f','gif','-']),await runEdge(files,[...before,'-i','/in',...variant,'/out.gif']),failures);
    if(outcome)counts[outcome]++;
   }
  }
  expect(failures.join('\n'),String(failures.length)).toBe('');
  // rgb565le has no swscale path to the low-color formats here: 26 explicit refusals (its gray output is accepted).
  expect(counts).toEqual({accepted:sources.length*(variants.length+2)-26,refused:0,scoped:26});
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native pal8 transparency, palette changes, duplicate colors, full palettes and LZW-heavy noise',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-gif-pal-')),failures:string[]=[],counts=tally();
 try{
  const width=40,height=30,alpha=palette(1,new Map([[5,0]])),semi=palette(4,new Map([[9,100],[200,100]])),changeA=palette(2,new Map(),true),changeB=palette(3);
  const cases:readonly (readonly [string,string,number,number,Uint8Array])[]=[
   ['alpha','pal8',width,height,pal8Frames(width,height,5,()=>alpha,(f,x,y)=>x<3+f||y<2+f||x>width-4||y>height-3?5:(x*7+y*3+f)%64+10)],
   ['change','pal8',width,height,pal8Frames(width,height,6,f=>f<2||f===4?changeA:changeB,(f,x,y)=>(Math.floor(x/4)+Math.floor(y/3)*5+(x>20?f:0))%200)],
   ['semi','pal8',width,height,pal8Frames(width,height,4,()=>semi,(f,x,y)=>(x+y+f)%11===0?9:(x^y)&63)],
   ['static','pal8',width,height,pal8Frames(width,height,4,()=>palette(5),(_f,x,y)=>(x+y)&15)],
   ['full','pal8',16,16,pal8Frames(16,16,3,()=>palette(6),(f,x,y)=>(y*16+x+f)&255)],
   ['clear','pal8',width,height,pal8Frames(width,height,4,()=>palette(7,new Map([[0,0]])),(f,x)=>f%2===0?0:(x+f)%7)],
   ['noise-gray','gray',200,150,noise(200*150*3,9)],
   ['noise-rgb8','rgb8',97,61,noise(97*61*4,10)],
   ['noise-gray-large','gray',400,300,noise(400*300,11)],
   ['noise-bgr4','bgr4_byte',64,64,noise(64*64*3,12,16)]
  ];
  const variants=[...optionVariants,['-gifflags','transdiff'],['-pix_fmt','bgr8'],['-pix_fmt','gray']];
  for(const [name,format,w,h,input] of cases){
   const file=join(root,'input.raw');writeFileSync(file,input);const files=new Map([['/in',input]]);
   for(const variant of variants){
    const before=['-f','rawvideo','-pixel_format',format,'-s',`${w}x${h}`,'-framerate','10'],label=`${name}/${variant.join(' ')}`;
    const outcome=judge(label,native([...before,'-i',file,...variant,'-f','gif','-']),await runEdge(files,[...before,'-i','/in',...variant,'/out.gif']),failures);
    if(outcome)counts[outcome]++;
   }
  }
  expect(failures.join('\n'),String(failures.length)).toBe('');
  expect(counts).toEqual({accepted:10*variants.length,refused:0,scoped:0});
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native GIF bytes for PPM, PGM and PAM pipes on the declared, image2pipe and probed routes',async()=>{
 const failures:string[]=[],counts=tally();
 const streams:readonly (readonly [string,string,readonly string[]])[]=[
  ['ppm','ppm',['testsrc=s=64x48:r=10:d=1','rgb24']],['ppm','ppm',['testsrc=s=33x17:r=10:d=0.5','rgb24']],['ppm','ppm',['testsrc=s=1x1:r=10:d=0.3','rgb24']],
  ['pgm','pgm',['testsrc=s=33x17:r=10:d=0.5','gray']],['pam','pam',['testsrc=s=24x16:r=10:d=0.4','rgba']],['pam','pam',['testsrc=s=24x16:r=10:d=0.4','gray']]
 ];
 const variants:readonly (readonly string[])[]=[...optionVariants,['-pix_fmt','pal8'],['-pix_fmt','gray'],['-pix_fmt','rgb4_byte'],['-frames:v','3']];
 for(const [codec,pipe,[graph,format]] of streams){
  const encoded=native(['-f','lavfi','-i',graph!,'-pix_fmt',format!,'-c:v',codec,'-f','image2pipe','-']);expect(encoded.status).toBe(0);
  const input=new Uint8Array(encoded.stdout),files=new Map([['/in',input]]);
  // Native's image2pipe probe does not recognise PAM on stdin, so the probed route covers PPM and PGM only.
  const routes:readonly (readonly string[])[]=[['-f',`${pipe}_pipe`],['-f','image2pipe','-c:v',codec,'-framerate','7'],...(codec==='pam'?[]:[[]])];
  for(const route of routes)for(const variant of route.length===0||route.includes('-framerate')?variants.slice(0,3):variants){
   const label=`${codec} ${graph} [${route.join(' ')}] ${variant.join(' ')}`;
   const outcome=judge(label,native([...route,'-i','-',...variant,'-f','gif','-'],input),await runEdge(files,[...route,'-i','/in',...variant,'/out.gif']),failures);
   if(outcome)counts[outcome]++;
  }
 }
 expect(failures.join('\n'),String(failures.length)).toBe('');
 expect(counts).toEqual({accepted:streams.length*(variants.length+3)+4*3,refused:0,scoped:0});
},900000);
it('matches native GIF bytes for BMP pipes (bgr24, bgra, pal8, gray, monob, rgb8) on every route',async()=>{
 const failures:string[]=[],counts=tally();
 const formats=['bgr24','bgra','pal8','gray','monob','rgb8'];
 const variants:readonly (readonly string[])[]=[...optionVariants,['-pix_fmt','pal8'],['-pix_fmt','bgr4_byte'],['-r','4'],['-vf','vflip'],['-frames:v','3'],['-aspect','16:9']];
 for(const format of formats){
  const encoded=native(['-f','lavfi','-i','testsrc=s=48x36:r=10:d=0.8','-pix_fmt',format,'-c:v','bmp','-f','image2pipe','-']);expect(encoded.status).toBe(0);
  const input=new Uint8Array(encoded.stdout),files=new Map([['/in',input]]);
  for(const route of [['-f','bmp_pipe'],['-f','image2pipe','-c:v','bmp','-framerate','5'],[]] as const)for(const variant of route.length===2?variants:variants.slice(0,2)){
   const label=`bmp ${format} [${route.join(' ')}] ${variant.join(' ')}`;
   const outcome=judge(label,native([...route,'-i','-',...variant,'-f','gif','-'],input),await runEdge(files,[...route,'-i','/in',...variant,'/out.gif']),failures);
   if(outcome)counts[outcome]++;
  }
 }
 // rgb555le BMP frames need a swscale conversion to bgr8 that is not ported: a scoped refusal before any output.
 const rgb555=native(['-f','lavfi','-i','testsrc=s=16x16:r=10:d=0.2','-pix_fmt','rgb555le','-c:v','bmp','-f','image2pipe','-']);
 const scoped=judge('bmp rgb555le',native(['-f','bmp_pipe','-i','-','-f','gif','-'],new Uint8Array(rgb555.stdout)),await runEdge(new Map([['/in',new Uint8Array(rgb555.stdout)]]),['-f','bmp_pipe','-i','/in','/out.gif']),failures);
 if(scoped)counts[scoped]++;
 expect(failures.join('\n'),String(failures.length)).toBe('');
 expect(counts).toEqual({accepted:formats.length*(variants.length+4),refused:0,scoped:1});
},900000);
it('fills zero packet durations like mux.c guess_pkt_duration (one avg_frame_rate period in 1/100) for the last frame\'s delay',async()=>{
 // A coarse -enc_time_base rounds every frame duration to 0 before the muxer; Native then takes the last GCE delay from
 // av_rescale_q(1, 1/avg_frame_rate, 1/100), not from the previous pts difference.
 const root=mkdtempSync(join(tmpdir(),'edge-gif-duration-')),failures:string[]=[],counts=tally();
 try{
  const input=movingFrames('yuv420p',40,30,6,17),file=join(root,'input.raw');writeFileSync(file,input);const files=new Map([['/in',input]]);
  const before=['-f','rawvideo','-pixel_format','yuv420p','-s','40x30','-framerate','25'];
  const variants:readonly (readonly string[])[]=[
   ['-enc_time_base','1/7'],['-enc_time_base','1/3'],['-enc_time_base','1/1'],['-enc_time_base','2/9'],['-r','30','-enc_time_base','1/7'],['-r','7','-enc_time_base','1/5'],
   ['-fps_mode','cfr','-enc_time_base','1/7'],['-fps_mode','passthrough','-enc_time_base','1/7'],['-enc_time_base','1/7','-frames:v','1'],['-enc_time_base','1/7','-final_delay','9']
  ];
  for(const variant of variants){
   const label=`raw ${variant.join(' ')}`,outcome=judge(label,native([...before,'-i',file,...variant,'-f','gif','-']),await runEdge(files,[...before,'-i','/in',...variant,'/out.gif']),failures);
   if(outcome)counts[outcome]++;
  }
  // The BMP pipe carries the same clock through its encoder synchronisation.
  const bmp=new Uint8Array(native(['-f','lavfi','-i','testsrc=s=24x18:r=25:d=0.24','-c:v','bmp','-f','image2pipe','-']).stdout);
  for(const variant of [['-enc_time_base','1/7'],['-r','25','-enc_time_base','1/3']]){
   const label=`bmp ${variant.join(' ')}`,outcome=judge(label,native(['-f','bmp_pipe','-framerate','25','-i','-',...variant,'-f','gif','-'],bmp),await runEdge(new Map([['/in',bmp]]),['-f','bmp_pipe','-framerate','25','-i','/in',...variant,'/out.gif']),failures);
   if(outcome)counts[outcome]++;
  }
  expect(failures.join('\n'),String(failures.length)).toBe('');
  expect(counts).toEqual({accepted:variants.length+2,refused:0,scoped:0});
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('fails like native for rejected codecs, option values and empty streams, opening nothing',async()=>{
 const input=movingFrames('rgb24',16,12,3,5),files=new Map([['/in',input]]),root=mkdtempSync(join(tmpdir(),'edge-gif-refusal-')),failures:string[]=[],counts=tally();
 try{
  const file=join(root,'input.raw');writeFileSync(file,input);
  const cases:readonly (readonly string[])[]=[
   ['-c:v','rawvideo'],['-c:v','bmp'],['-c:v','copy'],['-vcodec','qoi'],['-gifimage','2'],['-gifimage','auto'],['-global_palette','-1'],['-gifflags','bogus'],
   ['-loop','70000'],['-loop','-2'],['-loop','abc'],['-final_delay','-2'],['-final_delay','65536'],['-frames:v','0'],['-t','0'],['-ss','5']
  ];
  for(const variant of cases){
   const before=['-f','rawvideo','-pixel_format','rgb24','-s','16x12'],label=variant.join(' ');
   const reference=native([...before,'-i',file,...variant,'-f','gif','-']),edge=await runEdge(files,[...before,'-i','/in',...variant,'/out.gif']);
   const outcome=judge(label,reference,edge,failures);if(outcome)counts[outcome]++;
   if(edge.exitCode!==0)expect(edge.opened,label).toBe(0);
  }
  // -xerror turns mux_fixup_ts's non-monotonic DTS repair (300 fps into 1/100) into EINVAL.
  const fast=judge('xerror 300fps',native(['-xerror','-f','lavfi','-i','testsrc=s=8x8:r=300:d=0.02','-f','gif','-']),await runEdge(new Map(),['-xerror','-f','lavfi','-i','testsrc=s=8x8:r=300:d=0.02','/out.gif']),failures);
  if(fast)counts[fast]++;
  expect(failures.join('\n'),String(failures.length)).toBe('');
  expect(counts).toEqual({accepted:0,refused:cases.length+1,scoped:0});
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('leaves no file where native leaves an empty one after opening the output (muxer options, codec rejection, empty stream)',async()=>{
 // Native opens the output before avformat_write_header, so muxer-option errors, the FF_OFMT_FLAG_ONLY_DEFAULT_CODECS
 // rejection and the empty-stream trailer error leave a 0-byte file; encoder-option errors fail before it opens. Here the
 // destination opens on the first byte: the exit status matches and no file is created in either case.
 const root=mkdtempSync(join(tmpdir(),'edge-gif-empty-file-'));
 try{
  writeFileSync(join(root,'in.raw'),movingFrames('rgb24',16,12,3,5));
  const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20}),frontend=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000}});
  const before=['-f','rawvideo','-pixel_format','rgb24','-s','16x12'];
  const cases:readonly (readonly [readonly string[],boolean])[]=[
   [['-loop',''],true],[['-loop','70000'],true],[['-loop','abc'],true],[['-final_delay','abc'],true],[['-final_delay','-2'],true],[['-final_delay',''],true],
   [['-c:v','rawvideo'],true],[['-c:v','bmp'],true],[['-frames:v','0'],true],[['-gifimage','2'],false],[['-gifflags','bogus'],false]
  ];
  for(const [index,[variant,nativeEmpty]] of cases.entries()){
   const label=variant.join(' '),name=`case${index}.gif`;
   const reference=spawnSync(ffmpeg,['-hide_banner','-nostdin','-v','error','-y',...before,'-i',join(root,'in.raw'),...variant,join(root,'native-'+name)]);
   expect(reference.status,label).not.toBe(0);
   expect(existsSync(join(root,'native-'+name)),label).toBe(nativeEmpty);
   if(nativeEmpty)expect(readFileSync(join(root,'native-'+name)).length,label).toBe(0);
   const result=await frontend.exec(['-y',...before,'-i','/in.raw',...variant,'/'+name]);
   expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(reference.status);
   expect(existsSync(join(root,name)),label).toBe(false);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses the unported GIF paths explicitly before any output opens',async()=>{
 const input=movingFrames('rgb24',16,12,3,5),files=new Map([['/in',input],['/in.gif',input]]);
 const before=['-f','rawvideo','-pixel_format','rgb24','-s','16x12'];
 const cases:readonly (readonly string[])[]=[
  [...before,'-i','/in','-pix_fmt','rgb24','/out.gif'],[...before,'-i','/in','-pix_fmt','+bgr8','/out.gif'],[...before,'-i','/in','-loop:v','1','/out.gif'],
  [...before,'-i','/in','-c:v','libx264','/out.gif'],[...before,'-i','/in','-c:a','pcm_s16le','/out.gif'],[...before,'-i','/in','-flags','+bitexact','/out.gif'],
  [...before,'-i','/in','/a.gif','/b.gif'],[...before,'-i','/in','-filter_complex','[0]hflip','/out.gif'],
  ['-i','/in.gif','-f','rawvideo','/out.raw'],
  ['-filter_complex','color=c=red:d=0.1','/out.gif'],[...before,'-i','/in','-c:v','gif','-f','framecrc','/out.crc'],
  [...before,'-i','/in','-c:v','gif','-f','avi','/out.avi'],['-f','s16le','-ar','8000','-ac','1','-i','/in','/out.gif']
 ];
 for(const args of cases){const edge=await runEdge(files,args);expect(edge.exitCode,args.join(' ')).not.toBe(0);expect(edge.opened,args.join(' ')).toBe(0);expect(edge.diagnostics.at(-1)?.code,args.join(' ')+JSON.stringify(edge.diagnostics)).toBe('unsupported-command');}
 // Declared gif and image2pipe -c:v gif inputs now reach the gif demuxer/decoder (tests/differential/gif-decode.test.ts):
 // rawvideo bytes without the GIF signature fail there like Native (exit status, nothing written), not as a scope refusal.
 const gifRoot=mkdtempSync(join(tmpdir(),'edge-gif-input-'));
 try{
  writeFileSync(join(gifRoot,'in'),input);
  for(const [label,inputArgs] of [['gif',['-f','gif']],['image2pipe',['-c:v','gif','-f','image2pipe']]] as const){
   const reference=native([...inputArgs,'-i',join(gifRoot,'in'),'-f','rawvideo',join(gifRoot,`${label}.raw`)]);
   const edge=await runEdge(files,[...inputArgs,'-i','/in','-f','rawvideo','/out.raw']);
   expect(reference.status,label).not.toBe(0);
   expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(reference.status);
   expect(edge.diagnostics.at(-1)?.code,label).not.toBe('unsupported-command');
   expect(edge.bytes?.length??0,label).toBe(existsSync(join(gifRoot,`${label}.raw`))?readFileSync(join(gifRoot,`${label}.raw`)).length:0);
  }
 }finally{rmSync(gifRoot,{recursive:true,force:true});}
 // palettegen on the media backend is a chain-only operator (timed backend only); paletteuse needs two inputs (tests/differential/palette.test.ts).
 for(const args of [[...before,'-i','/in','-vf','palettegen','/out.gif'],[...before,'-i','/in','-vf','paletteuse','/out.gif']]){const edge=await runEdge(files,args);expect(edge.exitCode,args.join(' ')).not.toBe(0);expect(edge.opened,args.join(' ')).toBe(0);}
 // The timed/actor backend has no GIF muxer.
 const storage=()=>({async append(){throw new Error('unused');},async read(){throw new Error('unused');},async close(){}});
 const timed=createTimedVideoBackend({storage:storage as never,limits:{numericProfile:'darwin-arm64',maxEvents:64}});
 for(const args of [[...before,'-i','/in','/out.gif'],[...before,'-i','/in','-filter_complex','[0]hflip[v]','-map','[v]','/out.gif'],[...before,'-i','/in','-f','gif','/out.bin']]){
  const edge=await runEdge(files,args,timed);expect(edge.exitCode,args.join(' ')).not.toBe(0);expect(edge.opened,args.join(' ')).toBe(0);
 }
},120000);
it('selects the gif muxer by extension or -f gif on a real filesystem and through the Node launcher like native',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-gif-files-'));
 try{
  const input=movingFrames('rgb24',32,24,4,3);writeFileSync(join(root,'in.raw'),input);
  const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20}),frontend=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000}});
  const before=['-f','rawvideo','-pixel_format','rgb24','-s','32x24','-framerate','12'];
  for(const [name,extra] of [['a.gif',[]],['B.GIF',['-loop','3']],['c.bin',['-f','gif','-gifflags','0']]] as const){
   const reference=spawnSync(ffmpeg,['-hide_banner','-nostdin','-v','error','-y',...before,'-i',join(root,'in.raw'),...extra,join(root,'native-'+name)]);expect(reference.status).toBe(0);
   const result=await frontend.exec(['-y',...before,'-i','/in.raw',...extra,'/'+name]);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
   expect(readFileSync(join(root,name)).equals(readFileSync(join(root,'native-'+name))),name).toBe(true);
  }
  // A refused GIF leaves no file behind (Native leaves an empty one).
  const refused=await frontend.exec(['-y',...before,'-i','/in.raw','-frames:v','0','/empty.gif']);expect(refused.exitCode).toBe(234);expect(existsSync(join(root,'empty.gif'))).toBe(false);
  writeFileSync(join(root,'t.ppm'),new Uint8Array(native(['-f','lavfi','-i','testsrc=s=40x30:r=10:d=0.5','-c:v','ppm','-f','image2pipe','-']).stdout));
  for(const [name,args] of [['launcher-src.gif',['-f','lavfi','-i','testsrc=s=40x30:r=8:d=0.5','-final_delay','20']],['launcher-raw.gif',[...before,'-i','/in.raw','-pix_fmt','pal8']],['launcher-ppm.gif',['-i','/t.ppm','-global_palette','0']]] as const){
   const nativeArgs=args.map(arg=>arg.startsWith('/')?join(root,arg.slice(1)):arg);
   const reference=spawnSync(ffmpeg,['-hide_banner','-nostdin','-v','error','-y',...nativeArgs,join(root,'native-'+name)]);expect(reference.status,String(reference.stderr)).toBe(0);
   const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...args,'/'+name],{encoding:'utf8',timeout:60000});
   expect(run.status,run.stderr+run.stdout).toBe(0);
   expect(readFileSync(join(root,name)).equals(readFileSync(join(root,'native-'+name))),name).toBe(true);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native low-color rawvideo outputs that the GIF conversions share: yuv2rgb tail dither columns, bgr8 to pal8 and per-stream error diffusion',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-gif-lowcolor-')),failures:string[]=[],counts=tally();
 try{
  const raw=async(label:string,before:readonly string[],input:Uint8Array,after:readonly string[])=>{
   const file=join(root,'input.raw');writeFileSync(file,input);
   const reference=native([...before,'-i',file,...after,'-f','rawvideo','-']),edge=await runEdge(new Map([['/in',input]]),[...before,'-i','/in',...after,'-f','rawvideo','/out.raw']);
   const outcome=judge(label,reference,edge,failures);if(outcome)counts[outcome]++;
  };
  // yuv2rgb.c restarts the ordered-dither column at each dst_w & 4 / & 2 tail: widths with dst_w % 8 == 6 differ from x & 7.
  for(const format of ['yuv420p','yuv422p','yuva420p'])for(const width of [6,14,22,30,8,4,7])for(const target of ['bgr8','rgb8','bgr4_byte','rgb4_byte','pal8']){
   const height=6,input=noise(pixelLayout(format,width,height).bytes*2,width*13+height);
   await raw(`${format} ${width}x${height} ${target}`,['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`],input,['-pix_fmt',target]);
  }
  // swscale writes pal8 as bgr8 indices plus the BGR8 palette: bgr8 input is copied.
  for(const [width,height] of [[30,20],[7,3]] as const)await raw(`bgr8 ${width}x${height} pal8`,['-f','rawvideo','-pixel_format','bgr8','-s',`${width}x${height}`],noise(width*height*3,width),['-pix_fmt','pal8']);
  // One output scaler per stream: error diffusion rows carry over from frame to frame for video sources, PNM and BMP pipes.
  for(const target of ['bgr8','rgb8','bgr4_byte','rgb4_byte','pal8']){
   const reference=native(['-f','lavfi','-i','testsrc=s=32x24:r=10:d=0.5','-pix_fmt',target,'-f','rawvideo','-']),edge=await runEdge(new Map(),['-f','lavfi','-i','testsrc=s=32x24:r=10:d=0.5','-pix_fmt',target,'-f','rawvideo','/out.raw']);
   const outcome=judge(`testsrc ${target}`,reference,edge,failures);if(outcome)counts[outcome]++;
   for(const [codec,pipe] of [['ppm','ppm_pipe'],['bmp','bmp_pipe']] as const){
    const encoded=new Uint8Array(native(['-f','lavfi','-i','testsrc=s=24x18:r=10:d=0.4','-c:v',codec,'-f','image2pipe','-']).stdout);
    const result=judge(`${codec} ${target}`,native(['-f',pipe,'-i','-','-pix_fmt',target,'-f','rawvideo','-'],encoded),await runEdge(new Map([['/in',encoded]]),['-f',pipe,'-i','/in','-pix_fmt',target,'-f','rawvideo','/out.raw']),failures);
    if(result)counts[result]++;
   }
  }
  expect(failures.join('\n'),String(failures.length)).toBe('');
  expect(counts).toEqual({accepted:3*7*5+2+5*3,refused:0,scoped:0});
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
