import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoBackendOptions,TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
import {loadH264Corpus} from '../helpers/h264-corpus.js';
// yadif (packages/avfilter/src/video-ops/yadif.ts, video-yadif.ts) through the CLI backends against the pinned Native build.
const native=resolve('.build/reference/ffmpeg'),png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/** testsrc rendered by the pinned build as rawvideo in every eight-bit planar storage yadif takes (rgb24 negotiating gbrp; the
 * timed backend declares no yuvj rawvideo input), at 10, 30000/1001 and 7/3 fps, 16x12, 7x5 (odd chroma), 13x9 and the 3x3 minimum (2x2 chroma),
 * with 0, 1, 2 and 5 frames. */
export const formats=['yuv420p','gray','yuv422p','yuv444p','yuva420p','gbrp','rgb24'] as const;
export const rates=['10','30000/1001','7/3'] as const;
export const counts=[0,1,2,5] as const;
export const sizes=['16x12','7x5','13x9','3x3'] as const;
export const sources=sizes.flatMap(size=>formats.flatMap(format=>rates.flatMap(rate=>counts.map(frames=>({name:`${format}-${size}-${rate.replace('/','_')}-${frames}`,format,size,rate,frames})))));
/** Every mode, parity and deint spelling, positional and named, and yadif beside the other timed operators on either side. */
export const chains=[
 'yadif','yadif=','yadif=0','yadif=1','yadif=2','yadif=3','yadif=mode=send_field:parity=bff','yadif=parity=tff','yadif=parity=bff','yadif=parity=auto',
 'yadif=deint=interlaced','yadif=1:1:1','yadif=send_field_nospatial:bff:all','yadif=mode=send_frame_nospatial:deint=all','yadif=1:-1:interlaced','yadif=mode=2.5','yadif=deint=0:mode=1:parity=0',
 'yadif,yadif=1','yadif=1,yadif=1','yadif=1,fps=10','fps=5,yadif=1','setpts=2*PTS,yadif=1','yadif=1,setpts=PTS-STARTPTS','trim=start_frame=1,yadif','yadif=1,trim=end_frame=3',
 'format=yuv444p,yadif','yadif,format=gray','scale=9:7,yadif=1','reverse,yadif=1','yadif,reverse','tpad=stop=1:stop_mode=clone,yadif=1','yadif=1,select=not(mod(n\\,3))','hflip,yadif=3,vflip'
] as const;
/** Input and output time options, frame limits, output rates and every -fps_mode. */
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[
 [[],[]],[['-ss','0.1'],[]],[['-t','0.25'],[]],[[],['-ss','0.15']],[[],['-t','0.3']],[[],['-frames:v','3']],
 [[],['-r','25']],[[],['-r','7']],[[],['-fps_mode','cfr']],[[],['-fps_mode','vfr']],[[],['-fps_mode','passthrough']]
];
let root='';const inputs=new Map<string,Buffer>();
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-yadif-'));
 for(const source of sources){
  const path=join(root,source.name);
  if(source.frames===0){writeFileSync(path,Buffer.alloc(0));inputs.set(source.name,Buffer.alloc(0));continue;}
  execFileSync(native,['-v','error','-y','-f','lavfi','-i',`testsrc=size=${source.size}:rate=${source.rate}`,'-frames:v',String(source.frames),'-pix_fmt',source.format,'-f','rawvideo',path]);
  inputs.set(source.name,readFileSync(path));
 }
},180000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:30000};
async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({png:{module:png},pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:4096,scheduler:backend}}),budget});
 const result=await api.exec(args);return {result,bytes:Buffer.concat(chunks),opens,commits,reads};
}
/** Native pinned to one filter thread: yadif slices rows only, so the pin changes no byte, but keeps runs reproducible. */
function reference(path:string,args:readonly string[]){
 const out=join(root,'reference.out');rmSync(out,{force:true});
 const run=spawnSync(native,['-v','error','-y','-filter_threads','1',...args.map(arg=>arg==='/in'?path:arg==='/out'?out:arg)],{encoding:'utf8',timeout:20000,killSignal:'SIGKILL'});
 let bytes:Buffer|null=null;if(run.status===0)bytes=existsSync(out)?readFileSync(out):Buffer.alloc(0);/* an empty rawvideo output is not created */
 return {status:run.status,bytes,stderr:run.stderr};
}
const cached=new Map<string,ReturnType<typeof reference>>(),memo=(name:string,args:readonly string[])=>{const key=name+'\0'+args.join('\0');let result=cached.get(key);if(!result){result=reference(join(root,name),args);cached.set(key,result);}return result;};
const declared=(source:{format:string;size:string;rate:string})=>['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];
const outputs=[['-c:v','rawvideo','-f','framecrc'],['-c:v','rawvideo','-f','rawvideo']] as const;
/** scale to 9x7 makes every source 9x7; pad-like refusals elsewhere do not apply. Four sources per chain and time profile
 * rotate through all 336 so every format, size, rate and frame count meets every chain. */
const rows=chains.flatMap((chain,c)=>times.flatMap((time,t)=>[0,1,2,3].map(k=>({chain,time,source:sources[(c*7+t*5+k*97)%sources.length]!,index:(c+t+k)%2,complex:(c+k)%2===1}))));
async function compare(row:{chain:string;time:readonly [readonly string[],readonly string[]];source:{name:string;format:string;size:string;rate:string};index:number;complex:boolean},scheduler:TimedVideoScheduler,failures:string[]){
 const {chain,time:[before,after],source,index,complex}=row,filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
 const args=['-cpuflags','0',...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...outputs[index]!,'/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${source.name} ${args.join(' ')}`;
 if(expected.status!==0){failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);return;}
 if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);return;}
 if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===0?'utf8':'hex').slice(0,900)}\n--\n${actual.bytes.toString(index===0?'utf8':'hex').slice(0,900)}`);
}
const schedulers=[['activation',1],['pull',1],['producer',4],['read-frames',4],['queued',4],['scheduled',4]] as const;
it.each(schedulers)('matches Native yadif through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0;
 for(const [row,entry]of rows.entries()){if(row%stride)continue;checked++;await compare(entry,scheduler,failures);}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(checked).toBe(Math.ceil(rows.length/stride));
},3600000);
/** Every format, size and frame count with the four scoped spellings, framecrc and rawvideo. */
it('matches Native yadif on every source for the scoped spellings',async()=>{
 const failures:string[]=[];let checked=0;
 for(const source of sources.filter(source=>source.rate!=='7/3'))for(const [k,chain]of ['yadif','yadif=1','yadif=mode=send_field:parity=bff','yadif=deint=interlaced'].entries()){
  checked++;await compare({chain,time:[[],[]],source,index:k%2,complex:false},k%2?'pull':'activation',failures);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(896);
},1200000);
/** Native ff_filter_opt_parse whitespace, trailing separators, positional order, overrides and the numeric option forms. */
export const syntax=['yadif=1:','yadif = mode = 1 : parity = bff ','yadif=mode=1:mode=0','yadif=mode=default:parity=max:deint=min','yadif=mode=max:parity=min',
 'yadif=mode=none:deint=none','yadif=mode=2.6:parity=0.5','yadif=mode=1e0:deint=+1','yadif=mode=-0:parity=-0.6','yadif=deint=interlaced:mode=send_field','yadif=deint=all','yadif=2:bff:interlaced'];
it('matches Native yadif option syntax, shorthand and last-wins overrides',async()=>{
 const source=sources.find(source=>source.name==='yuv420p-16x12-10-5')!;
 for(const chain of syntax)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
 }
},180000);
/** Option and configuration errors with the Native status and message. */
export const errors:readonly (readonly [string,number,string])[]=[
 ['yadif=1:0:1:4',234,"No option name near '4'"],
 ['yadif=parity=1:0',234,"No option name near '0'"],
 ['yadif=foo=1',8,"Error applying option 'foo' to filter 'yadif': Option not found"],
 ['yadif=mode=4',222,"Error applying option 'mode' to filter 'yadif': Result too large"],
 ['yadif=mode=-0.5',222,"Error applying option 'mode' to filter 'yadif': Result too large"],
 ['yadif=mode=3.4:parity=0.5',222,"Error applying option 'mode' to filter 'yadif': Result too large"],
 ['yadif=all',222,"Error applying option 'mode' to filter 'yadif': Result too large"],
 ['yadif=mode=3.6',222,"Error applying option 'mode' to filter 'yadif': Result too large"],
 ['yadif=parity=-2',222,"Error applying option 'parity' to filter 'yadif': Result too large"],
 ['yadif=parity=inf',222,"Error applying option 'parity' to filter 'yadif': Result too large"],
 ['yadif=deint=1.5',222,"Error applying option 'deint' to filter 'yadif': Result too large"],
 ['yadif=deint=all:mode=send_fields',234,"Error applying option 'mode' to filter 'yadif': Invalid argument"],
 ['yadif=mode=bad',234,"Error applying option 'mode' to filter 'yadif': Invalid argument"],
 ['yadif=mode=',234,"Error applying option 'mode' to filter 'yadif': Invalid argument"],
 ['yadif=parity=nan',234,"Error applying option 'parity' to filter 'yadif': Invalid argument"],
 ['yadif=tff',234,"Error applying option 'mode' to filter 'yadif': Invalid argument"]
];
it('fails invalid yadif options with the Native status and message before opening output',async()=>{
 for(const name of ['yuv420p-16x12-10-5','gray-7x5-7_3-0'])for(const [chain,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const source=sources.find(source=>source.name===name)!,complex=scheduler==='pull',args=['-cpuflags','0',...declared(source),'-i','/in',...(complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${name} ${scheduler} ${chain}`;
  expect(expected.status,id).toBe(status);expect(expected.stderr,id).toContain(message);
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message});
 }
},180000);
it('fails inputs of less than 3 columns or lines like Native',async()=>{
 for(const [size,format] of [['2x12','yuv420p'],['16x2','gray'],['1x1','gbrp']] as const){
  const path=join(root,`small-${size}`);execFileSync(native,['-v','error','-y','-f','lavfi','-i',`testsrc=size=${size}:rate=10`,'-frames:v','2','-pix_fmt',format,'-f','rawvideo',path]);
  const input=readFileSync(path);
  for(const scheduler of ['activation','pull'] as const){
   const args=['-cpuflags','0','-f','rawvideo','-pixel_format',format,'-video_size',size,'-framerate','10','-i','/in','-vf','yadif=1','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(path,args),actual=await candidate(input,args,scheduler),id=`${size} ${scheduler}`;
   expect(expected.status,id).toBe(234);expect(expected.stderr,id).toContain('Video of less than 3 columns or lines is not supported');
   expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(234);expect(actual.commits,id).toBe(0);
   expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message:'Video of less than 3 columns or lines is not supported'});
  }
 }
},120000);
it('refuses unproven yadif options and paths before opening output while Native succeeds',async()=>{
 const raw=sources.find(source=>source.name==='yuv420p-16x12-10-5')!;
 const several='yadif in graphs with several inputs, outputs, split or join filters is not implemented';
 const timed:readonly [readonly string[],string][]=[
  [['-vf','yadif=enable=gt(n\\,1)'],'yadif timeline (enable) is not implemented'],
  [['-vf','yadif=threads=2'],'yadif generic option threads is not implemented'],
  [['-vf','yadif=mode=send_field+1'],'Only numeric or named yadif mode values are implemented'],
  [['-vf',"yadif=\\'1\\'"],'Quoted or escaped yadif options are not implemented'],
  [['-filter_complex','[0:v]split[a][b];[a]yadif[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several],
  [['-filter_complex','[0:v]yadif[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],several]
 ];
 for(const [options,message]of timed)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`;
  const expected=reference(join(root,raw.name),args.map(arg=>arg==='/other'?join(root,'other.out'):arg));expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  const actual=await candidate(inputs.get(raw.name)!,args,scheduler);
  expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // The media backend (linear, frame-graph and replay paths, and every decoded input such as H.264) refuses yadif.
 for(const options of [['-vf','yadif'],['-filter_complex','[0:v]yadif=1[out]','-map','[out]'],['-vf','hflip,yadif=deint=interlaced']] as const){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=options.join(' '),expected=reference(join(root,raw.name),args),actual=await candidate(inputs.get(raw.name)!,args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:'yadif is implemented only on the timed video backend with declared rawvideo input'});
 }
 // -top flags the rawvideo frames interlaced (with a field order), which parity=auto and deint=interlaced read: the timed
 // backend does not accept it, so no frame reaching yadif is ever flagged interlaced there.
 for(const chain of ['yadif','yadif=deint=interlaced'])for(const top of ['0','1']){
  const args=['-cpuflags','0',...declared(raw),'-top',top,'-i','/in','-vf',chain,'-c:v','rawvideo','-f','framecrc','/out'],id=`-top ${top} ${chain}`,expected=reference(join(root,raw.name),args);
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  for(const scheduler of ['activation','pull'] as const){
   const actual=await candidate(inputs.get(raw.name)!,args,scheduler);
   expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
   expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message:'Unsupported option: -top'});
  }
 }
 // An H.264 elementary stream (progressive frames Native deinterlaces) is refused before it is read.
 const h264=Buffer.concat(loadH264Corpus().find(row=>row.id==='poc-0')!.packets.map(packet=>Buffer.from(packet,'base64'))),h264Path=join(root,'poc-0.h264');writeFileSync(h264Path,h264);
 for(const chain of ['yadif','yadif=1','yadif=mode=send_field:parity=bff','yadif=deint=interlaced']){
  const args=['-cpuflags','0','-f','h264','-i','/in','-vf',chain,'-c:v','rawvideo','-f','framecrc','/out'],expected=reference(h264Path,args),actual=await candidate(h264,args,'media');
  expect(expected.status,`${chain}: ${expected.stderr}`).toBe(0);expect(expected.bytes!.toString().split('\n').filter(line=>/^0,/.test(line)).length,chain).toBeGreaterThan(0);
  expect(actual.result.exitCode,chain).toBe(1);expect([actual.opens,actual.reads],chain).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),chain).toEqual({code:'unsupported-filter',message:'yadif is implemented only on the timed video backend with declared rawvideo input'});
 }
},180000);
/** Every declared rawvideo format of the executable table: yadif runs byte-exact where Native negotiates a storage here and is
 * refused by name, before output, where Native picks gbrap (the packed RGB formats with alpha). */
it('negotiates the format Native picks from every executable rawvideo input, or refuses it by name',async()=>{
 const refused:string[]=[];
 for(const format of ['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp']){
  const path=join(root,`negotiation-${format}`);execFileSync(native,['-v','error','-y','-f','lavfi','-i','testsrc=size=8x6:rate=10','-frames:v','3','-pix_fmt',format,'-f','rawvideo',path]);
  const input=readFileSync(path),shown=spawnSync(native,['-hide_banner','-filter_threads','1','-f','rawvideo','-pixel_format',format,'-video_size','8x6','-framerate','10','-i',path,'-vf','yadif=1,showinfo','-f','null','-'],{encoding:'utf8'});
  const picked=/fmt:([a-z0-9]+)/.exec(shown.stderr)?.[1];expect(picked,format).toBeDefined();
  for(const scheduler of ['activation','pull'] as const){
   const args=['-cpuflags','0','-f','rawvideo','-pixel_format',format,'-video_size','8x6','-framerate','10','-i','/in','-vf','yadif=1','-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(path,args),actual=await candidate(input,args,scheduler),id=`${format} ${scheduler}`;
   expect(expected.status,id).toBe(0);
   if(picked==='gbrap'){
    if(scheduler==='activation')refused.push(format);
    expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
    expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:'yadif in pixel format gbrap is not implemented'});
   }else{expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());}
  }
 }
 expect(refused).toEqual(['argb','rgba','abgr','bgra']);
},180000);
