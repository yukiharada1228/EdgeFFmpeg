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
// bwdif (packages/avfilter/src/video-ops/bwdif.ts, video-bwdif.ts) through the CLI backends against the pinned Native build.
const native=resolve('.build/reference/ffmpeg'),png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/**
 * Sources rendered by the pinned build as rawvideo in every eight-bit planar storage bwdif takes (rgb24 negotiating gbrp; the
 * timed backend declares no yuvj rawvideo input): testsrc, smptebars, and an interlaced testsrc2 (half-height pictures at
 * twice the rate woven top field first into combed frames by weave, so the two fields come from different instants).
 * Sizes cover filter_line rows on every plane (32x24), odd chroma (13x9, 7x7), the smallest 4:2:0 frame bwdif takes (5x8,
 * 3x4 chroma) and 16x12; rates 10 and 30000/1001 (7/3 on the rotating rows), with 0, 1, 2 and 5 frames.
 */
export const formats=['yuv420p','gray','yuv422p','yuv444p','yuva420p','gbrp','rgb24'] as const;
export const contents={testsrc:'testsrc=size=SIZE:rate=RATE',smptebars:'smptebars=size=SIZE:rate=RATE',interlaced:'testsrc2=size=FIELD:rate=RATE2,format=rgb24,weave=first_field=top,crop=SIZE_CROP:0:0'} as const;
export const rates=['10','30000/1001','7/3'] as const;
export const counts=[0,1,2,5] as const;
export const sizes=['16x12','32x24','13x9','7x7','5x8'] as const;
type Content=keyof typeof contents;
export const sources=(Object.keys(contents) as Content[]).flatMap(content=>sizes.flatMap(size=>formats.flatMap(format=>rates.flatMap(rate=>counts.map(frames=>({name:`${content}-${format}-${size}-${rate.replace('/','_')}-${frames}`,content,format,size,rate,frames}))))));
/** Every mode, parity and deint spelling, positional and named, and bwdif beside the other timed operators on either side. */
export const chains=[
 'bwdif','bwdif=','bwdif=0','bwdif=1','bwdif=send_frame','bwdif=mode=send_field:parity=bff','bwdif=parity=tff','bwdif=parity=bff','bwdif=parity=auto',
 'bwdif=deint=interlaced','bwdif=1:1:1','bwdif=send_frame:bff:all','bwdif=0:-1:interlaced','bwdif=mode=0.5','bwdif=deint=0:mode=0:parity=0',
 'bwdif,bwdif=0','yadif,bwdif','bwdif=0,yadif=1','bwdif=0,fps=10','fps=5,bwdif','setpts=2*PTS,bwdif','bwdif,setpts=PTS-STARTPTS','trim=start_frame=1,bwdif','bwdif,trim=end_frame=3',
 'format=yuv444p,bwdif','bwdif,format=gray','scale=9:8,bwdif','reverse,bwdif','bwdif,reverse','tpad=stop=1:stop_mode=clone,bwdif','bwdif,select=not(mod(n\\,3))','hflip,bwdif=0,vflip'
] as const;
/** Input and output time options, frame limits, output rates and every -fps_mode. */
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[
 [[],[]],[['-ss','0.1'],[]],[['-t','0.25'],[]],[[],['-ss','0.15']],[[],['-t','0.3']],[[],['-frames:v','3']],
 [[],['-r','25']],[[],['-r','7']],[[],['-fps_mode','cfr']],[[],['-fps_mode','vfr']],[[],['-fps_mode','passthrough']]
];
let root='';const inputs=new Map<string,Buffer>();
const render=(source:{content:Content;format:string;size:string;rate:string;frames:number},path:string)=>{
 const rate2=source.rate.includes('/')?source.rate.replace(/^(\d+)/,value=>String(2*Number(value))):String(2*Number(source.rate));
 const [w,h]=source.size.split('x').map(Number) as [number,number];
 const graph=contents[source.content].replace('FIELD',`${w}x${Math.ceil(h/2)}`).replace('SIZE_CROP',`${w}:${h}`).replace('SIZE',source.size).replace('RATE2',rate2).replace('RATE',source.rate);
 execFileSync(native,['-v','error','-y','-f','lavfi','-i',graph,'-frames:v',String(source.frames),'-pix_fmt',source.format,'-f','rawvideo',path]);
};
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-bwdif-'));
 for(const source of sources){
  const path=join(root,source.name);
  if(source.frames===0){writeFileSync(path,Buffer.alloc(0));inputs.set(source.name,Buffer.alloc(0));continue;}
  render(source,path);inputs.set(source.name,readFileSync(path));
 }
},300000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:30000};
async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({png:{module:png},pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:4096,scheduler:backend}}),budget});
 const result=await api.exec(args);return {result,bytes:Buffer.concat(chunks),opens,commits,reads};
}
/** Native pinned to one filter thread unless threads is given: bwdif slices rows only (job_start rounds to four rows), so
 * the pin changes no byte, but keeps runs reproducible. */
function reference(path:string,args:readonly string[],threads='1'){
 const out=join(root,'reference.out');rmSync(out,{force:true});
 const run=spawnSync(native,['-v','error','-y','-filter_threads',threads,...args.map(arg=>arg==='/in'?path:arg==='/out'?out:arg)],{encoding:'utf8',timeout:20000,killSignal:'SIGKILL'});
 let bytes:Buffer|null=null;if(run.status===0)bytes=existsSync(out)?readFileSync(out):Buffer.alloc(0);/* an empty rawvideo output is not created */
 return {status:run.status,bytes,stderr:run.stderr};
}
const cached=new Map<string,ReturnType<typeof reference>>(),memo=(name:string,args:readonly string[])=>{const key=name+'\0'+args.join('\0');let result=cached.get(key);if(!result){result=reference(join(root,name),args);cached.set(key,result);}return result;};
const declared=(source:{format:string;size:string;rate:string})=>['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];
const outputs=[['-c:v','rawvideo','-f','framecrc'],['-c:v','rawvideo','-f','rawvideo']] as const;
/** Two sources per chain and time profile rotate through all of them so every content, format, size, rate and frame
 * count meets many chains. */
const rows=chains.flatMap((chain,c)=>times.flatMap((time,t)=>[0,1].map(k=>({chain,time,source:sources[(c*7+t*5+k*211)%sources.length]!,index:(c+t+k)%2,complex:(c+k)%2===1}))));
type Row={chain:string;time:readonly [readonly string[],readonly string[]];source:{name:string;format:string;size:string;rate:string};index:number;complex:boolean};
async function compare(row:Row,scheduler:TimedVideoScheduler,failures:string[],cpuflags=true){
 const {chain,time:[before,after],source,index,complex}=row,filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
 const args=[...(cpuflags?['-cpuflags','0']:[]),...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...outputs[index]!,'/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${source.name} ${args.join(' ')}`;
 if(expected.status!==0){failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);return;}
 if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);return;}
 if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===0?'utf8':'hex').slice(0,900)}\n--\n${actual.bytes.toString(index===0?'utf8':'hex').slice(0,900)}`);
}
const schedulers=[['activation',1],['pull',1],['producer',4],['read-frames',4],['queued',4],['scheduled',4]] as const;
it.each(schedulers)('matches Native bwdif through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0;
 for(const [row,entry]of rows.entries()){if(row%stride)continue;checked++;await compare(entry,scheduler,failures);}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(checked).toBe(Math.ceil(rows.length/stride));
},3600000);
const scoped=['bwdif','bwdif=0','bwdif=mode=send_field:parity=bff','bwdif=send_frame:tff'] as const;
/** Every content, format, size and frame count at 10 and 30000/1001 fps with two of the four scoped spellings each. */
it('matches Native bwdif on every source for the scoped spellings',async()=>{
 const failures:string[]=[];let checked=0;
 for(const [s,source]of sources.filter(source=>source.rate!=='7/3').entries())for(const k of [s%4,(s+1)%4]){
  checked++;await compare({chain:scoped[k]!,time:[[],[]],source,index:k%2,complex:false},k%2?'pull':'activation',failures);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(1680);
},1800000);
/** Native's default CPU flags select the aarch64 NEON bwdif (filter_line3, 16-sample vectors) and several filter threads
 * cut four-row-aligned slices; the port of the C paths matches both. */
it('matches Native bwdif with its assembly and several filter threads',async()=>{
 const failures:string[]=[];let checked=0;
 const wide=[{content:'interlaced',format:'yuv420p',size:'64x48'},{content:'smptebars',format:'yuv422p',size:'48x36'},{content:'testsrc',format:'gray',size:'40x30'},{content:'interlaced',format:'gbrp',size:'36x20'},{content:'testsrc',format:'yuva420p',size:'70x50'}] as const;
 for(const item of wide){
  const source={...item,rate:'25',frames:5,name:`wide-${item.content}-${item.format}-${item.size}`};render(source,join(root,source.name));inputs.set(source.name,readFileSync(join(root,source.name)));
  for(const chain of scoped)for(const threads of ['1','4']){
   const args=[...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(join(root,source.name),args,threads),actual=await candidate(inputs.get(source.name)!,args,'activation'),id=`${source.name} ${chain} threads ${threads}`;
   checked++;
   if(expected.status!==0){failures.push(`${id}: ${expected.stderr}`);continue;}
   if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
   if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs`);
   // The candidate also matches the C paths (-cpuflags 0).
   const c=reference(join(root,source.name),['-cpuflags','0',...args],threads);if(!c.bytes?.equals(expected.bytes!))failures.push(`${id}: Native C and NEON differ`);
  }
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(40);
},600000);
/**
 * Decoded pictures: the media backend refuses bwdif (below), so the H.264 corpus streams and MJPEG streams (yuvj420p,
 * yuvj422p, yuvj444p) are decoded by the pinned build to rawvideo and declared to the timed backend, which must write the
 * same deinterlaced bytes as Native applying bwdif to its own decoder output (-fps_mode passthrough on both sides; the
 * yuvj links store the planar yuv layouts bwdif filters identically).
 */
it('matches Native bwdif on Native-decoded H.264 and MJPEG pictures declared as rawvideo',async()=>{
 const failures:string[]=[];let checked=0;
 const streams:{name:string;format:string;decoded:string;storage:string;size:string;path:string}[]=[];
 for(const id of ['poc-0','poc-cycle-1','poc-mmco-0']){
  const path=join(root,`${id}.h264`);writeFileSync(path,Buffer.concat(loadH264Corpus().find(row=>row.id===id)!.packets.map(packet=>Buffer.from(packet,'base64'))));
  streams.push({name:id,format:'h264',decoded:'yuv420p',storage:'yuv420p',size:'16x16',path});
 }
 for(const [pixel,storage,size,content] of [['yuvj420p','yuv420p','48x32','interlaced'],['yuvj422p','yuv422p','33x20','smptebars'],['yuvj444p','yuv444p','24x18','testsrc']] as const){
  const raw=join(root,`mjpeg-source-${pixel}`);render({content,format:'yuv444p',size,rate:'25',frames:6},raw);
  const path=join(root,`${pixel}.mjpeg`);execFileSync(native,['-v','error','-y','-f','rawvideo','-pixel_format','yuv444p','-video_size',size,'-framerate','25','-i',raw,'-pix_fmt',pixel,'-c:v','mjpeg','-q:v','3','-f','mjpeg',path]);
  streams.push({name:`mjpeg-${pixel}`,format:'mjpeg',decoded:pixel,storage,size,path});
 }
 for(const stream of streams){
  const decoded=join(root,`${stream.name}.decoded`);execFileSync(native,['-v','error','-y','-f',stream.format,'-i',stream.path,'-fps_mode','passthrough','-pix_fmt',stream.decoded,'-f','rawvideo',decoded]);
  const input=readFileSync(decoded);expect(input.length,stream.name).toBeGreaterThan(0);
  for(const chain of [...scoped,'bwdif=deint=interlaced'])for(const cpuflags of [true,false]){
   const flags=cpuflags?['-cpuflags','0']:[],tail=['-vf',chain,'-fps_mode','passthrough','-bitexact','-c:v','rawvideo','-f','rawvideo','/out'];
   const expected=reference(stream.path,[...flags,'-f',stream.format,'-i','/in',...tail]),id=`${stream.name} ${chain} ${cpuflags?'C':'asm'}`;checked++;
   if(expected.status!==0||!expected.bytes?.length){failures.push(`${id}: native ${expected.status} ${expected.stderr}`);continue;}
   const actual=await candidate(input,[...flags,'-f','rawvideo','-pixel_format',stream.storage,'-video_size',stream.size,'-framerate','25','-i','/in',...tail],'activation');
   if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
   if(!actual.bytes.equals(expected.bytes))failures.push(`${id}: output differs (${actual.bytes.length} vs ${expected.bytes.length} bytes)`);
  }
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(60);
},600000);
/** Native ff_filter_opt_parse whitespace, trailing separators, positional order, overrides and the numeric option forms. */
export const syntax=['bwdif=1:','bwdif = mode = 0 : parity = bff ','bwdif=mode=1:mode=0','bwdif=mode=default:parity=max:deint=min','bwdif=mode=max:parity=min',
 'bwdif=mode=none:deint=none','bwdif=mode=0.6:parity=0.5','bwdif=mode=1e0:deint=+1','bwdif=mode=-0:parity=-0.6','bwdif=deint=interlaced:mode=send_frame','bwdif=deint=all','bwdif=0:bff:interlaced'];
it('matches Native bwdif option syntax, shorthand and last-wins overrides',async()=>{
 const source=sources.find(source=>source.name==='interlaced-yuv420p-16x12-10-5')!;
 for(const chain of syntax)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
 }
},180000);
/** Option and configuration errors with the Native status and message. */
export const errors:readonly (readonly [string,number,string])[]=[
 ['bwdif=1:0:1:4',234,"No option name near '4'"],
 ['bwdif=parity=1:0',234,"No option name near '0'"],
 ['bwdif=foo=1',8,"Error applying option 'foo' to filter 'bwdif': Option not found"],
 ['bwdif=mode=2',222,"Error applying option 'mode' to filter 'bwdif': Result too large"],
 ['bwdif=2',222,"Error applying option 'mode' to filter 'bwdif': Result too large"],
 ['bwdif=mode=-0.5',222,"Error applying option 'mode' to filter 'bwdif': Result too large"],
 ['bwdif=mode=1.6',222,"Error applying option 'mode' to filter 'bwdif': Result too large"],
 ['bwdif=all',222,"Error applying option 'mode' to filter 'bwdif': Result too large"],
 ['bwdif=parity=-2',222,"Error applying option 'parity' to filter 'bwdif': Result too large"],
 ['bwdif=parity=inf',222,"Error applying option 'parity' to filter 'bwdif': Result too large"],
 ['bwdif=deint=1.5',222,"Error applying option 'deint' to filter 'bwdif': Result too large"],
 ['bwdif=mode=send_frame_nospatial',234,"Error applying option 'mode' to filter 'bwdif': Invalid argument"],
 ['bwdif=mode=bad',234,"Error applying option 'mode' to filter 'bwdif': Invalid argument"],
 ['bwdif=mode=',234,"Error applying option 'mode' to filter 'bwdif': Invalid argument"],
 ['bwdif=parity=nan',234,"Error applying option 'parity' to filter 'bwdif': Invalid argument"],
 ['bwdif=tff',234,"Error applying option 'mode' to filter 'bwdif': Invalid argument"]
];
it('fails invalid bwdif options with the Native status and message before opening output',async()=>{
 for(const name of ['testsrc-yuv420p-16x12-10-5','smptebars-gray-7x7-7_3-0'])for(const [chain,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const source=sources.find(source=>source.name===name)!,complex=scheduler==='pull',args=['-cpuflags','0',...declared(source),'-i','/in',...(complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${name} ${scheduler} ${chain}`;
  expect(expected.status,id).toBe(status);expect(expected.stderr,id).toContain(message);
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message});
 }
},180000);
it('fails inputs of less than 3 columns or lines, or planes of less than 3 columns or 4 lines, like Native',async()=>{
 const common='Video of less than 3 columns or lines is not supported',planes='Video with planes less than 3 columns or 4 lines is not supported';
 const cases:readonly (readonly [string,string,string|null])[]=[['2x12','yuv420p',common],['16x2','gray',common],['1x1','gbrp',common],['4x3','gray',planes],['3x3','yuv444p',planes],['5x6','yuv420p',planes],['4x8','yuv420p',planes],['6x3','yuv422p',planes],['3x4','gray',null],['3x4','gbrp',null],['5x7','yuv420p',null],['5x4','yuv422p',null]];
 for(const [size,format,message] of cases){
  const path=join(root,`small-${size}-${format}`);execFileSync(native,['-v','error','-y','-f','lavfi','-i',`testsrc=size=${size}:rate=10`,'-frames:v','3','-pix_fmt',format,'-f','rawvideo',path]);
  const input=readFileSync(path);
  for(const scheduler of ['activation','pull'] as const){
   const args=['-cpuflags','0','-f','rawvideo','-pixel_format',format,'-video_size',size,'-framerate','10','-i','/in','-vf','bwdif','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(path,args),actual=await candidate(input,args,scheduler),id=`${size} ${format} ${scheduler}`;
   if(message===null){expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());continue;}
   expect(expected.status,id).toBe(234);expect(expected.stderr,id).toContain(message);
   expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(234);expect(actual.commits,id).toBe(0);
   expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message});
  }
 }
},120000);
it('refuses unproven bwdif options, paths, decoded inputs and hardware variants before opening output',async()=>{
 const raw=sources.find(source=>source.name==='testsrc-yuv420p-16x12-10-5')!;
 const several='bwdif in graphs with several inputs, outputs, split or join filters is not implemented';
 const timed:readonly [readonly string[],string][]=[
  [['-vf','bwdif=enable=gt(n\\,1)'],'bwdif timeline (enable) is not implemented'],
  [['-vf','bwdif=threads=2'],'bwdif generic option threads is not implemented'],
  [['-vf','bwdif=mode=send_frame+1'],'Only numeric or named bwdif mode values are implemented'],
  [['-vf',"bwdif=\\'1\\'"],'Quoted or escaped bwdif options are not implemented'],
  [['-filter_complex','[0:v]split[a][b];[a]bwdif[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several],
  [['-filter_complex','[0:v]bwdif[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],several]
 ];
 for(const [options,message]of timed)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`;
  const expected=reference(join(root,raw.name),args.map(arg=>arg==='/other'?join(root,'other.out'):arg));expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  const actual=await candidate(inputs.get(raw.name)!,args,scheduler);
  expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // The media backend (linear, frame-graph and replay paths, and every decoded input such as H.264 or MJPEG) refuses bwdif.
 const media='bwdif is implemented only on the timed video backend with declared rawvideo input';
 for(const options of [['-vf','bwdif'],['-filter_complex','[0:v]bwdif=0[out]','-map','[out]'],['-vf','hflip,bwdif=deint=interlaced']] as const){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=options.join(' '),expected=reference(join(root,raw.name),args),actual=await candidate(inputs.get(raw.name)!,args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:media});
 }
 // -top flags the rawvideo frames interlaced (with a field order), which parity=auto and deint=interlaced read: the timed
 // backend does not accept it, so no frame reaching bwdif is ever flagged interlaced there.
 for(const chain of ['bwdif','bwdif=deint=interlaced'])for(const top of ['0','1']){
  const args=['-cpuflags','0',...declared(raw),'-top',top,'-i','/in','-vf',chain,'-c:v','rawvideo','-f','framecrc','/out'],id=`-top ${top} ${chain}`,expected=reference(join(root,raw.name),args);
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  for(const scheduler of ['activation','pull'] as const){
   const actual=await candidate(inputs.get(raw.name)!,args,scheduler);
   expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
   expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message:'Unsupported option: -top'});
  }
 }
 // An H.264 elementary stream and an MJPEG stream (frames Native deinterlaces) are refused before they are read.
 const h264=Buffer.concat(loadH264Corpus().find(row=>row.id==='poc-0')!.packets.map(packet=>Buffer.from(packet,'base64'))),h264Path=join(root,'poc-0.h264');writeFileSync(h264Path,h264);
 const mjpegPath=join(root,'testsrc.mjpeg');execFileSync(native,['-v','error','-y','-f','lavfi','-i','testsrc=size=32x24:rate=10','-frames:v','3','-c:v','mjpeg','-f','mjpeg',mjpegPath]);const mjpeg=readFileSync(mjpegPath);
 for(const [input,path,format]of [[h264,h264Path,'h264'],[mjpeg,mjpegPath,'mjpeg']] as const)for(const chain of ['bwdif','bwdif=0','bwdif=mode=send_field:parity=bff','bwdif=deint=interlaced']){
  const args=['-cpuflags','0','-f',format,'-i','/in','-vf',chain,'-c:v','rawvideo','-f','framecrc','/out'],id=`${format} ${chain}`,expected=reference(path,args),actual=await candidate(input,args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(expected.bytes!.toString().split('\n').filter(line=>/^0,/.test(line)).length,id).toBeGreaterThan(0);
  expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:media});
 }
 // The hardware variants (vf_bwdif_cuda.c, vf_bwdif_vulkan.c) are not in the pinned build, which fails 'No such filter'
 // (AVERROR_FILTER_NOT_FOUND); they are unknown filters here too, refused before any output opens on either backend.
 for(const chain of ['bwdif_cuda','bwdif_vulkan']){
  const args=['-cpuflags','0',...declared(raw),'-i','/in','-vf',chain,'-c:v','rawvideo','-f','framecrc','/out'],expected=reference(join(root,raw.name),args);
  expect(expected.status,chain).toBe(8);expect(expected.stderr,chain).toContain(`No such filter: '${chain}'`);
  for(const backend of ['activation','pull','media'] as const){
   const actual=await candidate(inputs.get(raw.name)!,args,backend),id=`${backend} ${chain}`;
   expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
   expect(actual.result.diagnostics.at(-1)?.message,id).toBe('Unsupported video filter');
  }
 }
},300000);
/** Every declared rawvideo format of the executable table: bwdif runs byte-exact where Native negotiates a storage here and is
 * refused by name, before output, where Native picks a format without one (gbrap from the packed RGB formats with alpha). */
it('negotiates the format Native picks from every executable rawvideo input, or refuses it by name',async()=>{
 const refused:string[]=[];
 for(const format of ['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp']){
  const path=join(root,`negotiation-${format}`);execFileSync(native,['-v','error','-y','-f','lavfi','-i','testsrc=size=8x8:rate=10','-frames:v','3','-pix_fmt',format,'-f','rawvideo',path]);
  const input=readFileSync(path),shown=spawnSync(native,['-hide_banner','-filter_threads','1','-f','rawvideo','-pixel_format',format,'-video_size','8x8','-framerate','10','-i',path,'-vf','bwdif,showinfo','-f','null','-'],{encoding:'utf8'});
  const picked=/fmt:([a-z0-9]+)/.exec(shown.stderr)?.[1];expect(picked,format).toBeDefined();
  for(const scheduler of ['activation','pull'] as const){
   const args=['-cpuflags','0','-f','rawvideo','-pixel_format',format,'-video_size','8x8','-framerate','10','-i','/in','-vf','bwdif','-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(path,args),actual=await candidate(input,args,scheduler),id=`${format} ${scheduler}`;
   expect(expected.status,id).toBe(0);
   if(picked==='gbrap'){
    if(scheduler==='activation')refused.push(format);
    expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
    expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:'bwdif in pixel format gbrap is not implemented'});
   }else{expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());}
  }
 }
 expect(refused).toEqual(['argb','rgba','abgr','bgra']);
},180000);
