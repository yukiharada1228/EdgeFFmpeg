import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoBackendOptions,TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {parseTpadOptions,tpadCounts,tpadNeedsDrawing} from '@edge-ffmpeg/avfilter';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// Video tpad (packages/avfilter/src/video-ops/tpad.ts) through the CLI backends against the pinned Native build.
const native=resolve('.build/reference/ffmpeg'),png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/** gray, yuv420p and rgb24 at 25, 30000/1001 and 7/3 fps, 8x6 and 7x5 (odd chroma), with 0, 1, 2 and 12 frames. */
export const formats=['gray','yuv420p','rgb24'] as const;
export const rates=['25','30000/1001','7/3'] as const;
export const counts=[0,1,2,12] as const;
export const sizes=['8x6','7x5'] as const;
export const sources=sizes.flatMap(size=>formats.flatMap(format=>rates.flatMap(rate=>counts.map(frames=>({name:`${format}-${size}-${rate.replace('/','_')}-${frames}`,format,size,rate,frames})))));
/** Add and clone at both ends, counts and durations (0.5 and 1.04 s exercise av_rescale_q rounding at every rate), explicit
 * colours with alpha, shorthand, and tpad before and after fps, trim, setpts, select, pad, fade and format. */
export const chains=[
 'tpad','tpad=start=3','tpad=start=2:start_mode=clone','tpad=stop=3','tpad=stop=2:stop_mode=clone','tpad=start_duration=0.5','tpad=stop_duration=1.04',
 'tpad=start_duration=1.04:start_mode=clone','tpad=stop_duration=0.5:stop_mode=clone','tpad=start=2:stop=3:color=0x4080c0','tpad=start=1:stop=2:start_mode=clone:color=#ff8000@0.5',
 'tpad=2:2:1:1','tpad=start=5:start_duration=0.13:stop=4:stop_duration=0.07:color=0x20e0a0c0','tpad=start=1:start_mode=clone:stop=1:stop_mode=clone',
 'fps=10,tpad=start=2','tpad=start=2,fps=10','tpad=stop=3:stop_mode=clone,fps=50','tpad=start_duration=0.5,fps=source_fps/2',
 'trim=start_frame=1,tpad=start=2:start_mode=clone','tpad=start=2,trim=start_frame=1:end_frame=4','setpts=2*PTS,tpad=stop=2','tpad=stop=2:stop_mode=clone,setpts=0.5*PTS',
 'select=not(mod(n\\,2)),tpad=stop=2:stop_mode=clone','tpad=start=3,select=not(mod(n\\,2))','pad=iw+2:ih+2:1:1,tpad=start=1:stop=1','tpad=start=1:stop=1,pad=iw+2:ih+2:1:1:0x4080c0',
 'fade=in:0:3,tpad=stop=2','tpad=start=2,fade=in:0:3','format=yuv444p,tpad=start=1:stop=1:color=0xff0000','tpad=start=1:stop=1,format=rgb24'
] as const;
/** Input and output time options, frame limits, output rates and every -fps_mode. */
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[
 [[],[]],[['-ss','0.1'],[]],[['-t','0.3'],[]],[['-to','0.25'],[]],[[],['-ss','0.1']],[[],['-t','0.3']],[[],['-to','0.2']],[[],['-frames:v','3']],
 [[],['-r','30']],[[],['-r','7']],[[],['-fps_mode','auto']],[[],['-fps_mode','cfr']],[[],['-fps_mode','vfr']],[[],['-fps_mode','passthrough']],[[],['-r','15','-fps_mode','cfr']]
];
let root='';const inputs=new Map<string,Buffer>();
function pattern(format:string,width:number,height:number,frames:number):Buffer{const bytes=pixelLayout(format,width,height).bytes,out=Buffer.alloc(bytes*frames);for(let i=0;i<out.length;i++)out[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;return out;}
/** Sources of the alpha, semi-planar and packed BGRA add-mode formats. */
export const drawSources=['yuva420p','nv12','bgra'].flatMap(format=>sizes.flatMap(size=>[2,12].map(frames=>({name:`${format}-${size}-25-${frames}`,format,size,rate:'25',frames}))));
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-tpad-'));
 for(const source of [...sources,...drawSources]){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pattern(source.format,width,height,source.frames);writeFileSync(join(root,source.name),bytes);inputs.set(source.name,bytes);}
},60000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:30000};
export async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({png:{module:png},pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:4096,scheduler:backend}}),budget});
 const result=await api.exec(args);return {result,bytes:Buffer.concat(chunks),opens,commits,reads};
}
function reference(name:string,args:readonly string[]){
 const out=join(root,'reference.out');rmSync(out,{force:true});
 const run=spawnSync(native,['-v','error','-y',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?out:arg)],{encoding:'utf8',timeout:10000,killSignal:'SIGKILL'});
 let bytes:Buffer|null=null;if(run.status===0)bytes=existsSync(out)?readFileSync(out):Buffer.alloc(0);/* an empty rawvideo output is not created */
 return {status:run.status,bytes,stderr:run.stderr};
}
/** Native results are shared by the scheduler runs of the same command. */
const cached=new Map<string,ReturnType<typeof reference>>(),memo=(name:string,args:readonly string[])=>{const key=name+'\0'+args.join('\0');let result=cached.get(key);if(!result){result=reference(name,args);cached.set(key,result);}return result;};
const declared=(source:{format:string;size:string;rate:string})=>['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];
const outputs=[['-c:v','rawvideo','-f','framecrc'],['-c:v','rawvideo','-f','rawvideo']] as const;
/** pad after tpad copies tpad's own buffers, which Native pads in place; odd-height subsampled frames are refused (below). */
const padsGenerated=(chain:string,source:{format:string;size:string})=>/tpad[^,]*,pad=/.test(chain)&&source.size==='7x5'&&source.format==='yuv420p';
/** Four sources per chain and time profile, rotating through all 72 so every format, size, rate and frame count meets every chain. */
const rows=chains.flatMap((chain,c)=>times.flatMap((time,t)=>[0,1,2,3].map(k=>({chain,time,source:sources[(c*7+t*5+k*19)%sources.length]!,index:(c+t+k)%2,complex:(c+k)%2===1})))).filter(row=>!padsGenerated(row.chain,row.source));
/** Frames Native delivers through filter (input time options applied), counted from framecrc: decides the two refusals. */
const delivered=(source:{name:string;format:string;size:string;rate:string},before:readonly string[],filter:string)=>{
 const run=memo(source.name,['-cpuflags','0',...declared(source),...before,'-i','/in','-vf',filter,'-bitexact','-c:v','rawvideo','-f','framecrc','/out']);
 expect(run.status,`${source.name} ${before.join(' ')} ${filter}: ${run.stderr}`).toBe(0);
 return run.bytes!.toString().split('\n').filter(line=>/^0,/.test(line)).length;
};
/** The chain's tpad settings: add mode (needs_drawing) and start add padding at the source rate (tpad follows fps only
 * with counts here). */
const tpadOf=(chain:string)=>parseTpadOptions(/(?:^|,)tpad(?:=([^,]*))?/.exec(chain)![1]??null);
const generating=(chain:string)=>tpadNeedsDrawing(tpadOf(chain));
const startAdd=(chain:string,rate:string)=>{const settings=tpadOf(chain),[num,den='1']=rate.split('/');return settings.startMode===0&&tpadCounts(settings,{num:BigInt(num!),den:BigInt(den)}).start>0n;};
export const refusals={decoded:'tpad generating frames for an input without decoded frames is not implemented',start:'tpad start padding of an input that ends before its first frame is not implemented'} as const;
/**
 * Expected outcome: Native's bytes, or one of the two refusals the pinned build decides. A generating tpad on an input that
 * decodes no frame is refused before output; start add padding whose input delivers no frame to tpad fails without
 * publishing (the frames before tpad are counted with Native).
 */
async function compare(row:{chain:string;time:readonly [readonly string[],readonly string[]];source:{name:string;format:string;size:string;rate:string};index:number;complex:boolean},scheduler:TimedVideoScheduler,failures:string[]){
 const {chain,time:[before,after],source,index,complex}=row,filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
 const args=['-cpuflags','0',...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...outputs[index]!,'/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${source.name} ${args.join(' ')}`;
 if(expected.status!==0){failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);return;}
 const upstream=chain.slice(0,chain.search(/(?:^|,)tpad/)).replace(/,$/,'')||'null';
 const refusal=generating(chain)&&delivered(source,before,'null')===0?refusals.decoded:startAdd(chain,source.rate)&&delivered(source,before,upstream)===0?refusals.start:null;
 if(refusal){
  const diagnostic=actual.result.diagnostics.at(-1);
  if(actual.result.exitCode!==1||diagnostic?.code!=='unsupported-filter'||diagnostic.message!==refusal||actual.commits!==0||refusal===refusals.decoded&&actual.opens!==0)failures.push(`${id}: expected refusal '${refusal}', got ${actual.result.exitCode} opens=${actual.opens} commits=${actual.commits} ${JSON.stringify(actual.result.diagnostics)}`);
  return;
 }
 if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);return;}
 if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===0?'utf8':'hex').slice(0,900)}\n--\n${actual.bytes.toString(index===0?'utf8':'hex').slice(0,900)}`);
}
const schedulers=[['activation',1],['pull',1],['producer',4],['read-frames',4],['queued',4],['scheduled',4]] as const;
it.each(schedulers)('matches Native tpad through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0;
 for(const [row,entry]of rows.entries()){if(row%stride)continue;checked++;await compare(entry,scheduler,failures);}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(checked).toBe(Math.ceil(rows.length/stride));
},3600000);
/** Add mode in the alpha, semi-planar and packed BGRA formats at both sizes. */
export const drawChains=['tpad=start=2:stop=2','tpad=start=1:stop=2:color=0x4080c0@0.25','tpad=start_duration=0.1:stop_mode=add:stop=1:color=#10f0a0','tpad=start=1:start_mode=clone:stop=1:color=0xc0204080'] as const;
it('matches Native tpad add mode in yuva420p, nv12 and bgra',async()=>{
 const failures:string[]=[];let checked=0;
 for(const [s,source]of drawSources.entries())for(const [c,chain]of drawChains.entries())for(const scheduler of ['activation','pull'] as const){
  checked++;await compare({chain,time:[[],[]],source,index:(s+c)%2,complex:(s+c)%3===0},scheduler,failures);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(96);
},600000);
/** Endless stop padding ends at the output bound. */
export const endless:readonly (readonly [string,readonly string[]])[]=[
 ['tpad=stop=-1',['-frames:v','7']],['tpad=stop=-1:stop_mode=clone',['-frames:v','5']],['tpad=start=1:stop=all',['-t','0.5']],['tpad=stop=-1:stop_mode=clone',['-to','0.4']],
 ['tpad=stop=-1:color=0x4080c0',['-frames:v','4','-fps_mode','cfr']],['tpad=stop=-1,fps=10',['-frames:v','6']],['tpad=stop=-1:stop_mode=clone',['-t','1','-r','10']]
];
it('matches Native endless tpad under -frames:v, -t and -to on every scheduler',async()=>{
 const failures:string[]=[];
 for(const [index,[chain,after]]of endless.entries())for(const name of ['yuv420p-8x6-25-2','gray-7x5-7_3-12','rgb24-8x6-30000_1001-0'])for(const scheduler of ['activation','pull','producer','read-frames','queued','scheduled'] as const)
  await compare({chain,time:[[],after],source:sources.find(source=>source.name===name)!,index:index%2,complex:index%3===1},scheduler,failures);
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
},600000);
/** Native ff_filter_opt_parse whitespace, trailing separators, positional order, overrides and the numeric option forms. */
export const syntax=['tpad=','tpad=1:','tpad = start = 2 : stop = 1 ','tpad=start=1:start=3','tpad=2:1:clone:clone','tpad=1:1:1:1:0.1:0.2:0x102030','tpad=start=2.5','tpad=start=3.5','tpad=stop=all:stop_duration=0.2',
 'tpad=start=default:stop=max:stop_duration=0.1','tpad=start=none','tpad=start_mode=1:start=1','tpad=stop_mode=0.4:stop=1','tpad=start=1e1','tpad=start_duration=40ms','tpad=stop_duration=0.2s','tpad=start_duration=1.04:start=99',
 'tpad=start_duration=0:start=2','tpad=start=+1','tpad=color=black@0.5:stop=1','tpad=color=0xffffff:stop=1','tpad=stop=1:color=#000000ff'];
it('matches Native tpad option syntax, shorthand and last-wins overrides',async()=>{
 const source=sources.find(source=>source.name==='yuv420p-8x6-25-12')!;
 for(const chain of syntax)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
 }
},180000);
/** Option and configuration errors with the Native status and message. */
export const errors:readonly (readonly [string,number,string])[]=[
 ['tpad=foo=1',8,"Error applying option 'foo' to filter 'tpad': Option not found"],
 ['tpad=start=1:bogus=2',8,"Error applying option 'bogus' to filter 'tpad': Option not found"],
 ['tpad=bogus=1:start=-1',8,"Error applying option 'bogus' to filter 'tpad': Option not found"],
 ['tpad=start=-1',222,"Error applying option 'start' to filter 'tpad': Result too large"],
 ['tpad=start=all',222,"Error applying option 'start' to filter 'tpad': Result too large"],
 ['tpad=start=2147483648',222,"Error applying option 'start' to filter 'tpad': Result too large"],
 ['tpad=stop=-2',222,"Error applying option 'stop' to filter 'tpad': Result too large"],
 ['tpad=stop=inf',222,"Error applying option 'stop' to filter 'tpad': Result too large"],
 ['tpad=start_mode=2',222,"Error applying option 'start_mode' to filter 'tpad': Result too large"],
 ['tpad=stop_mode=-1',222,"Error applying option 'stop_mode' to filter 'tpad': Result too large"],
 ['tpad=stop_mode=1.6',222,"Error applying option 'stop_mode' to filter 'tpad': Result too large"],
 ['tpad=1:1:3',222,"Error applying option 'start_mode' to filter 'tpad': Result too large"],
 ['tpad=start_duration=-1',222,"Error applying option 'start_duration' to filter 'tpad': Result too large"],
 ['tpad=stop_duration=-0.5',222,"Error applying option 'stop_duration' to filter 'tpad': Result too large"],
 ['tpad=start_duration=99999999999999',222,"Error applying option 'start_duration' to filter 'tpad': Result too large"],
 ['tpad=start=x',234,"Error applying option 'start' to filter 'tpad': Invalid argument"],
 ['tpad=start=',234,"Error applying option 'start' to filter 'tpad': Invalid argument"],
 ['tpad=stop=nan',234,"Error applying option 'stop' to filter 'tpad': Invalid argument"],
 ['tpad=start=add',234,"Error applying option 'start' to filter 'tpad': Invalid argument"],
 ['tpad=start_mode=copy',234,"Error applying option 'start_mode' to filter 'tpad': Invalid argument"],
 ['tpad=stop_mode=',234,"Error applying option 'stop_mode' to filter 'tpad': Invalid argument"],
 ['tpad=start_duration=abc',234,"Error applying option 'start_duration' to filter 'tpad': Invalid argument"],
 ['tpad=stop_duration=1:2:3:4',234,"No option name near '2:3:4'"],
 ['tpad=stop_duration=1e',234,"Error applying option 'stop_duration' to filter 'tpad': Invalid argument"],
 ['tpad=start_duration=',234,"Error applying option 'start_duration' to filter 'tpad': Invalid argument"],
 ['tpad=color=0x12345',234,"Error applying option 'color' to filter 'tpad': Invalid argument"],
 ['tpad=color=#gg0000',234,"Error applying option 'color' to filter 'tpad': Invalid argument"],
 ['tpad=color=black@2',234,"Error applying option 'color' to filter 'tpad': Invalid argument"],
 ['tpad=1:2:0:0:0:0:black:9',234,"No option name near '9'"],
 ['tpad=start=1:7',234,"No option name near '7'"],
 ['tpad=start=1:enable=1',176,"Timeline ('enable' option) not supported with filter 'tpad'"],
 ['tpad=enable=gte(n\\,2):stop=1',176,"Timeline ('enable' option) not supported with filter 'tpad'"],
 ['tpad=start=-1:enable=1',222,"Error applying option 'start' to filter 'tpad': Result too large"]
];
it('fails invalid tpad options in both builds with the Native status and message before opening output',async()=>{
 for(const frames of ['yuv420p-8x6-25-12','gray-7x5-7_3-0'])for(const [chain,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const source=sources.find(source=>source.name===frames)!,complex=scheduler==='pull',args=['-cpuflags','0',...declared(source),'-i','/in',...(complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${frames} ${scheduler} ${chain}`;
  expect(expected.status,id).toBe(status);expect(expected.stderr,id).toContain(message);
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message});
 }
},180000);
it('refuses unproven tpad combinations before opening output while Native succeeds',async()=>{
 const raw=sources.find(source=>source.name==='yuv420p-8x6-25-12')!,odd=sources.find(source=>source.name==='yuv420p-7x5-25-2')!;
 const several='tpad in graphs with several inputs, outputs, split or join filters is not implemented';
 const timed:readonly [typeof raw,readonly string[],string][]=[
  [raw,['-vf','tpad=start=1:threads=2'],'tpad generic option threads is not implemented'],
  [raw,['-vf',"tpad=start=\\'1\\'"],'Quoted or escaped tpad options are not implemented'],
  [raw,['-vf','tpad=stop=1:color=red'],'Only black, 0xRRGGBB[AA] and #RRGGBB[AA] tpad colors with an optional @alpha are implemented'],
  [raw,['-vf','tpad=start=1:color=white@0.5'],'Only black, 0xRRGGBB[AA] and #RRGGBB[AA] tpad colors with an optional @alpha are implemented'],
  [raw,['-vf','tpad=start=1+1'],'Only numeric tpad start values are implemented'],
  [raw,['-vf','tpad=stop_mode=clone+0:stop=1'],'Only numeric tpad stop_mode values are implemented'],
  [raw,['-vf','setpts=PTS:strip_fps=1,tpad=start=1'],'tpad on a link with an unknown or invalid frame rate is not implemented'],
  [raw,['-vf','tpad=start_duration=100000000'],'tpad durations beyond INT_MAX frames are not implemented'],
  [raw,['-vf','format=gbrp,tpad=start=1'],'tpad add mode in pixel format gbrp is not implemented'],
  [raw,['-vf','format=nv21,tpad=stop=1:color=0x4080c0'],'tpad add mode in pixel format nv21 is not implemented'],
  [raw,['-vf','tpad=stop=-1'],'tpad without end (stop=-1) is implemented only with an output -frames:v, -t or -to bound'],
  [raw,['-vf','tpad=stop=all:stop_mode=clone','-ss','0.1'],'tpad without end (stop=-1) is implemented only with an output -frames:v, -t or -to bound'],
  [odd,['-vf','tpad=start=1,pad=iw+2:ih+2:1:1'],'pad of odd-height vertically subsampled frames from a filter is not implemented'],
  [raw,['-filter_complex','[0:v]split[a][b];[a]tpad=start=1[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several],
  [raw,['-filter_complex','[0:v]tpad=stop=1[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],several]
 ];
 for(const [source,options,message]of timed)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`,endlessRun=message.startsWith('tpad without end')||message.startsWith('tpad durations beyond');
  // Native runs an unbounded tpad (or one padding billions of frames) until it is killed, so those commands are not run there.
  if(!endlessRun){const expected=reference(source.name,args.map(arg=>arg==='/other'?join(root,'other.out'):arg));expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);}
  const actual=await candidate(inputs.get(source.name)!,args,scheduler);
  expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // The media backend's linear, frame-graph and replay paths.
 for(const options of [['-vf','tpad=start=1'],['-filter_complex','[0:v]tpad=stop=1[out]','-map','[out]'],['-vf','hflip,tpad=stop=2:stop_mode=clone']]){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=options.join(' '),expected=reference(raw.name,args),actual=await candidate(inputs.get(raw.name)!,args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:'tpad is implemented only on the timed video backend with declared rawvideo input'});
 }
},180000);
