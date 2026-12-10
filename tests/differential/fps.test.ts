import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoBackendOptions,TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// Video fps (packages/avfilter/src/video-ops/fps.ts) through the CLI backends against the pinned Native build.
const native=resolve('.build/reference/ffmpeg'),png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/** gray, yuv420p and rgb24 at 25, 30000/1001 and 7/3 fps, with 0, 1, 2 and 12 frames. */
export const formats=['gray','yuv420p','rgb24'] as const;
export const rates=['25','30000/1001','7/3'] as const;
export const counts=[0,1,2,12] as const;
export const sources=formats.flatMap(format=>rates.flatMap(rate=>counts.map(frames=>({name:`${format}-${rate.replace('/','_')}-${frames}`,format,size:'8x6',rate,frames}))));
/** Target rates (decimation, duplication, NTSC, source_fps), every rounding, both eof actions, start_time, and fps between
 * setpts, trim and select neighbours and before scale, pad and fade, including after a stripped (1/0) input frame rate. */
export const chains=[
 'fps=1','fps=10','fps=24','fps=50','fps=30000/1001','fps=ntsc','fps=source_fps*2','fps=fps=12:round=zero','fps=fps=12:round=inf','fps=fps=12:round=down','fps=fps=12:round=up','fps=fps=12:round=near',
 'fps=10:eof_action=pass','fps=10:eof_action=round','fps=7:round=up:eof_action=pass','fps=pal/2:start_time=0.1','fps=24:start_time=0.05:round=down','fps=film:round=4',
 'setpts=2*PTS,fps=10','setpts=0.5*PTS,fps=24','trim=start_frame=2,fps=10','fps=50,trim=start_frame=3:end_frame=9','select=not(mod(n\\,3)),fps=12','fps=30,select=not(mod(n\\,2))',
 'fps=12,scale=4:4','fps=50,pad=iw+2:ih+2:1:1','fps=10,fade=in:0:3','fps=source_fps/2,fps=source_fps*3',
 'setpts=PTS:strip_fps=1,fps=10','setpts=PTS:strip_fps=1,fps=10:start_time=0'
] as const;
/** Input and output time options, frame limits, output rates and every -fps_mode. */
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[
 [[],[]],[['-ss','0.1'],[]],[['-t','0.3'],[]],[['-to','0.25'],[]],[[],['-ss','0.1']],[[],['-t','0.3']],[[],['-to','0.2']],[[],['-frames:v','3']],
 [[],['-r','30']],[[],['-r','7']],[[],['-fps_mode','auto']],[[],['-fps_mode','cfr']],[[],['-fps_mode','vfr']],[[],['-fps_mode','passthrough']],[[],['-r','15','-fps_mode','cfr']]
];
let root='';const inputs=new Map<string,Buffer>();
function pattern(format:string,width:number,height:number,frames:number):Buffer{const bytes=pixelLayout(format,width,height).bytes,out=Buffer.alloc(bytes*frames);for(let i=0;i<out.length;i++)out[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;return out;}
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-fps-'));
 for(const source of sources){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pattern(source.format,width,height,source.frames);writeFileSync(join(root,source.name),bytes);inputs.set(source.name,bytes);}
},60000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:30000};
async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  // The pull executor's spools count every event of a stream; upsampling 7/3 fps to 50 fps produces a few hundred.
  backend:backend==='media'?createMediaBackend({png:{module:png},pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:4096,scheduler:backend}}),budget});
 const result=await api.exec(args);return {result,bytes:Buffer.concat(chunks),opens,commits,reads};
}
function reference(name:string,args:readonly string[]){
 const out=join(root,'reference.out');rmSync(out,{force:true});
 const run=spawnSync(native,['-v','error','-y',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?out:arg)],{encoding:'utf8',timeout:10000});
 let bytes:Buffer|null=null;if(run.status===0)try{bytes=readFileSync(out);}catch{bytes=Buffer.alloc(0);/* an empty rawvideo output is not created */}
 return {status:run.status,bytes,stderr:run.stderr};
}
/** Native results are shared by the scheduler runs of the same command. */
const cached=new Map<string,ReturnType<typeof reference>>(),memo=(name:string,args:readonly string[])=>{const key=name+'\0'+args.join('\0');let result=cached.get(key);if(!result){result=reference(name,args);cached.set(key,result);}return result;};
const declared=(source:{format:string;size:string;rate:string})=>['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];
const outputs=[['-c:v','rawvideo','-f','framecrc'],['-c:v','rawvideo','-f','rawvideo']] as const;
/** Four sources per chain and time profile, rotating through all 36 so every format, rate and frame count meets every chain. */
const rows=chains.flatMap((chain,c)=>times.flatMap((time,t)=>[0,1,2,3].map(k=>({chain,time,source:sources[(c*7+t*5+k*9)%sources.length]!,index:(c+t+k)%2,complex:(c+k)%2===1}))));
const schedulers=[['activation',1],['pull',1],['producer',4],['read-frames',4],['queued',4],['scheduled',4]] as const;
it.each(schedulers)('matches Native fps through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0;
 for(const [row,{chain,time:[before,after],source,index,complex}]of rows.entries()){
  if(row%stride)continue;
  const filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
  const args=['-cpuflags','0',...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...outputs[index]!,'/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${source.name} ${args.join(' ')}`;
  checked++;
  if(expected.status!==0){failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);continue;}
  if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
  if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===0?'utf8':'hex').slice(0,900)}\n--\n${actual.bytes.toString(index===0?'utf8':'hex').slice(0,900)}`);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(checked).toBe(Math.ceil(rows.length/stride));
},3600000);
/** Native ff_filter_opt_parse whitespace, trailing separators, shorthand, overrides and the numeric option forms. */
export const syntax=['fps','fps=','fps=10:','fps = 12 : start_time = 0 : round = up','fps=fps=10:fps=15','fps=24:0.1:down:pass','fps=10:round=2.5','fps=10:round=0.4','fps=10:round=max',
 'fps=10:round=min','fps=10:round=default','fps=10:round=none','fps=10:eof_action=1','fps=10:eof_action=0.4','fps=10:start_time=default','fps=10:start_time=max','fps=10:start_time=none',
 'fps=10:start_time=1e-7','fps=2*ntsc_film','fps=(pal+film)/2','fps=-(-25)','fps=PI*4','fps=25.','fps=.5e2','fps=1e1+2'];
it('matches Native fps option syntax, shorthand and last-wins overrides',async()=>{
 const source=sources.find(source=>source.name==='yuv420p-25-12')!;
 for(const chain of syntax)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
 }
},180000);
/** Option and configuration errors with the Native status and message. */
export const errors:readonly (readonly [string,number,string])[]=[
 ['fps=foo=1',8,"Error applying option 'foo' to filter 'fps': Option not found"],
 ['fps=10:bogus=2',8,"Error applying option 'bogus' to filter 'fps': Option not found"],
 ['fps=10:round=6',222,"Error applying option 'round' to filter 'fps': Result too large"],
 ['fps=10:round=-1',222,"Error applying option 'round' to filter 'fps': Result too large"],
 ['fps=10:round=5.6',222,"Error applying option 'round' to filter 'fps': Result too large"],
 ['fps=10:round=all',222,"Error applying option 'round' to filter 'fps': Result too large"],
 ['fps=10:round=INF',222,"Error applying option 'round' to filter 'fps': Result too large"],
 ['fps=10:eof_action=2',222,"Error applying option 'eof_action' to filter 'fps': Result too large"],
 ['fps=1:2:3:4',222,"Error applying option 'eof_action' to filter 'fps': Result too large"],
 ['fps=10:start_time=1e400',222,"Error applying option 'start_time' to filter 'fps': Result too large"],
 ['fps=10:start_time=inf',222,"Error applying option 'start_time' to filter 'fps': Result too large"],
 ['fps=10:start_time=-infinity',222,"Error applying option 'start_time' to filter 'fps': Result too large"],
 ['fps=10:round=bad',234,"Error applying option 'round' to filter 'fps': Invalid argument"],
 ['fps=10:round=',234,"Error applying option 'round' to filter 'fps': Invalid argument"],
 ['fps=10:round=constructor',234,"Error applying option 'round' to filter 'fps': Invalid argument"],
 ['fps=10:round=nan',234,"Error applying option 'round' to filter 'fps': Invalid argument"],
 ['fps=10:eof_action=x',234,"Error applying option 'eof_action' to filter 'fps': Invalid argument"],
 ['fps=10:eof_action=near',234,"Error applying option 'eof_action' to filter 'fps': Invalid argument"],
 ['fps=10:start_time=abc',234,"Error applying option 'start_time' to filter 'fps': Invalid argument"],
 ['fps=10:start_time=',234,"Error applying option 'start_time' to filter 'fps': Invalid argument"],
 ['fps=10:start_time=nan',234,"Error applying option 'start_time' to filter 'fps': Invalid argument"],
 ['fps=1:2:3:4:5',234,"No option name near '5'"],
 ['fps=fps=10:7',234,"No option name near '7'"],
 ['fps=bogus',234,"Undefined constant or missing '(' in 'bogus'"],
 ['fps=2*bogus',234,"Undefined constant or missing '(' in 'bogus'"],
 ['fps=bogus*2',234,"Undefined constant or missing '(' in 'bogus*2'"],
 ['fps=1+',234,"Undefined constant or missing '(' in ''"],
 ['fps=fps=',234,"Undefined constant or missing '(' in ''"],
 ['fps=(2',234,"Missing ')' in '(2'"],
 ['fps=nan',234,'Failed to configure output pad on Parsed_fps_0'],
 ['fps=0/0',234,'Failed to configure output pad on Parsed_fps_0'],
 ['null,fps=source_fps*0/0',234,'Failed to configure output pad on Parsed_fps_1'],
 ['fps=10:start_time=1e13',234,'Start time 10000000000000.000000 cannot be represented in internal time base'],
 ['fps=10:start_time=-1e13',234,'Start time -10000000000000.000000 cannot be represented in internal time base'],
 ['fps=0',234,'The encoder timebase is not set.'],
 ['fps=-1',234,'The encoder timebase is not set.'],
 ['fps=1/0',234,'The encoder timebase is not set.'],
 ['fps=1e-300',234,'The encoder timebase is not set.'],
 ['fps=25-ntsc*2',234,'The encoder timebase is not set.'],
 ['setpts=PTS:strip_fps=1,fps=source_fps',234,'The encoder timebase is not set.'],
 ['fps=0,scale=4:4',234,'The encoder timebase is not set.'],
 ['fps=12:start_time=0: up',234,"No option name near ' up'"],
 ['fps=NaN',234,'Failed to configure output pad on Parsed_fps_0'],
 ['fps=infinity*0',234,'Failed to configure output pad on Parsed_fps_0'],
 ['fps=inf',234,'The encoder timebase is not set.'],
 ['fps=-INF',234,'The encoder timebase is not set.'],
 ['fps=10:enable=1',176,"Timeline ('enable' option) not supported with filter 'fps'"],
 ['fps=10:enable=gte(n\\,2)',176,"Timeline ('enable' option) not supported with filter 'fps'"],
 ['fps=bogus=1:round=7',8,"Error applying option 'bogus' to filter 'fps': Option not found"]
];
it('fails invalid fps options and configurations in both builds with the Native status and message before opening output',async()=>{
 for(const frames of ['yuv420p-25-12','gray-7_3-0'])for(const [chain,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const source=sources.find(source=>source.name===frames)!,complex=scheduler==='pull',args=['-cpuflags','0',...declared(source),'-i','/in',...(complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${frames} ${scheduler} ${chain}`;
  expect(expected.status,id).toBe(status);expect(expected.stderr,id).toContain(message);
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message});
 }
},180000);
it('refuses unproven fps combinations before opening output while Native succeeds',async()=>{
 const raw=sources.find(source=>source.name==='yuv420p-25-12')!;
 const several='fps in graphs with several inputs, outputs, split or join filters is not implemented';
 const timed:readonly [readonly string[],string][]=[
  [['-vf','fps=10:threads=2'],'fps generic option threads is not implemented'],
  [['-vf',"fps=\\'10\\'"],'Quoted or escaped fps options are not implemented'],
  [['-vf','fps=10:start_time=-0.1'],'Negative fps start_time values are not implemented'],
  [['-vf','fps=10:start_time=1/3'],'Only numeric fps start_time values are implemented'],
  [['-vf','fps=10:round=up+1'],'Only numeric fps round values are implemented'],
  [['-vf','fps=10:start_time=0x10'],'Only numeric fps start_time values are implemented'],
  [['-vf','fps=sqrt(100)'],"fps expression 'sqrt(100)' is not implemented"],
  [['-vf','fps=2^4'],"fps expression '2^4' is not implemented"],
  [['-vf','fps=25k'],"fps expression '25k' is not implemented"],
  [['-vf','fps=st(0\\,5)*ld(0)'],"fps expression 'st(0,5)*ld(0)' is not implemented"],
  [['-vf','fps=0,fps=10'],'fps after a filter with an invalid output time base is not implemented'],
  [['-filter_complex','[0:v]split[a][b];[a]fps=10[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several],
  [['-filter_complex','[0:v]fps=25[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],several]
 ];
 for(const [options,message]of timed)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`,expected=reference(raw.name,args.map(arg=>arg==='/other'?join(root,'other.out'):arg)),actual=await candidate(inputs.get(raw.name)!,args,scheduler);
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // The media backend's linear, frame-graph and replay paths.
 for(const options of [['-vf','fps=10'],['-filter_complex','[0:v]fps=10[out]','-map','[out]'],['-vf','hflip,fps=fps=5:round=up']]){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=options.join(' '),expected=reference(raw.name,args),actual=await candidate(inputs.get(raw.name)!,args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:'fps is implemented only on the timed video backend with declared rawvideo input'});
 }
},180000);
