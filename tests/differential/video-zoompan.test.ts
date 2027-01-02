import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoBackendOptions,TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {planTimedVideoGraph,zoompanPixelFormats} from '@edge-ffmpeg/avfilter';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// Video zoompan (packages/avfilter/src/video-ops/zoompan.ts, video-zoompan.ts) through the CLI backends against the pinned
// Native build. zoompan is a chain-only rate operator: the pull scheduler runs it on the timed executor, every other
// scheduler on the activation actors; the media backend (linear, frame-graph and replay paths) refuses it.
const native=resolve('.build/reference/ffmpeg');
/** yuv420p, rgb24 (negotiated to gbrp), gray, yuv444p, yuv422p, yuva420p, nv12 (to yuv420p) and bgr24 (to gbrp), even and
 * odd sizes, 25 and 30000/1001 fps, 0, 1 and 3 frames. */
export const formats=['yuv420p','rgb24','gray','yuv444p','yuv422p','yuva420p','nv12','bgr24'] as const;
export const sizes=['16x12','15x9'] as const;
export const rates=['25','30000/1001'] as const;
export const counts=[0,1,3] as const;
export const sources=formats.flatMap(format=>sizes.flatMap(size=>rates.flatMap(rate=>counts.map(frames=>({name:`${format}-${size}-${rate.replace('/','_')}-${frames}`,format,size,rate,frames})))));
/**
 * Ken Burns recipes at small output sizes: the min(zoom+step,1.5) zoom-in, centred pans, fps and s overrides, odd output
 * sizes, up- and downscaling, s=none, the on/in/frame/duration/pduration/in_time/out_time/a/sar/dar/hsub/vsub/px/py/pzoom
 * variables, st/ld and random state, d of 0, negative and per-frame, positional options, whitespace, z/zoom overrides and
 * zoompan before and after hflip, vflip, format, setpts, fps and trim.
 */
export const chains=[
 'zoompan=z=min(zoom+0.0015\\,1.5):d=25:s=32x18',
 'zoompan=z=min(zoom+0.05\\,1.5):x=iw/2-(iw/zoom/2):y=ih/2-(ih/zoom/2):d=6:s=21x13',
 'zoompan=z=1.3:x=3:y=2:d=2:s=9x7:fps=10',
 'zoompan=z=zoom+0.2:d=3:s=20x15',
 'zoompan=d=2:s=none',
 'zoompan=z=1+0.1*on:x=on:y=2*on:d=3:s=17x11:fps=30000/1001',
 'zoompan=z=2:x=px+3:y=py+1:d=2:s=21x13',
 'zoompan=z=pzoom+0.2:d=2:s=7x5',
 'zoompan=z=if(eq(in\\,1)\\,2\\,1.2):x=in_time*100:y=out_time*50:d=in+1:s=15x9',
 'zoompan=z=4:x=iw:y=ih:d=2:s=16x12',
 'zoompan=z=1.1:x=frame:y=duration:d=0:s=16x12',
 'zoompan=z=1.1:x=a*sar*dar*hsub*vsub:y=pduration:d=-3:s=11x8',
 'zoompan=z=st(0\\,ld(0)+0.5)+1:x=random(0)*5:d=2:s=4x4',
 'zoompan=d=st(1\\,ld(1)+1)+1:x=time*20:y=it*20:s=6x5',
 'zoompan = z = 1.2 : d = 2 : s = 5x5 ',
 'zoompan=1.4:2:1:2:11x7:15',
 'zoompan=zoom=2:z=1.2:d=2:s=4x4:fps=ntsc',
 'hflip,zoompan=z=1.25:d=2:s=16x12,vflip',
 'zoompan=z=1.5:d=2:s=16x12,format=rgb24',
 'format=yuv422p,zoompan=z=1.3:x=3:y=3:d=2:s=5x5,format=yuv420p',
 'setpts=PTS+5,zoompan=x=in_time:d=2:s=5x5',
 'fps=10,zoompan=z=1.2:d=2:s=6x4',
 'zoompan=z=1.2:d=3:s=6x4,fps=12',
 'zoompan=z=1.2:d=2:s=sqcif,trim=start_frame=1'
] as const;
/** Input and output time options, frame limits, output rates and -fps_mode. */
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[
 [[],[]],[['-ss','0.04'],[]],[[],['-t','0.5']],[[],['-frames:v','5']],[[],['-r','30']],[[],['-fps_mode','cfr','-r','50']],[[],['-fps_mode','vfr']],[[],['-ss','0.2']]
];
let root='';const inputs=new Map<string,Buffer>();
function pattern(format:string,width:number,height:number,frames:number):Buffer{const bytes=pixelLayout(format,width,height).bytes,out=Buffer.alloc(bytes*frames);for(let i=0;i<out.length;i++)out[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13+(i%width)*5)&255;return out;}
/** Single still images of the default-size recipe and a whole 125-frame Ken Burns clip. */
export const stills=['yuv420p','rgb24','gray'].flatMap(format=>[{name:`${format}-64x48-25-1`,format,size:'64x48',rate:'25',frames:1},{name:`${format}-45x33-25-1`,format,size:'45x33',rate:'25',frames:1}]);
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-zoompan-'));
 for(const source of [...sources,...stills]){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pattern(source.format,width,height,source.frames);writeFileSync(join(root,source.name),bytes);inputs.set(source.name,bytes);}
},60000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:60000};
export async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler,limits=budget){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:4096,scheduler:backend}}),budget:limits});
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
/** Four sources per chain and time profile, rotating through all 96; alternate rows run Native and the candidate with
 * -cpuflags 0 (the scalar swscale filters) and without it (the NEON-padded filters of the arm64 reference). */
const rows=chains.flatMap((chain,c)=>times.flatMap((time,t)=>[0,1,2,3].map(k=>({chain,time,source:sources[(c*7+t*5+k*19)%sources.length]!,index:(c+t+k)%2,complex:(c+k)%2===1,scalar:(c+2*t+k)%2===0}))));
interface Source {readonly name:string;readonly format:string;readonly size:string;readonly rate:string;readonly frames:number}
interface Row {readonly chain:string;readonly time:readonly [readonly string[],readonly string[]];readonly source:Source;readonly index:number;readonly complex:boolean;readonly scalar:boolean}
async function compare(row:Row,scheduler:TimedVideoScheduler,failures:string[],limits=budget){
 const {chain,time:[before,after],source,index,complex,scalar}=row,filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
 const args=[...(scalar?['-cpuflags','0']:[]),...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...outputs[index]!,'/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler,limits),id=`${scheduler} ${source.name} ${args.join(' ')}`;
 if(expected.status!==0){failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);return;}
 if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);return;}
 if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===0?'utf8':'hex').slice(0,900)}\n--\n${actual.bytes.toString(index===0?'utf8':'hex').slice(0,900)}`);
}
const schedulers=[['activation',1],['pull',1],['producer',4],['read-frames',4],['queued',4],['scheduled',4]] as const;
it.each(schedulers)('matches Native zoompan through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0;
 for(const [row,entry]of rows.entries()){if(row%stride)continue;checked++;await compare(entry,scheduler,failures);}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(checked).toBe(Math.ceil(rows.length/stride));
},3600000);
/** The default hd720 output and 25 fps of the classic still-image recipes, frame-limited, and a whole 125-frame clip. */
export const recipes:readonly (readonly [string,readonly string[]])[]=[
 ['zoompan=z=min(zoom+0.0015\\,1.5):d=125',['-frames:v','4']],
 ["zoompan=z=min(zoom+0.0015\\,1.5):x=iw/2-(iw/zoom/2):y=ih/2-(ih/zoom/2):d=125",['-frames:v','3']],
 ['zoompan=z=min(zoom+0.0015\\,1.5):x=iw/2-(iw/zoom/2):y=ih/2-(ih/zoom/2):d=125:s=33x19',[]],
 ["zoompan=z=if(lte(zoom\\,1.0)\\,1.5\\,max(1.001\\,zoom-0.0015)):x=iw/2-(iw/zoom/2):y=ih/2-(ih/zoom/2):d=125:s=40x30:fps=30",[]],
 ['zoompan=z=1.2:x=if(gte(x\\,iw-iw/zoom)\\,0\\,x+1):d=125:s=31x17',['-t','2']]
];
it('matches Native on still-image Ken Burns recipes at the default and explicit sizes',async()=>{
 const failures:string[]=[];let checked=0;
 const large={...budget,maxResidentBytes:256*1024*1024,maxBufferBytes:4*1024*1024};
 for(const [s,source]of stills.entries())for(const [r,[chain,after]]of recipes.entries())for(const scheduler of ['activation','pull'] as const){
  checked++;await compare({chain,time:[[],after],source,index:(s+r)%2,complex:(s+r)%3===0,scalar:(s+r)%2===1},scheduler,failures,large);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(stills.length*recipes.length*2);
},1200000);
/** Huge d values saturate to INT_MAX frames (fcvtzs) and end at the output bound. */
it('matches Native zoompan d beyond INT_MAX under -frames:v and -t on every scheduler',async()=>{
 const failures:string[]=[];
 for(const [index,[chain,after]]of ([['zoompan=z=1.5:d=1e12:s=4x4',['-frames:v','3']],['zoompan=z=zoom+0.1:d=inf:s=5x3',['-t','0.3']]] as const).entries())for(const name of ['yuv420p-16x12-25-3','gray-15x9-30000_1001-1'])for(const scheduler of ['activation','pull','producer','read-frames','queued','scheduled'] as const)
  await compare({chain,time:[[],after],source:sources.find(source=>source.name===name)!,index:index%2,complex:index===1,scalar:false},scheduler,failures);
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
},600000);
/** Option, configuration and per-frame errors with the Native status and message. Plan-time errors open no output;
 * the d expression fails when the first frame arrives, with no commit. */
export const errors:readonly (readonly [string,number,string,boolean])[]=[
 ['zoompan=foo=1',8,"Error applying option 'foo' to filter 'zoompan': Option not found",false],
 ['zoompan=d=2:bogus=2',8,"Error applying option 'bogus' to filter 'zoompan': Option not found",false],
 ['zoompan=s=abc',234,"Error applying option 's' to filter 'zoompan': Invalid argument",false],
 ['zoompan=s=0x5',234,"Error applying option 's' to filter 'zoompan': Invalid argument",false],
 ['zoompan=s=-4x4',234,"Error applying option 's' to filter 'zoompan': Invalid argument",false],
 ['zoompan=fps=abc',234,"Error applying option 'fps' to filter 'zoompan': Invalid argument",false],
 ['zoompan=fps=0',234,"Error applying option 'fps' to filter 'zoompan': Invalid argument",false],
 ['zoompan=fps=-5',234,"Error applying option 'fps' to filter 'zoompan': Invalid argument",false],
 ['zoompan=1:2:3:4:5x5:6:7',234,"No option name near '7'",false],
 ['zoompan=d=1:7',234,"No option name near '7'",false],
 ['zoompan=enable=1',176,"Timeline ('enable' option) not supported with filter 'zoompan'",false],
 ['zoompan=enable=gte(n\\,2):d=1',176,"Timeline ('enable' option) not supported with filter 'zoompan'",false],
 ['zoompan=z=foo:s=4x4',234,"Undefined constant or missing '(' in 'foo'",false],
 ['zoompan=x=bar(1):s=4x4',234,"Unknown function in 'bar(1)'",false],
 ['zoompan=z=zoom:y=1+zz:s=4x4',234,"Undefined constant or missing '(' in 'zz'",false],
 ['zoompan=z=:s=4x4',234,"Undefined constant or missing '(' in ''",false],
 ['zoompan=x=1:y= :s=4x4',234,"Undefined constant or missing '(' in ''",false],
 ['zoompan=d=bar:s=4x4',234,"Undefined constant or missing '(' in 'bar'",true],
 ['zoompan=d=:s=4x4',234,"Undefined constant or missing '(' in ''",true],
 ['zoompan=d=0/0:s=4x4',234,'Error while filtering: Invalid argument',true],
 ['zoompan=d=if(eq(in\\,1)\\,0/0\\,2):s=4x4',234,'Error while filtering: Invalid argument',true]
];
it('fails invalid zoompan options in both builds with the Native status and message',async()=>{
 for(const frames of ['yuv420p-16x12-25-3','gray-15x9-30000_1001-1'])for(const [chain,status,message,perFrame]of errors)for(const scheduler of ['activation','pull'] as const){
  const source=sources.find(source=>source.name===frames)!,complex=scheduler==='pull',args=[...declared(source),'-i','/in',...(complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${frames} ${scheduler} ${chain}`;
  // The d expression fails on the second input frame only in the in==1 case, and only with more than one frame.
  const native=perFrame&&chain.includes('eq(in')&&source.frames<2?0:status;
  expect(expected.status,id).toBe(native);if(native)expect(expected.stderr,id).toContain(message);
  if(!native){expect(actual.result.exitCode,id).toBe(0);expect(actual.bytes.equals(expected.bytes!),id).toBe(true);continue;}
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect(actual.commits,id).toBe(0);if(!perFrame)expect(actual.opens,id).toBe(0);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message});
 }
},300000);
/** An input without frames never evaluates d: a d that cannot parse succeeds like Native. */
it('matches Native on inputs without frames, where the d expression is never evaluated',async()=>{
 for(const chain of ['zoompan=d=bar:s=4x4','zoompan=d=0/0:s=4x4','zoompan=z=1.2:d=3:s=6x4'])for(const scheduler of ['activation','pull'] as const){
  const source=sources.find(source=>source.name==='yuv420p-16x12-25-0')!,args=[...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,id).toBe(0);expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
 }
},120000);
it('refuses unproven zoompan combinations before opening output while Native succeeds',async()=>{
 const raw=sources.find(source=>source.name==='yuv420p-16x12-25-3')!,rgba={name:'rgba-8x6',format:'rgba',size:'8x6',rate:'25',frames:1};
 const rgbaBytes=pattern('rgba',8,6,1);writeFileSync(join(root,rgba.name),rgbaBytes);inputs.set(rgba.name,rgbaBytes);
 const zoomFile=join(root,'zoom.txt');writeFileSync(zoomFile,'1.2');
 const several='zoompan in graphs with several inputs, outputs, split or join filters is not implemented';
 const timed:readonly [Source,readonly string[],string][]=[
  [rgba,['-vf','zoompan=d=1:s=4x4'],'zoompan in pixel format gbrap is not implemented'],
  [raw,['-vf','zoompan=d=1:s=4x4:threads=2'],'zoompan generic option threads is not implemented'],
  [raw,['-vf',`zoompan=/zoom=${zoomFile}:s=4x4`],'zoompan option /zoom (loading the value from a file) is not implemented'],
  [raw,['-vf','zoompan=x=1+:s=4x4'],"zoompan x expression '1+' is not implemented"],
  [raw,['-vf','zoompan=z=min(1\\,2:s=4x4'],"zoompan zoom expression 'min(1,2' is not implemented"],
  [raw,['-filter_complex','[0:v]split[a][b];[a]zoompan=d=1:s=4x4[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several],
  [raw,['-filter_complex','[0:v]zoompan=d=1:s=16x12[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],several]
 ];
 for(const [source,options,message]of timed)for(const scheduler of ['activation','pull'] as const){
  const args=[...declared(source),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`;
  const expected=reference(source.name,args.map(arg=>arg==='/other'?join(root,'other.out'):arg));
  // Native fails on the expressions this runtime refuses (EINVAL from av_expr_parse); every other command succeeds there.
  if(message.includes('expression'))expect(expected.status,`${id}: ${expected.stderr}`).toBe(234);else expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  const actual=await candidate(inputs.get(source.name)!,args,scheduler);
  expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // The media backend's linear, frame-graph and replay paths.
 for(const options of [['-vf','zoompan=d=1:s=4x4'],['-filter_complex','[0:v]zoompan=d=2:s=4x4[out]','-map','[out]'],['-vf','hflip,zoompan=d=2:s=4x4']]){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=options.join(' '),expected=reference(raw.name,args),actual=await candidate(inputs.get(raw.name)!,args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:'zoompan is implemented only on the timed video backend with declared rawvideo input'});
 }
},180000);
/** Native's pick on the zoompan input link (showinfo after zoompan prints it) against the timed planner, from every
 * source with frame storage; picks outside the executable formats are refused by name. */
it('negotiates the format Native picks for zoompan from every rawvideo source',()=>{
 const sourcesWithStorage=['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp'];let matched=0,refused=0;
 for(const format of sourcesWithStorage){
  const file=join(root,`negotiation-${format}`);writeFileSync(file,pattern(format,4,4,1));
  const run=spawnSync(native,['-hide_banner','-nostats','-v','info','-f','rawvideo','-pixel_format',format,'-s','4x4','-i',file,'-vf','zoompan=d=1:s=4x4,showinfo','-f','null','-'],{encoding:'utf8',timeout:20000});
  expect(run.status,format).toBe(0);const picked=/ fmt:(\S+) /.exec(run.stderr)![1]!;expect(zoompanPixelFormats,format).toContain(picked);
  try{
   const plan=planTimedVideoGraph('[in]zoompan=d=1:s=4x4[out]',[{geometry:{format,width:4,height:4},timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}}],[null]);
   const node=plan.registration.find(entry=>entry.step.name==='zoompan')!;expect(node.inputs[0]!.format,format).toBe(picked);matched++;
  }catch(error){expect((error as Error).message,format).toBe(`zoompan in pixel format ${picked} is not implemented`);refused++;}
 }
 expect({matched,refused}).toEqual({matched:10,refused:4});
},120000);
