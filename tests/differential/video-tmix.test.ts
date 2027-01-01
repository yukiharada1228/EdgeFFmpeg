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
// tmix (packages/avfilter/src/video-ops/tmix.ts, video-tmix.ts) through the CLI backends against the pinned Native build.
// mix_frames slices rows only and every row is independent, so the thread count changes no byte; every Native run still
// pins one filter thread to keep the runs reproducible.
const native=resolve('.build/reference/ffmpeg');
/** testsrc (even sizes) and geq noise (odd sizes: every byte value, the clipping and rounding paths) rendered by the pinned build as rawvideo in the
 * eight-bit storage layouts, at 25, 30000/1001 and 7/3 fps, in several sizes, with 0, 1, 2, 4 and 9 frames. */
const formats=['yuv420p','gray','yuv422p','yuv444p','yuva420p','gbrp','rgb24','bgra','nv12'] as const;
const rates=['25','30000/1001','7/3'] as const;
const counts=[0,1,2,4,9] as const;
const sizes=['16x12','7x5','13x9','1x1'] as const;
const sources=sizes.flatMap(size=>formats.flatMap(format=>rates.flatMap(rate=>counts.map(frames=>({name:`${format}-${size}-${rate.replace('/','_')}-${frames}`,format,size,rate,frames})))));
let root='';const inputs=new Map<string,Buffer>();
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-tmix-'));
 for(const source of sources){
  const path=join(root,source.name);
  if(source.frames===0){writeFileSync(path,Buffer.alloc(0));inputs.set(source.name,Buffer.alloc(0));continue;}
  // Odd sizes take random noise (every byte value and every rounding branch); even sizes take testsrc.
  const lavfi=source.size==='16x12'||source.size==='1x1'?`testsrc=size=${source.size}:rate=${source.rate}`:`cellauto=size=${source.size}:rate=${source.rate}:rule=110,format=gray,geq=lum='mod(X*37+Y*91+N*53+random(0)*255\\,256)'`;
  execFileSync(native,['-v','error','-y','-f','lavfi','-i',lavfi,'-frames:v',String(source.frames),'-pix_fmt',source.format,'-f','rawvideo',path]);
  inputs.set(source.name,readFileSync(path));
 }
},300000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:64*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:60000};
async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:4096,scheduler:backend}}),budget});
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
/** The fast (equal weights) and weighted paths, scale, planes, frames=1 passthrough, long windows and tmix beside other
 * timed operators. */
export const chains=[
 'tmix','tmix=frames=3:weights=1 2 1','tmix=frames=2','tmix=frames=1','tmix=frames=4:weights=1|1|1|1','tmix=frames=5:weights=3','tmix=frames=3:weights=1 -1 3',
 'tmix=frames=3:weights=0.3 0.5 0.2','tmix=frames=3:weights=1 2 1:scale=0.5','tmix=frames=4:scale=0.25','tmix=frames=3:scale=0.3333333','tmix=frames=3:planes=1',
 'tmix=frames=3:weights=1 2 1:planes=0x6','tmix=frames=2:weights=1 0','tmix=frames=3:weights=-1 2 0.5:scale=2','tmix=frames=7:weights=1 2 3 4 5 6 7','tmix=frames=300',
 'tmix=frames=3:weights=','tmix=frames=3:weights=1 -1','tmix=4:2 1:0:13','tmix=frames=2,tmix=frames=3:weights=1 2 1','setpts=2*PTS,tmix','tmix=frames=3,fps=10',
 'trim=start_frame=1,tmix=frames=2','hflip,tmix=frames=3:weights=1 2 1,vflip','tmix=frames=3:weights=2 2 2','tmix=frames=3:weights=1e1 2.5e0 .5'
] as const;
const times:readonly (readonly [readonly string[],readonly string[]])[]=[[[],[]],[['-ss','0.1'],[]],[[],['-t','0.25']],[[],['-frames:v','3']],[[],['-r','10']],[[],['-fps_mode','vfr']],[[],['-fps_mode','passthrough']]];
const schedulers=[['activation',1],['pull',1],['producer',3],['read-frames',3],['queued',3],['scheduled',3]] as const;
const rows=chains.flatMap((chain,c)=>times.flatMap((time,t)=>[0,1].map(k=>({chain,time,source:sources[(c*11+t*7+k*131)%sources.length]!,index:(c+t+k)%3,complex:(c+k)%2===1}))));
it.each(schedulers)('matches Native tmix through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0;
 for(const [row,entry]of rows.entries()){if(row%stride)continue;checked++;await compare(entry.chain,entry.source,entry.time,entry.index,entry.complex,scheduler,failures);}
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');
 expect(checked).toBe(Math.ceil(rows.length/stride));
},3600000);
it('matches Native tmix on every source for the scoped spellings',async()=>{
 const failures:string[]=[];let checked=0;
 for(const source of sources.filter(source=>source.rate!=='7/3'))for(const [k,chain]of ['tmix=frames=3:weights=1 2 1','tmix','tmix=frames=4:weights=1 3 0.5 2:scale=0.2'].entries()){
  checked++;await compare(chain,source,[[],[]],k,false,k%2?'pull':'activation',failures);
 }
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(sources.length/3*2*3);
},1800000);
/** Native ff_filter_opt_parse whitespace, trailing separators, positional order, overrides, the numeric option forms, the
 * flags syntax of planes and the av_strtok/av_sscanf forms of weights (partial scans, separators, tokens past frames). */
export const syntax=['tmix= frames = 2 : planes = 1 ','tmix=frames=3:frames=2','tmix=planes=+2-1','tmix=planes=all','tmix=planes=none','tmix=planes=16','tmix=planes=0x1f',
 'tmix=scale=1/3','tmix=frames=max','tmix=frames=2.5','tmix=frames=2:weights=1 2 x','tmix=weights=1e5e 1 2:scale=0.001','tmix=weights=2x 1e-1y 3.','tmix=weights=+.5 -.25|1',
 'tmix=weights=||1  2||:','tmix=3:1 1 1:0.333333343','tmix=3:1 1 1:0.3333333','tmix=weights=1 2 1:weights=','tmix=frames=4:weights=0 0 0 0','tmix=frames=2:weights=1e-46 1'];
it('matches Native tmix option syntax, shorthand and last-wins overrides',async()=>{
 const failures:string[]=[];
 for(const chain of syntax)for(const [k,name]of ['yuv420p-16x12-25-9','gbrp-7x5-25-9'].entries())await compare(chain,sources.find(source=>source.name===name)!,[[],[]],k,false,k?'pull':'activation',failures);
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');
},300000);
/** Option and configuration errors with the Native status and message. */
export const errors:readonly (readonly [string,number,string])[]=[
 ['tmix=weights=1 x',234,'Invalid syntax for weights[1].'],['tmix=frames=1:weights=x',234,'Invalid syntax for weights[0].'],['tmix=weights=1.5e',234,'Invalid syntax for weights[0].'],
 ['tmix=weights=1e+',234,'Invalid syntax for weights[0].'],['tmix=weights=.',234,'Invalid syntax for weights[0].'],['tmix=weights=-',234,'Invalid syntax for weights[0].'],
 ['tmix=frames=0',222,"Error applying option 'frames' to filter 'tmix': Result too large"],['tmix=frames=1025',222,"Error applying option 'frames' to filter 'tmix': Result too large"],
 ['tmix=scale=-1',222,"Error applying option 'scale' to filter 'tmix': Result too large"],['tmix=scale=40000',222,"Error applying option 'scale' to filter 'tmix': Result too large"],
 ['tmix=scale=nan',234,"Error applying option 'scale' to filter 'tmix': Invalid argument"],['tmix=planes=3.5',222,"Error applying option 'planes' to filter 'tmix': Result too large"],
 ['tmix=planes=0x1ffffffff',222,"Error applying option 'planes' to filter 'tmix': Result too large"],['tmix=foo=1',8,"Error applying option 'foo' to filter 'tmix': Option not found"],
 ['tmix=1:2:3:4:5',234,"No option name near '5'"],['tmix=frames=bad',234,"Error applying option 'frames' to filter 'tmix': Invalid argument"]
];
it('fails invalid tmix options with the Native status and message before opening output',async()=>{
 const source=sources.find(source=>source.name==='yuv420p-16x12-25-4')!;
 for(const [chain,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const args=[...declared(source),'-i','/in',...(scheduler==='pull'?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(join(root,source.name),args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,id).toBe(status);expect(expected.stderr,id).toContain(message.replace(/^Error applying option .*: Invalid argument$/,'Invalid argument'));
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1)!.message,id).toContain(message);
 }
},180000);
it('refuses unproven tmix options, formats and paths before opening output while Native succeeds',async()=>{
 const raw=sources.find(source=>source.name==='yuv420p-16x12-25-4')!,several='tmix in graphs with several inputs, outputs, split or join filters is not implemented';
 const timed:readonly [readonly string[],string][]=[
  [['-vf','tmix=enable=gt(n\\,1)'],'tmix timeline (enable) is not implemented'],[['-vf','tmix=threads=2'],'tmix generic option threads is not implemented'],
  [['-vf','tmix=weights=0x1p3'],'tmix hexadecimal, infinite or NaN weights (0x1p3) are not implemented'],[['-vf','tmix=weights=1 inf'],'tmix hexadecimal, infinite or NaN weights (inf) are not implemented'],
  [['-vf','tmix=frames=2:weights=1 nan'],'tmix hexadecimal, infinite or NaN weights (nan) are not implemented'],[['-vf','tmix=weights=1e31'],'tmix weights beyond 1e30 in magnitude (1e31) are not implemented'],
  [['-vf',"tmix=weights=\\'1\\'"],'Quoted or escaped tmix options are not implemented'],
  [['-filter_complex','[0:v]split[a][b];[a]tmix[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several],
  [['-filter_complex','[0:v]tmix[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],several]
 ];
 for(const [options,message]of timed)for(const scheduler of ['activation','pull'] as const){
  const args=[...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`;
  const expected=reference(join(root,raw.name),args.map(arg=>arg==='/other'?join(root,'other.out'):arg));expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  const actual=await candidate(inputs.get(raw.name)!,args,scheduler);
  expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // The media backend (linear, frame-graph and replay paths) refuses tmix before reading the input.
 for(const options of [['-vf','tmix'],['-filter_complex','[0:v]tmix=frames=2[out]','-map','[out]'],['-vf','hflip,tmix=frames=1']] as const){
  const args=[...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=options.join(' '),expected=reference(join(root,raw.name),args),actual=await candidate(inputs.get(raw.name)!,args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:'tmix is implemented only on the timed video backend with declared rawvideo input'});
 }
},180000);
/** Every declared rawvideo format with frame storage: tmix keeps the input format (query_formats takes every non-paletted,
 * non-bitstream, native-endian format) and runs byte-exact on the eight-bit layouts; the 10/16-bit layouts, the padded and
 * luma-alpha layouts and pal8 are refused by name before output. */
it('negotiates the format Native picks from every rawvideo input, or refuses it by name',async()=>{
 const seen:string[]=[];
 for(const format of ['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp','rgb8','bgr8','rgb4_byte','bgr4_byte','monow','pal8','yuv420p10le','yuv422p10le','yuv444p10le','yuv420p16le','gray10le','gray16le','p010le','rgb565le','ya8','rgb0']){
  const path=join(root,`negotiation-${format}`);execFileSync(native,['-v','error','-y','-f','lavfi','-i','testsrc=size=8x6:rate=10','-frames:v','3','-pix_fmt',format,'-f','rawvideo',path]);
  const input=readFileSync(path),shown=spawnSync(native,['-hide_banner','-filter_threads','1','-f','rawvideo','-pixel_format',format,'-video_size','8x6','-framerate','10','-i',path,'-vf','tmix,showinfo','-f','null','-'],{encoding:'utf8'});
  const picked=/fmt:([a-z0-9_]+)/.exec(shown.stderr)?.[1];expect(picked,format).toBeDefined();
  for(const scheduler of ['activation','pull'] as const){
   const args=['-f','rawvideo','-pixel_format',format,'-video_size','8x6','-framerate','10','-i','/in','-vf','tmix=frames=3:weights=1 2 1','-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(path,args),actual=await candidate(input,args,scheduler),id=`${format} ${scheduler}`;
   expect(expected.status,id).toBe(0);
   if(actual.result.exitCode===0)expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
   else{expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);expect(actual.result.diagnostics.at(-1)!.message,id).toMatch(/not implemented/);}
   if(scheduler==='pull')seen.push(`${format}>${picked}${actual.result.exitCode?' refused':''}`);
  }
 }
 expect(seen).toEqual(['yuv420p>yuv420p','rgb24>rgb24','bgr24>bgr24','yuv422p>yuv422p','yuv444p>yuv444p','gray>gray','nv12>nv12','nv21>nv21','argb>argb','rgba>rgba','abgr>abgr','bgra>bgra','yuva420p>yuva420p','gbrp>gbrp',
  'rgb8>rgb8','bgr8>bgr8','rgb4_byte>rgb4_byte','bgr4_byte>bgr4_byte','monow>bgr4_byte','pal8>rgb24 refused','yuv420p10le>yuv420p10le refused','yuv422p10le>yuv422p10le refused','yuv444p10le>yuv444p10le refused',
  'yuv420p16le>yuv420p16le refused','gray10le>gray10le refused','gray16le>gray16le refused','p010le>p010le refused','rgb565le>rgb565le refused','ya8>ya8 refused','rgb0>rgb0 refused']);
},300000);
/** The timed backend writes framecrc and rawvideo; framemd5 is compared as the md5 of every rawvideo frame. */
it('matches Native framemd5 hashes of tmix outputs',async()=>{
 const md5=(bytes:Buffer,size:number)=>Array.from({length:bytes.length/size},(_,n)=>createHash('md5').update(bytes.subarray(n*size,(n+1)*size)).digest('hex'));
 for(const [name,chain]of [['yuv420p-16x12-25-9','tmix=frames=3:weights=1 2 1'],['rgb24-13x9-25-9','tmix'],['nv12-7x5-30000_1001-9','tmix=frames=5:weights=1 -2 3 0.5 1:scale=0.7']] as const){
  const source=sources.find(source=>source.name===name)!,hashes=spawnSync(native,['-v','error','-filter_threads','1',...declared(source),'-i',join(root,name),'-vf',chain,'-bitexact','-f','framemd5','-'],{encoding:'utf8'}).stdout.split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').at(-1)!.trim());
  const actual=await candidate(inputs.get(name)!,[...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','rawvideo','/out'],'pull');
  expect(actual.result.exitCode,name).toBe(0);expect(hashes.length,name).toBe(9);expect(md5(actual.bytes,actual.bytes.length/9),name).toEqual(hashes);
 }
},120000);
