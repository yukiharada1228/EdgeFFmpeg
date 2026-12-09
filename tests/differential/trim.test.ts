import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoBackendOptions,TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
import {pinnedPngEncoderReference,pinnedPngCliReference,hasPngEncoderReferencePin,hasPngCliReferencePin} from '../helpers/png-reference.js';
import {verifyPngProfile} from '../../tools/png-reference/verify.mjs';
const native=resolve('.build/reference/ffmpeg'),png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/** Declared rawvideo sources: 12 frames each, at two frame rates so time options rescale into 1/25 and 1/7 link time bases. */
export const sources=[{name:'yuv420p-25',format:'yuv420p',size:'8x6',rate:'25'},{name:'rgb24-7',format:'rgb24',size:'6x4',rate:'7'}] as const;
/** start/end, positional, pts, duration, frame numbers, negative start, empty and past-EOF selections, setpts on either side,
 * chained trims, aliases, greedy start/end and stateless frame operators on either side. */
export const chains=[
 'trim=start=0.12:end=0.4','trim=0.08:0.36','trim=start_pts=2:end_pts=7','trim=duration=0.2','trim=start_frame=3:end_frame=8',
 'trim=start=-0.1:end_frame=4','trim=start=5','trim=end_frame=0','trim=end=10','trim=start=0.1:end=0.3,setpts=PTS-STARTPTS',
 'setpts=PTS-STARTPTS,trim=start=0.08:duration=0.12','trim=start_frame=2,trim=end_frame=3','scale=4:4,trim=start=0.08:end=0.28',
 'trim=start_frame=1:end_frame=6,format=yuv444p','hflip,trim=end=0.2,vflip','trim=starti=0.04:endi=0.32:durationi=0.2',
 'setpts=PTS*2,trim=end_pts=9','trim=end=0.2:end_frame=7','trim=start=0.2:start_frame=2','trim=start_pts=3,setpts=PTS-STARTPTS,trim=end_frame=2'
] as const;
/** Input and output time options, frame limits and output CFR, whose tail follows the EOF status. */
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[[[],[]],[['-ss','0.08'],[]],[['-t','0.32'],[]],[['-ss','0.04','-t','0.2'],[]],[[],['-ss','0.08']],[[],['-t','0.2']],[[],['-to','0.28']],[[],['-frames:v','3']],[[],['-r','50']],[[],['-r','10']],[['-ss','0.04'],['-r','30']]];
let root='';const inputs=new Map<string,Buffer>();
function pattern(format:string,width:number,height:number,frames:number):Buffer{const bytes=pixelLayout(format,width,height).bytes,out=Buffer.alloc(bytes*frames);for(let i=0;i<out.length;i++)out[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;return out;}
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-trim-'));
 for(const source of sources){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pattern(source.format,width,height,12);writeFileSync(join(root,source.name),bytes);inputs.set(source.name,bytes);}
 // Image pipes for the media backend refusals, made by the pinned builds.
 for(const codec of ['bmp','pbm','qoi'])execFileSync(native,['-v','error','-y','-f','rawvideo','-pix_fmt','rgb24','-s','6x4','-framerate','25','-i',join(root,'rgb24-7'),'-pix_fmt',codec==='pbm'?'monob':'rgb24','-c:v',codec,'-f','image2pipe',join(root,codec)]);
 // The PNG profile is built with the pipe protocol only.
 if(hasPngEncoderReferencePin)writeFileSync(join(root,'png'),execFileSync(pinnedPngEncoderReference(),['-v','error','-f','rawvideo','-pix_fmt','rgb24','-s','6x4','-framerate','25','-i','pipe:0','-c:v','png','-f','image2pipe','pipe:1'],{input:inputs.get('rgb24-7')!}));
},60000);
afterAll(()=>{try{localReferenceIdentity();if(hasPngEncoderReferencePin)verifyPngProfile(process.cwd(),'encoder');if(hasPngCliReferencePin)verifyPngProfile(process.cwd(),'cli');}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:30000};
async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({png:{module:png},pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:256,scheduler:backend}}),budget});
 const result=await api.exec(args);return {result,bytes:Buffer.concat(chunks),opens,commits,reads};
}
function reference(binary:string,name:string,args:readonly string[]){
 if(binary!==native){const run=spawnSync(binary,['-v','error',...args.map(arg=>arg==='/in'?'pipe:0':arg==='/out'?'pipe:1':arg)],{input:readFileSync(join(root,name)),timeout:10000,maxBuffer:1<<20});return {status:run.status,bytes:run.status===0?run.stdout:null,stderr:String(run.stderr)};}
 const out=join(root,'reference.out');rmSync(out,{force:true});
 const run=spawnSync(binary,['-v','error','-y',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?out:arg)],{encoding:'utf8',timeout:10000});
 return {status:run.status,bytes:run.status===0?readFileSync(out):null,stderr:run.stderr};
}
/** Native results are shared by the scheduler runs of the same command. */
const cached=new Map<string,ReturnType<typeof reference>>(),memo=(name:string,args:readonly string[])=>{const key=name+'\0'+args.join('\0');let result=cached.get(key);if(!result){result=reference(native,name,args);cached.set(key,result);}return result;};
const declared=(source:typeof sources[number])=>['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];
const outputs=[['-c:v','rawvideo','-f','framecrc'],['-c:v','rawvideo','-f','rawvideo']] as const;
it.each(['pull','producer','activation','read-frames','queued','scheduled'] as const)('matches Native trim through -vf and -filter_complex on the %s scheduler',async scheduler=>{
 const failures:string[]=[];let checked=0,nativeFailures=0;
 for(const source of sources)for(const chain of chains)for(const [before,after]of times)for(const [index,output]of outputs.entries()){
  // -filter_complex covers half of the rows so both entry points see every chain and time profile.
  const complex=(chains.indexOf(chain)+times.findIndex(time=>time[0]===before&&time[1]===after)+index)%2===1;
  const filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
  const args=['-cpuflags','0',...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...output,'/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${source.name} ${args.join(' ')}`;
  checked++;
  if(expected.status!==0){nativeFailures++;if(actual.result.exitCode!==expected.status)failures.push(`${id}: native ${expected.status}, candidate ${actual.result.exitCode}`);continue;}
  if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
  if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===0?'utf8':'hex').slice(0,900)}\n--\n${actual.bytes.toString(index===0?'utf8':'hex').slice(0,900)}`);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect([checked,nativeFailures]).toEqual([sources.length*chains.length*times.length*outputs.length,0]);
},900000);
/** Native ff_filter_opt_parse whitespace, trailing separators, aliases and overrides. */
export const syntax=['trim=start=-9223372036854:end_frame=3','trim=end=9223372036854','trim=endi=9223372036855ms','trim=0.08:','trim=start=0.08:','trim=0.08:0.3:,hflip','trim=0.08 :0.3',' trim = start = 0.1 : end_frame = 6 :','trim=start_frame= 2','trim=start=- 0.1:end=0.3','trim=start=--1.95:end=0.3','trim=end_frame = 5 :start = 0.05','trim=start=0.1:start=0.2:starti=0.04','trim=0.04:0.2:0:0:0:1:3','trim=','trim'];
it('matches Native trailing separators, option whitespace and positional values',async()=>{
 const source=sources[0];
 for(const chain of syntax)for(const scheduler of ['pull','producer'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(native,source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,id).toBe(0);expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
 }
},120000);
it('fails invalid trim options in both builds with the Native exit code before opening output',async()=>{
 const source=sources[0];
 const rows:readonly [string,number][]=[['trim=foo=1',8],['trim=end_frame=-1',222],['trim=start_frame=-2',222],['trim=duration=-1',222],['trim=duration=abc',234],['trim=start=',234],['trim=:1',234],['trim=start_pts=',234],['trim=1:2:3:4:5:6:7:8',234],['trim=start=1::end=2',234],['trim=end_frame=-1:1',234],['trim=foo=1:end_frame=-1',8],['trim=end_frame=-1:end_frame=5',222],
  // av_parse_time overflow is ERANGE (222), not EINVAL; values just inside int64 microseconds run in both builds.
  ['trim=start=9999999999999',222],['trim=end=99999999999999999999',222],['trim=end=99999999999999999999x',222],['trim=start=-9999999999999:end_frame=3',222],['trim=duration=9223372036854.775808',222],['trim=durationi=9223372036854775808us',222],['trim=start=-9223372036854.775808',222],['trim=start=9999999999999:foo=1',222]];
 for(const [chain,status]of rows)for(const scheduler of ['pull','producer'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(native,source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler);
  expect(expected.status,chain).toBe(status);expect(actual.result.exitCode,`${chain}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect(actual.opens,chain).toBe(0);expect(actual.result.diagnostics.at(-1)?.code,chain).toBe('invalid-arguments');
 }
 // Native fails these too; the candidate refuses them as unimplemented.
 for(const chain of ['trim=enable=1','trim=start=abc:1']){const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-c:v','rawvideo','-f','rawvideo','/out'];expect(reference(native,source.name,args).status,chain).not.toBe(0);const actual=await candidate(inputs.get(source.name)!,args,'pull');expect(actual.result.exitCode,chain).not.toBe(0);expect(actual.opens,chain).toBe(0);}
},120000);
it('refuses unproven trim combinations before opening output while Native succeeds',async()=>{
 const raw=sources[0],timed:readonly [readonly string[],string][]=[
  [['-vf','trim=start_pts=1.5'],'Only integer trim start_pts values are implemented'],
  [['-vf','trim=end_frame=1e3'],'Only integer trim end_frame values are implemented'],
  [['-vf','trim=end_pts=9007199254740993'],'trim end_pts beyond 2^53 is not implemented'],
  [['-vf',"trim=start=\\'0.1\\'"],'Quoted or escaped trim options are not implemented'],
  [['-filter_complex','[0:v]split[a][b];[a]trim=end_frame=3[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],'trim in graphs with several inputs, outputs, split or join filters is not implemented'],
  [['-filter_complex','[0:v]trim=end_frame=3[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],'trim in graphs with several inputs, outputs, split or join filters is not implemented']
 ];
 for(const [options,message]of timed)for(const scheduler of ['pull','producer'] as const){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`,expected=reference(native,raw.name,args.map(arg=>arg==='/other'?join(root,'other.out'):arg)),actual=await candidate(inputs.get(raw.name)!,args,scheduler);
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).not.toBe(0);expect(actual.opens,id).toBe(0);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // The media backend's linear, frame-graph and replay paths: rawvideo, image pipes, -filter_complex and several inputs.
 const media:[string,string,readonly string[],readonly string[]][]=[
  [native,raw.name,declared(raw),['-vf','trim=end_frame=3']],
  [native,raw.name,declared(raw),['-filter_complex','[0:v]trim=start_frame=1[out]','-map','[out]']],
  [native,'bmp',['-f','image2pipe','-framerate','25'],['-vf','trim=start_frame=1:end_frame=3']],
  [native,'pbm',['-f','image2pipe','-framerate','7'],['-vf','hflip,trim=end=0.5']],
  [native,'qoi',['-f','image2pipe'],['-vf','trim=start=0.04,setpts=PTS-STARTPTS']],
  [native,'bmp',['-f','bmp_pipe'],['-vf','trim=duration=0.08']],
  // The PNG profiles have no png_pipe demuxer, so the decoder is named.
  ...(hasPngEncoderReferencePin&&hasPngCliReferencePin?[[pinnedPngCliReference(),'png',['-f','image2pipe','-c:v','png','-framerate','7'],['-vf','trim=start_frame=1']] as [string,string,readonly string[],readonly string[]],[pinnedPngCliReference(),'png',['-f','image2pipe','-c:v','png','-framerate','25'],['-vf','scale=4:4,trim=end_frame=2']] as [string,string,readonly string[],readonly string[]]]:[])
 ];
 for(const [binary,name,before,options]of media){
  const args=['-cpuflags','0',...before,'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=`${name} ${options.join(' ')}`,expected=reference(binary,name,args),actual=await candidate(readFileSync(join(root,name)),args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).not.toBe(0);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:'trim is implemented only on the timed video backend with declared rawvideo input'});
 }
},120000);
