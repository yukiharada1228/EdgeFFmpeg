import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoBackendOptions,TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// framerate (packages/avfilter/src/video-ops/framerate.ts, video-framerate.ts) through the CLI backends against the pinned
// Native build. filter_slice splits the rows of every plane into slices that together cover [0, height), so the thread
// count changes no byte; every Native run still pins one filter thread to keep the runs reproducible.
const native=resolve('.build/reference/ffmpeg');
/** Sources rendered by the pinned build as rawvideo in layouts framerate negotiates to an eight-bit storage here (rgb24,
 * gbrp and bgra convert to yuv444p, nv12 and yuva420p to yuv420p), at 25, 30000/1001 and 7/3 fps, with 0, 1, 2, 4 and 9
 * frames: slowly changing testsrc (blends), testsrc inverted from frame 3 on (a scene change, then ordinary scores
 * against the new prev_mafd) and per-frame noise (scores above the default scene level). */
const formats=['yuv420p','yuv422p','yuv444p','rgb24','gbrp','bgra','nv12','yuva420p'] as const;
const rates=['25','30000/1001','7/3'] as const;
const counts=[0,1,2,4,9] as const;
const sizes=['16x12','7x6','13x10','2x2'] as const;
const sources=sizes.flatMap(size=>formats.flatMap(format=>rates.flatMap(rate=>counts.map(frames=>({name:`${format}-${size}-${rate.replace('/','_')}-${frames}`,format,size,rate,frames})))));
const pattern=(size:string,rate:string)=>size==='7x6'?`testsrc=size=${size}:rate=${rate},format=yuv444p,geq=lum='if(gte(N\\,3)\\,255-lum(X\\,Y)\\,lum(X\\,Y))':cb='cb(X\\,Y)':cr='cr(X\\,Y)'`
 :size==='13x10'?`testsrc=size=${size}:rate=${rate},format=yuv444p,geq=lum='mod(X*37+Y*91+N*53+random(0)*255\\,256)':cb='mod(X*11+N*29\\,256)':cr='mod(Y*13+N*7\\,256)'`:`testsrc=size=${size}:rate=${rate}`;
let root='';const inputs=new Map<string,Buffer>();
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-framerate-'));
 for(const source of sources){
  const path=join(root,source.name);
  if(source.frames===0){writeFileSync(path,Buffer.alloc(0));inputs.set(source.name,Buffer.alloc(0));continue;}
  execFileSync(native,['-v','error','-y','-f','lavfi','-i',pattern(source.size,source.rate),'-frames:v',String(source.frames),'-pix_fmt',source.format,'-f','rawvideo',path]);
  inputs.set(source.name,readFileSync(path));
 }
},300000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:64*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:60000};
async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:8192,scheduler:backend}}),budget});
 const result=await api.exec(args);return {result,bytes:Buffer.concat(chunks),opens,commits,reads};
}
function reference(path:string,args:readonly string[]){
 const out=join(root,'reference.out');rmSync(out,{force:true});
 const run=spawnSync(native,['-v','error','-y','-filter_threads','1',...args.map(arg=>arg==='/in'?path:arg==='/out'?out:arg)],{encoding:'utf8',timeout:30000,killSignal:'SIGKILL'});
 let bytes:Buffer|null=null;if(run.status===0)bytes=existsSync(out)?readFileSync(out):Buffer.alloc(0);
 return {status:run.status,bytes,stderr:run.stderr};
}
const declared=(source:{format:string;size:string;rate:string})=>['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];
const outputs=[['-c:v','rawvideo','-f','framecrc'],['-c:v','rawvideo','-f','rawvideo'],['-c:v','rawvideo','-enc_time_base','filter','-f','framecrc']] as const;
type Source=typeof sources[number];
async function compare(chain:string,source:Source,time:readonly [readonly string[],readonly string[]],index:number,complex:boolean,scheduler:TimedVideoScheduler,failures:string[]){
 const [before,after]=time,filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
 const args=[...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...outputs[index]!,'/out'],expected=reference(join(root,source.name),args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${source.name} ${args.join(' ')}`;
 if(expected.status!==0){failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);return;}
 if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);return;}
 if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===1?'hex':'utf8').slice(0,900)}\n--\n${actual.bytes.toString(index===1?'hex':'utf8').slice(0,900)}`);
}
/** Up and down conversion at integral, NTSC and fractional rates, the interpolation window, scene detection on and off,
 * scene levels, discontinuous and repeated timestamps, and framerate beside other timed operators. */
export const chains=[
 'framerate','framerate=fps=60','framerate=fps=24:scene=0','framerate=fps=10','framerate=fps=30000/1001','framerate=fps=ntsc-film','framerate=fps=7/3',
 'framerate=fps=100:interp_start=0:interp_end=255','framerate=fps=50:interp_start=64:interp_end=192','framerate=fps=60:flags=0','framerate=fps=60:scene=100',
 'framerate=fps=60:scene=2.5','framerate=fps=13:flags=scd','framerate=60:101:200:50:-scd','framerate=fps=1','framerate=fps=1000','framerate=fps=29.97',
 'setpts=2*PTS,framerate=fps=25','setpts=trunc(N/2),framerate=fps=40','setpts=mod(N\\,3)*4,framerate=fps=60','setpts=PTS+7,framerate=fps=33',
 'framerate=fps=50,tmix=frames=2','framerate=fps=25,fps=10','trim=start_frame=1,framerate=fps=40','hflip,framerate=fps=45,vflip','framerate=fps=20,framerate=fps=50',
 'framerate=fps=75:interp_start=200:interp_end=10','framerate=fps=30:scene=8.2:flags=+scd-scd+scd'
] as const;
/** -enc_time_base filter is not combined with -r: an output rate in the inexact time base of a fractional fps makes Native duplicate millions of frames. */
const times:readonly (readonly [readonly string[],readonly string[]])[]=[[[],[]],[['-ss','0.1'],[]],[[],['-t','0.25']],[[],['-frames:v','3']],[[],['-r','10']],[[],['-fps_mode','vfr']],[[],['-fps_mode','passthrough']]];
const schedulers=[['activation',1],['pull',1],['producer',3],['read-frames',3],['queued',3],['scheduled',3]] as const;
const rows=chains.flatMap((chain,c)=>times.flatMap((time,t)=>[0,1].map(k=>({chain,time,source:sources[(c*11+t*7+k*131)%sources.length]!,index:(c+t+k)%3===2&&time[1].includes('-r')?0:(c+t+k)%3,complex:(c+k)%2===1}))));
it.each(schedulers)('matches Native framerate through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0;
 for(const [row,entry]of rows.entries()){if(row%stride)continue;checked++;await compare(entry.chain,entry.source,entry.time,entry.index,entry.complex,scheduler,failures);}
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');
 expect(checked).toBe(Math.ceil(rows.length/stride));
},3600000);
it('matches Native framerate on every source for the scoped spellings',async()=>{
 const failures:string[]=[];let checked=0;
 for(const source of sources.filter(source=>source.rate!=='7/3'))for(const [k,chain]of ['framerate=fps=60','framerate=fps=24:scene=0','framerate'].entries()){
  checked++;await compare(chain,source,[[],[]],k,false,k%2?'pull':'activation',failures);
 }
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(sources.length/3*2*3);
},1800000);
/** Native ff_filter_opt_parse whitespace, positional order, overrides, the video rate abbreviations and expressions, and the
 * flags syntax (constants, +/- terms, numbers without their own range check). */
export const syntax=['framerate= fps = 60 : scene = 20 ','framerate=fps=30:fps=60','framerate=fps=pal','framerate=fps=ntsc','framerate=fps=film','framerate=fps=24000/1001','framerate=30:1',
 'framerate=fps=2*20','framerate=flags=+scd+2','framerate=flags=scene_change_detect','framerate=flags=0x10','framerate=flags=-scd','framerate=flags=scd-scd','framerate=scene=max',
 'framerate=interp_start=default:interp_end=min','framerate=interp_start=2.5:interp_end=250.5','framerate=fps=45:scene=0.001','framerate=fps=45:scene=none'];
it('matches Native framerate option syntax, shorthand and last-wins overrides',async()=>{
 const failures:string[]=[];
 for(const chain of syntax)for(const [k,name]of ['yuv420p-16x12-25-9','yuv444p-7x6-25-9'].entries())await compare(chain,sources.find(source=>source.name===name)!,[[],[]],k,false,k?'pull':'activation',failures);
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');
},300000);
/** Option and configuration errors with the Native status and message. */
export const errors:readonly (readonly [string,number,string])[]=[
 ['framerate=fps=0',234,'Unable to parse "fps" option value "0" as video rate'],['framerate=fps=abc',234,'Unable to parse "fps" option value "abc" as video rate'],
 ['framerate=fps=1/0',234,'Unable to parse "fps" option value "1/0" as video rate'],['framerate=fps=-5',234,'Unable to parse "fps" option value "-5" as video rate'],
 ['framerate=enable=1',176,"Timeline ('enable' option) not supported with filter 'framerate'"],['framerate=flags=3.5',222,"Error applying option 'flags' to filter 'framerate': Result too large"],
 ['framerate=scene=101',222,"Error applying option 'scene' to filter 'framerate': Result too large"],['framerate=scene=-1',222,"Error applying option 'scene' to filter 'framerate': Result too large"],
 ['framerate=scene=nan',234,'Unable to parse "scene" option value "nan"'],['framerate=interp_start=256',222,"Error applying option 'interp_start' to filter 'framerate': Result too large"],
 ['framerate=interp_end=-1',222,"Error applying option 'interp_end' to filter 'framerate': Result too large"],['framerate=flags=bad',234,'Unable to parse "flags" option value "bad"'],
 ['framerate=foo=1',8,"Error applying option 'foo' to filter 'framerate': Option not found"],['framerate=1:2:3:4:5:6',234,"No option name near '6'"]
];
it('fails invalid framerate options with the Native status and message before opening output',async()=>{
 const source=sources.find(source=>source.name==='yuv420p-16x12-25-4')!;
 for(const [chain,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const args=[...declared(source),'-i','/in',...(scheduler==='pull'?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(join(root,source.name),args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,id).toBe(status);expect(expected.stderr,id).toContain(message);
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1)!.message,id).toContain(message);
 }
},180000);
it('refuses unproven framerate options, shapes and paths before opening output while Native succeeds',async()=>{
 const raw=sources.find(source=>source.name==='yuv420p-16x12-25-4')!,several='framerate in graphs with several inputs, outputs, split or join filters is not implemented';
 const timed:readonly [readonly string[],string][]=[
  [['-vf','framerate=threads=2'],'framerate generic option threads is not implemented'],[['-vf',"framerate=fps=\\'25\\'"],'Quoted or escaped framerate options are not implemented'],
  [['-filter_complex','[0:v]split[a][b];[a]framerate[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several],
  [['-filter_complex','[0:v]framerate=fps=25[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],several]
 ];
 for(const [options,message]of timed)for(const scheduler of ['activation','pull'] as const){
  const args=[...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`;
  const expected=reference(join(root,raw.name),args.map(arg=>arg==='/other'?join(root,'other.out'):arg));expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  const actual=await candidate(inputs.get(raw.name)!,args,scheduler);
  expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // 4:2:0 at an odd height: filter_slice blends chroma rows [0, h >> 1), so Native leaves the last chroma row of every blended
 // frame as uninitialised pool memory (zeros from a fresh allocation here, earlier frame data once buffers recycle).
 for(const [format,size]of [['yuv420p','8x7'],['nv12','5x3']] as const){
  const path=join(root,`odd-${format}`);execFileSync(native,['-v','error','-y','-f','lavfi','-i',`testsrc=size=${size}:rate=10`,'-frames:v','4','-pix_fmt',format,'-f','rawvideo',path]);
  for(const scheduler of ['activation','pull'] as const){
   const args=['-f','rawvideo','-pixel_format',format,'-video_size',size,'-framerate','10','-i','/in','-vf','framerate=fps=25','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(path,args),actual=await candidate(readFileSync(path),args,scheduler),id=`${format} ${size} ${scheduler}`;
   expect(expected.status,id).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
   expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:`framerate of yuv420p frames with an odd height (${size}) is not implemented: Native leaves the last chroma row of blended frames uninitialised`});
  }
 }
 // The media backend (linear, frame-graph and replay paths) refuses framerate before reading the input.
 for(const options of [['-vf','framerate'],['-filter_complex','[0:v]framerate=fps=60[out]','-map','[out]'],['-vf','hflip,framerate=fps=24:scene=0']] as const){
  const args=[...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=options.join(' '),expected=reference(join(root,raw.name),args),actual=await candidate(inputs.get(raw.name)!,args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:'framerate is implemented only on the timed video backend with declared rawvideo input'});
 }
},180000);
/** Every declared rawvideo format with frame storage: framerate runs byte-exact where Native negotiates an eight-bit 4:2:0,
 * 4:2:2 or 4:4:4 layout and is refused by name, before output, where it negotiates yuvj444p from gray (no gray to yuvj
 * conversion here) or a 9-12 bit layout. */
it('negotiates the format Native picks from every rawvideo input, or refuses it by name',async()=>{
 const seen:string[]=[];
 for(const format of ['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp','rgb8','bgr4_byte','monow','yuv420p10le','yuv422p10le','yuv444p10le','yuv420p16le','gray10le','gray16le','p010le','rgb565le','ya8']){
  const path=join(root,`negotiation-${format}`);execFileSync(native,['-v','error','-y','-f','lavfi','-i','testsrc=size=8x6:rate=10','-frames:v','3','-pix_fmt',format,'-f','rawvideo',path]);
  const input=readFileSync(path),shown=spawnSync(native,['-hide_banner','-filter_threads','1','-f','rawvideo','-pixel_format',format,'-video_size','8x6','-framerate','10','-i',path,'-vf','framerate,showinfo','-f','null','-'],{encoding:'utf8'});
  const picked=/fmt:([a-z0-9_]+)/.exec(shown.stderr)?.[1];expect(picked,format).toBeDefined();
  for(const scheduler of ['activation','pull'] as const){
   const args=['-f','rawvideo','-pixel_format',format,'-video_size','8x6','-framerate','10','-i','/in','-vf','framerate=fps=25','-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(path,args),actual=await candidate(input,args,scheduler),id=`${format} ${scheduler}`;
   expect(expected.status,id).toBe(0);
   if(actual.result.exitCode===0)expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
   else{expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);expect(actual.result.diagnostics.at(-1)!.message,id).toMatch(/not implemented/);}
   if(scheduler==='pull')seen.push(`${format}>${picked}${actual.result.exitCode?' refused':''}`);
  }
 }
 expect(seen).toEqual(['yuv420p>yuv420p','rgb24>yuv444p','bgr24>yuv444p','yuv422p>yuv422p','yuv444p>yuv444p','gray>yuvj444p refused','nv12>yuv420p','nv21>yuv420p','argb>yuv444p','rgba>yuv444p','abgr>yuv444p',
  'bgra>yuv444p','yuva420p>yuv420p','gbrp>yuv444p','rgb8>yuv444p','bgr4_byte>yuv444p','monow>yuvj444p refused','yuv420p10le>yuv420p10le refused','yuv422p10le>yuv422p10le refused',
  'yuv444p10le>yuv444p10le refused','yuv420p16le>yuv420p12le refused','gray10le>yuv444p10le refused','gray16le>yuv444p12le refused','p010le>yuv420p10le refused','rgb565le>yuv444p','ya8>yuvj444p refused']);
},300000);
/** The timed backend writes framecrc and rawvideo; framemd5 is compared as the md5 of every rawvideo frame. */
it('matches Native framemd5 hashes of framerate outputs',async()=>{
 const md5=(bytes:Buffer,size:number)=>Array.from({length:bytes.length/size},(_,n)=>createHash('md5').update(bytes.subarray(n*size,(n+1)*size)).digest('hex'));
 for(const [name,chain,size]of [['yuv420p-16x12-25-9','framerate=fps=60',288],['yuv444p-7x6-25-9','framerate=fps=24:scene=0',126],['nv12-13x10-30000_1001-9','framerate',200]] as const){
  const source=sources.find(source=>source.name===name)!,hashes=spawnSync(native,['-v','error','-filter_threads','1',...declared(source),'-i',join(root,name),'-vf',chain,'-bitexact','-f','framemd5','-'],{encoding:'utf8'}).stdout.split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').at(-1)!.trim());
  const actual=await candidate(inputs.get(name)!,[...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','rawvideo','/out'],'pull');
  expect(actual.result.exitCode,name).toBe(0);expect(hashes.length,name).toBeGreaterThan(8);expect(md5(actual.bytes,size),name).toEqual(hashes);
 }
},120000);
