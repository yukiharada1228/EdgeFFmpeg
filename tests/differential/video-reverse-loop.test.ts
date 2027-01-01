import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoBackendOptions,TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {parseTpadOptions,tpadNeedsDrawing} from '@edge-ffmpeg/avfilter';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// Video reverse and loop (packages/avfilter/src/video-ops/reverse.ts, loop.ts) through the CLI backends against the pinned Native build.
const native=resolve('.build/reference/ffmpeg'),png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/** testsrc rendered by the pinned build as rawvideo: gray, yuv420p and rgb24 at 10, 30000/1001 and 7/3 fps, 16x12 and 7x5 (odd chroma), with 0, 1, 2 and 9 frames. */
export const formats=['gray','yuv420p','rgb24'] as const;
export const rates=['10','30000/1001','7/3'] as const;
export const counts=[0,1,2,9] as const;
export const sizes=['16x12','7x5'] as const;
export const sources=sizes.flatMap(size=>formats.flatMap(format=>rates.flatMap(rate=>counts.map(frames=>({name:`${format}-${size}-${rate.replace('/','_')}-${frames}`,format,size,rate,frames})))));
/** reverse and loop alone (counts, start frames, time thresholds, endless loops bounded by the input, size 0 and loop 0 pass-through)
 * and beside trim, setpts, select, fps, tpad, fade, pad and format on either side. */
export const chains=[
 'reverse','reverse=','reverse,reverse','loop','loop=loop=1:size=1','loop=loop=2:size=2:start=1','loop=2:3:0','loop=loop=3:size=9','loop=loop=1:size=32767',
 'loop=loop=2:size=2:start=4','loop=loop=1:size=2:start=-1:time=0.25','loop=loop=2:size=1:start=-1:time=0','loop=loop=1:size=3:start=-1:time=-1','loop=loop=-1:size=0',
 'loop=loop=0:size=3','loop=loop=1:size=2:start=20','loop=loop=1.5:size=2.4','loop=loop=max:size=0','loop=size=2:loop=1:start=1,reverse','reverse,loop=loop=1:size=2',
 'trim=start_frame=1:end_frame=5,reverse','reverse,trim=start_frame=1','setpts=2*PTS,reverse','reverse,setpts=PTS-STARTPTS','select=not(mod(n\\,2)),reverse','reverse,select=not(mod(n\\,2))',
 'fps=5,reverse','reverse,fps=20','tpad=start=1:stop=2:stop_mode=clone,reverse','reverse,tpad=stop=1','fade=in:0:3,reverse','reverse,fade=in:0:3','format=yuv444p,reverse','reverse,pad=iw+2:ih+2:1:1',
 'trim=start_frame=2,loop=loop=1:size=2','loop=loop=2:size=2,trim=end_frame=6','setpts=3*PTS,loop=loop=1:size=2','loop=loop=1:size=3,setpts=PTS/2','select=not(mod(n\\,3)),loop=loop=1:size=2',
 'fps=20,loop=loop=1:size=3:start=2','loop=loop=1:size=2,fps=5','tpad=start=2,loop=loop=2:size=1','loop=loop=1:size=1,tpad=stop=1:stop_mode=clone','loop=loop=2:size=2,fade=in:0:2','format=rgb24,loop=loop=1:size=2'
] as const;
/** Input and output time options, frame limits, output rates and every -fps_mode. */
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[
 [[],[]],[['-ss','0.1'],[]],[['-t','0.4'],[]],[['-to','0.35'],[]],[[],['-ss','0.2']],[[],['-t','0.5']],[[],['-to','0.3']],[[],['-frames:v','3']],
 [[],['-r','25']],[[],['-r','7']],[[],['-fps_mode','cfr']],[[],['-fps_mode','vfr']],[[],['-fps_mode','passthrough']]
];
let root='';const inputs=new Map<string,Buffer>();
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-reverse-loop-'));
 for(const source of sources){
  const path=join(root,source.name);
  if(source.frames===0){writeFileSync(path,Buffer.alloc(0));inputs.set(source.name,Buffer.alloc(0));continue;}
  execFileSync(native,['-v','error','-y','-f','lavfi','-i',`testsrc=size=${source.size}:rate=${source.rate}`,'-frames:v',String(source.frames),'-pix_fmt',source.format,'-f','rawvideo',path]);
  inputs.set(source.name,readFileSync(path));
 }
},120000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:30000};
export async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler,limits:typeof budget=budget){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({png:{module:png},pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:4096,scheduler:backend}}),budget:limits});
 const result=await api.exec(args);return {result,bytes:Buffer.concat(chunks),opens,commits,reads};
}
function reference(name:string,args:readonly string[]){
 const out=join(root,'reference.out');rmSync(out,{force:true});
 const run=spawnSync(native,['-v','error','-y',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?out:arg)],{encoding:'utf8',timeout:20000,killSignal:'SIGKILL'});
 let bytes:Buffer|null=null;if(run.status===0)bytes=existsSync(out)?readFileSync(out):Buffer.alloc(0);/* an empty rawvideo output is not created */
 return {status:run.status,bytes,stderr:run.stderr};
}
/** Native results are shared by the scheduler runs of the same command. */
const cached=new Map<string,ReturnType<typeof reference>>(),memo=(name:string,args:readonly string[])=>{const key=name+'\0'+args.join('\0');let result=cached.get(key);if(!result){result=reference(name,args);cached.set(key,result);}return result;};
const declared=(source:{format:string;size:string;rate:string})=>['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];
const outputs=[['-c:v','rawvideo','-f','framecrc'],['-c:v','rawvideo','-f','rawvideo']] as const;
/** pad after another filter's frames of odd-height subsampled sources is refused elsewhere (video-ops/pad.ts). */
const unsupportedPad=(chain:string,source:{format:string;size:string})=>/,pad=/.test(chain)&&source.size==='7x5'&&source.format==='yuv420p';
/** Frames Native decodes from the input (input time options applied), counted from framecrc. */
const delivered=(source:{name:string;format:string;size:string;rate:string},before:readonly string[])=>{
 const run=memo(source.name,['-cpuflags','0',...declared(source),...before,'-i','/in','-vf','null','-bitexact','-c:v','rawvideo','-f','framecrc','/out']);
 expect(run.status,`${source.name} ${before.join(' ')}: ${run.stderr}`).toBe(0);
 return run.bytes!.toString().split('\n').filter(line=>/^0,/.test(line)).length;
};
/** tpad add mode on an input without decoded frames is refused by tpad itself (tests/differential/tpad.test.ts). */
const tpadDrawing=(chain:string)=>{const match=/(?:^|,)tpad(?:=([^,]*))?/.exec(chain);return match!==null&&tpadNeedsDrawing(parseTpadOptions(match[1]??null));};
/** Four sources per chain and time profile, rotating through all 72 so every format, size, rate and frame count meets every chain. */
const rows=chains.flatMap((chain,c)=>times.flatMap((time,t)=>[0,1,2,3].map(k=>({chain,time,source:sources[(c*7+t*5+k*19)%sources.length]!,index:(c+t+k)%2,complex:(c+k)%2===1})))).filter(row=>!unsupportedPad(row.chain,row.source));
async function compare(row:{chain:string;time:readonly [readonly string[],readonly string[]];source:{name:string;format:string;size:string;rate:string};index:number;complex:boolean},scheduler:TimedVideoScheduler,failures:string[]){
 const {chain,time:[before,after],source,index,complex}=row,filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
 const args=['-cpuflags','0',...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...outputs[index]!,'/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${source.name} ${args.join(' ')}`;
 if(expected.status!==0){failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);return;}
 if(tpadDrawing(chain)&&delivered(source,before)===0){
  const refusal='tpad generating frames for an input without decoded frames is not implemented',diagnostic=actual.result.diagnostics.at(-1);
  if(actual.result.exitCode!==1||diagnostic?.code!=='unsupported-filter'||diagnostic.message!==refusal||actual.opens!==0)failures.push(`${id}: expected refusal '${refusal}', got ${actual.result.exitCode} ${JSON.stringify(actual.result.diagnostics)}`);
  return;
 }
 if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);return;}
 if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===0?'utf8':'hex').slice(0,900)}\n--\n${actual.bytes.toString(index===0?'utf8':'hex').slice(0,900)}`);
}
const schedulers=[['activation',1],['pull',1],['producer',4],['read-frames',4],['queued',4],['scheduled',4]] as const;
it.each(schedulers)('matches Native reverse and loop through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0;
 for(const [row,entry]of rows.entries()){if(row%stride)continue;checked++;await compare(entry,scheduler,failures);}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(checked).toBe(Math.ceil(rows.length/stride));
},3600000);
/** Endless loops end at the output bound. */
export const endless:readonly (readonly [string,readonly string[]])[]=[
 ['loop=loop=-1:size=2',['-frames:v','7']],['loop=loop=-1:size=1:start=1',['-t','0.9']],['loop=-1:3:0',['-to','0.8']],['loop=loop=-1:size=2,fps=20',['-frames:v','9']],
 ['reverse,loop=loop=-1:size=1',['-t','1.2','-r','5']]
];
it('matches Native endless loop under -frames:v, -t and -to on every scheduler',async()=>{
 const failures:string[]=[];let checked=0;
 for(const [index,[chain,after]]of endless.entries())for(const name of ['yuv420p-16x12-10-9','gray-7x5-7_3-2','rgb24-16x12-30000_1001-1'])for(const scheduler of ['activation','pull','producer','read-frames','queued','scheduled'] as const){
  const source=sources.find(source=>source.name===name)!;
  checked++;await compare({chain,time:[[],after],source,index:index%2,complex:index%3===1},scheduler,failures);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(90);
},600000);
/** Native ff_filter_opt_parse whitespace, trailing separators, positional order, overrides and the numeric option forms. */
export const syntax=['loop=','loop=1:','loop = loop = 2 : size = 2 ','loop=loop=1:loop=2:size=1','loop=2:2:1:0.3','loop=loop=default:size=max','loop=loop=none:size=2','loop=loop=all:size=0',
 'loop=size=1e0:loop=1','loop=loop=+1:size=2','loop=loop=2.5:size=1','loop=loop=3.5:size=1','loop=start=max:loop=1:size=1','loop=start=min:size=1:loop=1:time=0.1','loop=time=100ms:start=-1:size=1:loop=1',
 'loop=time=0.2s:start=-1:size=2:loop=2','loop=loop=1:size=1:start=1e1','loop=loop=1:size=1:time=1','reverse= '];
it('matches Native reverse and loop option syntax, shorthand and last-wins overrides',async()=>{
 const source=sources.find(source=>source.name==='yuv420p-16x12-10-9')!;
 for(const chain of syntax)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
 }
},180000);
/** Option and configuration errors with the Native status and message. */
export const errors:readonly (readonly [string,number,string])[]=[
 ['reverse=1',234,"No option name near '1'"],
 ['reverse=:',234,"No option name near ':'"],
 ['reverse=foo=1',8,"Error applying option 'foo' to filter 'reverse': Option not found"],
 ['reverse=enable=1',176,"Timeline ('enable' option) not supported with filter 'reverse'"],
 ['loop=foo=1',8,"Error applying option 'foo' to filter 'loop': Option not found"],
 ['loop=loop=1:bogus=2',8,"Error applying option 'bogus' to filter 'loop': Option not found"],
 ['loop=2:3:1:0.2:5',234,"No option name near '5'"],
 ['loop=loop=-2',222,"Error applying option 'loop' to filter 'loop': Result too large"],
 ['loop=loop=2147483648',222,"Error applying option 'loop' to filter 'loop': Result too large"],
 ['loop=size=32768',222,"Error applying option 'size' to filter 'loop': Result too large"],
 ['loop=size=-1',222,"Error applying option 'size' to filter 'loop': Result too large"],
 ['loop=size=inf',222,"Error applying option 'size' to filter 'loop': Result too large"],
 ['loop=start=-2',222,"Error applying option 'start' to filter 'loop': Result too large"],
 ['loop=start=1e19',222,"Error applying option 'start' to filter 'loop': Result too large"],
 ['loop=loop=x',234,"Error applying option 'loop' to filter 'loop': Invalid argument"],
 ['loop=size=',234,"Error applying option 'size' to filter 'loop': Invalid argument"],
 ['loop=start=nan',234,"Error applying option 'start' to filter 'loop': Invalid argument"],
 ['loop=time=abc',234,"Error applying option 'time' to filter 'loop': Invalid argument"],
 ['loop=time=',234,"Error applying option 'time' to filter 'loop': Invalid argument"],
 ['loop=time=99999999999999',222,"Error applying option 'time' to filter 'loop': Result too large"],
 ['loop=loop=1:enable=1',176,"Timeline ('enable' option) not supported with filter 'loop'"],
 ['loop=enable=1:size=-5',222,"Error applying option 'size' to filter 'loop': Result too large"]
];
it('fails invalid reverse and loop options in both builds with the Native status and message before opening output',async()=>{
 for(const frames of ['yuv420p-16x12-10-9','gray-7x5-7_3-0'])for(const [chain,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const source=sources.find(source=>source.name===frames)!,complex=scheduler==='pull',args=['-cpuflags','0',...declared(source),'-i','/in',...(complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${frames} ${scheduler} ${chain}`;
  expect(expected.status,id).toBe(status);expect(expected.stderr,id).toContain(message);
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message});
 }
},180000);
it('refuses unproven reverse and loop combinations before opening output while Native succeeds',async()=>{
 const raw=sources.find(source=>source.name==='yuv420p-16x12-10-9')!;
 const several=(name:string)=>`${name} in graphs with several inputs, outputs, split or join filters is not implemented`;
 const timed:readonly [readonly string[],string][]=[
  [['-vf','reverse=threads=2'],'reverse generic option threads is not implemented'],
  [['-vf','loop=loop=1:size=1:threads=2'],'loop generic option threads is not implemented'],
  [['-vf',"loop=\\'1\\'"],'Quoted or escaped loop options are not implemented'],
  [['-vf','loop=size=1+1:loop=1'],'Only numeric loop size values are implemented'],
  [['-vf','loop=loop=2k:size=1'],'Only numeric loop loop values are implemented'],
  [['-vf','loop=loop=-1:size=2'],'loop without end (loop=-1) is implemented only with an output -frames:v, -t or -to bound'],
  [['-vf','loop=-1:1','-ss','0.1'],'loop without end (loop=-1) is implemented only with an output -frames:v, -t or -to bound'],
  [['-filter_complex','[0:v]split[a][b];[a]reverse[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several('reverse')],
  [['-filter_complex','[0:v]loop=loop=1:size=1[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],several('loop')]
 ];
 for(const [options,message]of timed)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`;
  // Native runs an endless loop until it is killed, so those commands are not run there.
  if(!message.startsWith('loop without end')){const expected=reference(raw.name,args.map(arg=>arg==='/other'?join(root,'other.out'):arg));expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);}
  const actual=await candidate(inputs.get(raw.name)!,args,scheduler);
  expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // The media backend's linear, frame-graph and replay paths.
 for(const [options,name] of [[['-vf','reverse'],'reverse'],[['-filter_complex','[0:v]loop=loop=1:size=1[out]','-map','[out]'],'loop'],[['-vf','hflip,reverse'],'reverse']] as const){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=options.join(' '),expected=reference(raw.name,args),actual=await candidate(inputs.get(raw.name)!,args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:`${name} is implemented only on the timed video backend with declared rawvideo input`});
 }
},180000);
it('refuses reverse and loop buffers beyond the state budget without publishing output',async()=>{
 const raw=sources.find(source=>source.name==='rgb24-16x12-10-9')!,input=Buffer.concat([inputs.get(raw.name)!,inputs.get(raw.name)!,inputs.get(raw.name)!]);
 // 14000 resident bytes hold the planned ports, reads and queues of 576-byte frames and leave a 11696-byte retained-frame
 // budget (resident bytes minus the output queues), below 27 buffered frames.
 const tight={...budget,maxResidentBytes:14000,maxBufferBytes:4096};
 for(const scheduler of ['activation','pull','producer','read-frames','queued','scheduled'] as const){
  // Every operator before reverse keeps the frame count: refused before any output opens.
  for(const chain of ['reverse','setpts=2*PTS,reverse','format=rgb24,hflip,reverse']){
   const args=['-cpuflags','0',...declared(raw),'-i','/in','-vf',chain,'-c:v','rawvideo','-f','rawvideo','/out'],actual=await candidate(input,args,scheduler,tight),id=`${scheduler} ${chain}`;
   expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
   expect(actual.result.diagnostics.at(-1),id).toEqual({code:'resource-budget',message:'reverse of 27 decoded frames (15552 bytes) exceeds the 11696-byte state budget'});
  }
  // A selection upstream leaves the count open: the converter (or, on the activation scheduler, the retained-frame lease
  // budget it shares) refuses the frame that would exceed the budget while frames run, and nothing is published.
  for(const chain of ['select=1,reverse','loop=loop=1:size=27,trim=end_frame=25']){
   const args=['-cpuflags','0',...declared(raw),'-i','/in','-vf',chain,'-c:v','rawvideo','-f','rawvideo','/out'],actual=await candidate(input,args,scheduler,tight),id=`${scheduler} ${chain}`;
   expect(actual.result.exitCode,id).toBe(1);expect(actual.commits,id).toBe(0);
   expect(actual.result.diagnostics.at(-1),id).toEqual({code:'resource-budget',message:expect.stringMatching(/^(?:(?:reverse|loop) buffering \d+ frames exceeds the 11696-byte state budget|Actor retained frame budget exceeded)$/)});
  }
  // Within the budget the same commands run.
  const args=['-cpuflags','0',...declared(raw),'-i','/in','-vf','reverse','-c:v','rawvideo','-f','rawvideo','/out'],actual=await candidate(inputs.get(raw.name)!,args,scheduler,{...tight,maxResidentBytes:12000});
  expect(actual.result.exitCode,scheduler).toBe(0);
 }
},120000);
