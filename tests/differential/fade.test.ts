import {afterAll,beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoBackendOptions,TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {filterTopologyNames,supportsVideoPath} from '@edge-ffmpeg/avfilter';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
// Video fade (packages/avfilter/src/video-ops/fade.ts) through the CLI backends against the pinned Native build.
const native=resolve('.build/reference/ffmpeg'),png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/** Every executable fade format plus gray (negotiated to yuv444p, or to an alpha format with alpha=1), 40 frames each. */
export const formats=['gray','yuv420p','yuv422p','yuv444p','yuva420p','rgb24','bgr24','argb','abgr','rgba','bgra','gbrp'] as const;
export const sizes=[{size:'8x6',rate:'25'},{size:'7x5',rate:'7'}] as const;
export const sources=formats.flatMap(format=>sizes.map(({size,rate})=>({name:`${format}-${size}`,format,size,rate})));
/** Frame and time fades, the mixed start/fade modes, nb_frames=1, starts beyond the stream end, start_time and duration that
 * round to 0 ticks at 1/25 (the frame path with nb_frames 0, and an unlatched start), the int start_frame + nb_frames wrap,
 * alpha, and fade after trim/setpts/pad, before hflip and chained. */
export const chains=[
 'fade=in:0:10','fade=out:5:8','fade=t=in:s=3:n=1','fade=st=0.2:d=0.4','fade=out:st=1:d=0.5','fade=in:st=0.5:n=5','fade=in:s=2:d=0.3',
 'fade=in:alpha=1:n=6','fade=s=100:n=5','fade=out:s=100','fade=d=0.00001:s=3','fade=st=0.00001:n=4','fade=st=0.2:n=2147483647',
 'trim=start_frame=3,setpts=PTS-STARTPTS,pad=iw+2:ih+2:1:1,fade=in:0:25','fade=out:2:4,hflip','fade=in:0:6,fade=out:st=0.6:d=0.4'
] as const;
/** Input and output time options around the fade windows and frame limits. */
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[[[],[]],[['-ss','0.2'],[]],[[],['-ss','0.3','-t','0.6']],[['-t','1.2'],[]],[[],['-frames:v','7']]];
let root='';const inputs=new Map<string,Buffer>();
function pattern(format:string,width:number,height:number,frames:number):Buffer{const bytes=pixelLayout(format,width,height).bytes,out=Buffer.alloc(bytes*frames);for(let i=0;i<out.length;i++)out[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;return out;}
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-fade-'));
 for(const source of sources){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pattern(source.format,width,height,40);writeFileSync(join(root,source.name),bytes);inputs.set(source.name,bytes);}
 const deep=pattern('gray16be',8,6,4);writeFileSync(join(root,'gray16be-8x6'),deep);inputs.set('gray16be-8x6',deep);
 for(const codec of ['bmp','qoi'])execFileSync(native,['-v','error','-y','-f','rawvideo','-pix_fmt','rgb24','-s','8x6','-framerate','25','-i',join(root,'rgb24-8x6'),'-frames:v','4','-c:v',codec,'-f','image2pipe',join(root,codec)]);
},60000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:30000};
async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({png:{module:png},pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:256,scheduler:backend}}),budget});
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
/** Formats Native negotiates for fade=alpha=1 that are not executable here (yuva422p from yuv422p, yuva444p from yuv444p): the candidate refuses. */
const alphaRefusal=/^fade pixel format (yuva422p|yuva444p) is not implemented$/;
/** The pad formats: argb, abgr and gbrp sources are refused by pad, so the pad chain skips them. */
const padSkips=new Set(['argb','abgr','gbrp']);
const schedulers=[['activation',1],['pull',1],['producer',4],['read-frames',4],['queued',4],['scheduled',4]] as const;
it.each(schedulers)('matches Native fade through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0,refused=0,row=0;
 for(const source of sources)for(const chain of chains)for(const [before,after]of times){
  if(chain.includes('pad=')&&padSkips.has(source.format))continue;
  if(row++%stride||scheduler==='pull'&&!filterTopologyNames(chain).every(name=>supportsVideoPath(name,'timed')))continue;
  // framecrc and rawvideo alternate, as do -vf and -filter_complex, so both outputs and entry points see every chain.
  const index=(chains.indexOf(chain)+sources.indexOf(source)+times.findIndex(time=>time[0]===before&&time[1]===after))%2,complex=(chains.indexOf(chain)+sources.indexOf(source))%2===1;
  const filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
  const args=['-cpuflags','0',...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...outputs[index]!,'/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${source.name} ${args.join(' ')}`;
  checked++;
  if(expected.status!==0){failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);continue;}
  const last=actual.result.diagnostics.at(-1);
  if(actual.result.exitCode===1&&chain.includes('alpha=1')&&last?.code==='unsupported-filter'&&alphaRefusal.test(last.message)&&actual.opens===0){refused++;continue;}
  if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
  if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===0?'utf8':'hex').slice(0,900)}\n--\n${actual.bytes.toString(index===0?'utf8':'hex').slice(0,900)}`);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 const total=sources.length*chains.length*times.length-padSkips.size*sizes.length*times.length;
 expect(checked).toBe(Math.ceil(total/stride));
 // Only yuv422p and yuv444p sources negotiate an alpha format without frames here.
 expect(refused).toBeLessThanOrEqual(Math.ceil(2*sizes.length*times.length/stride));
},1800000);
/** fade=st=0.2:d=0.4 and the mixed modes on a 1/90000 link: frames every 3600 ticks (25 fps), VFR output. */
it('matches Native time fades on a 1/90000 link time base',async()=>{
 const source={name:'yuv420p-8x6',format:'yuv420p',size:'8x6',rate:'90000'};
 for(const chain of ['fade=st=0.2:d=0.4','fade=out:st=1:d=0.5','fade=in:st=0.5:n=5','fade=in:s=2:d=0.3','fade=d=0.000001:s=3'])for(const scheduler of ['activation','pull','producer'] as const)for(const [index,output]of outputs.entries()){
  const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',`setpts=N*3600,${chain}`,'-fps_mode','vfr','-bitexact',...output,'/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);
  expect(actual.bytes.toString(index===0?'utf8':'hex'),id).toBe(expected.bytes!.toString(index===0?'utf8':'hex'));
 }
},300000);
/** Native ff_filter_opt_parse whitespace, trailing separators, aliases, shorthand, overrides and the option value forms. */
export const syntax=['fade=in:0:10:','fade=t=out:s=2:n=3:','fade = in : 1 : 4','fade=type=1:start_frame=2:nb_frames=4','fade=t=0:s=1:n=3:t=out','fade=in:0:5:0:0:0:black',
 'fade=out:0:5:no:0.04:0.2:0x000000','fade=in:alpha=:n=3','fade=c=#000000FF:n=4','fade=c=black@1:n=4','fade=out:n=max','fade=s=min:n=default','fade=s=none:n=3','fade=t=-0:n=+3:s=007',
 'fade=st=0.2:d=200ms','fade=alpha=YES:n=5','fade=alpha=off:n=5','fade=st=1:st=0:n=3','fade=d=0:n=3','fade=','fade'];
it('matches Native fade option syntax, aliases and last-wins overrides',async()=>{
 const source=sources.find(source=>source.name==='yuva420p-8x6')!;
 for(const chain of syntax)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
 }
},180000);
/** Option errors with the Native status and message. */
export const errors:readonly (readonly [string,number,string])[]=[
 ['fade=bogus=1',8,"Error applying option 'bogus' to filter 'fade': Option not found"],
 ['fade=in:0:10:foo=2',8,"Error applying option 'foo' to filter 'fade': Option not found"],
 ['fade=n=0',222,"Error applying option 'n' to filter 'fade': Result too large"],
 ['fade=nb_frames=-3',222,"Error applying option 'nb_frames' to filter 'fade': Result too large"],
 ['fade=in:0:0',222,"Error applying option 'nb_frames' to filter 'fade': Result too large"],
 ['fade=n=2147483648',222,"Error applying option 'n' to filter 'fade': Result too large"],
 ['fade=s=-1',222,"Error applying option 's' to filter 'fade': Result too large"],
 ['fade=s=all',222,"Error applying option 's' to filter 'fade': Result too large"],
 ['fade=n=none',222,"Error applying option 'n' to filter 'fade': Result too large"],
 ['fade=type=2',222,"Error applying option 'type' to filter 'fade': Result too large"],
 ['fade=st=-1',222,"Error applying option 'st' to filter 'fade': Result too large"],
 ['fade=d=-0.5',222,"Error applying option 'd' to filter 'fade': Result too large"],
 ['fade=n=inf',222,"Error applying option 'n' to filter 'fade': Result too large"],
 ['fade=s=infinity',222,"Error applying option 's' to filter 'fade': Result too large"],
 ['fade=t=inf',222,"Error applying option 't' to filter 'fade': Result too large"],
 ['fade=n=INF',222,"Error applying option 'n' to filter 'fade': Result too large"],
 ['fade=s=Inf',222,"Error applying option 's' to filter 'fade': Result too large"],
 ['fade=t=Infinity',222,"Error applying option 't' to filter 'fade': Result too large"],
 ['fade=n=infk',222,"Error applying option 'n' to filter 'fade': Result too large"],
 ['fade=s=INFdB',222,"Error applying option 's' to filter 'fade': Result too large"],
 ['fade=t=infKiB',222,"Error applying option 't' to filter 'fade': Result too large"],
 ['fade=n=constructor',234,"Error applying option 'n' to filter 'fade': Invalid argument"],
 ['fade=n=hasOwnProperty',234,"Error applying option 'n' to filter 'fade': Invalid argument"],
 ['fade=s=toString',234,"Error applying option 's' to filter 'fade': Invalid argument"],
 ['fade=t=valueOf',234,"Error applying option 't' to filter 'fade': Invalid argument"],
 ['fade=t=__proto__',234,"Error applying option 't' to filter 'fade': Invalid argument"],
 ['fade=s=isPrototypeOf',234,"Error applying option 's' to filter 'fade': Invalid argument"],
 ['fade=n=infin',234,"Error applying option 'n' to filter 'fade': Invalid argument"],
 ['fade=t=inf2',234,"Error applying option 't' to filter 'fade': Invalid argument"],
 ['fade=n=nan',234,"Error applying option 'n' to filter 'fade': Invalid argument"],
 ['fade=s=NaN',234,"Error applying option 's' to filter 'fade': Invalid argument"],
 ['fade=d=constructor',234,"Error applying option 'd' to filter 'fade': Invalid argument"],
 ['fade=d=abc',234,"Error applying option 'd' to filter 'fade': Invalid argument"],
 ['fade=start_time=1x',234,"Error applying option 'start_time' to filter 'fade': Invalid argument"],
 ['fade=type=foo',234,"Error applying option 'type' to filter 'fade': Invalid argument"],
 ['fade=t=',234,"Error applying option 't' to filter 'fade': Invalid argument"],
 ['fade=s=in',234,"Error applying option 's' to filter 'fade': Invalid argument"],
 ['fade=alpha=2',234,"Error applying option 'alpha' to filter 'fade': Invalid argument"],
 ['fade=alpha=auto',234,"Error applying option 'alpha' to filter 'fade': Invalid argument"],
 ['fade=alpha=1.0',234,"Error applying option 'alpha' to filter 'fade': Invalid argument"],
 ['fade=c=0x00000',234,"Error applying option 'c' to filter 'fade': Invalid argument"],
 ['fade=color=#00000g',234,"Error applying option 'color' to filter 'fade': Invalid argument"],
 ['fade=c=black@2',234,"Error applying option 'c' to filter 'fade': Invalid argument"],
 ['fade=t=in:5',234,"No option name near '5'"],
 ['fade=in:0:10:alpha=1:5',234,"No option name near '5'"],
 ['fade=in:0:10:0:0:0:black:9',234,"No option name near '9'"],
 ['fade=bogus=1:n=0',8,"Error applying option 'bogus' to filter 'fade': Option not found"]
];
it('fails invalid fade options in both builds with the Native status and message before opening output',async()=>{
 const source=sources.find(source=>source.name==='yuv420p-8x6')!;
 for(const [chain,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const complex=scheduler==='pull',args=['-cpuflags','0',...declared(source),'-i','/in',...(complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,id).toBe(status);expect(expected.stderr,id).toContain(message);
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message});
 }
},180000);
it('refuses unproven fade combinations before opening output while Native succeeds',async()=>{
 const raw=sources.find(source=>source.name==='yuv420p-8x6')!,yuv444=sources.find(source=>source.name==='yuv444p-7x5')!,yuv422=sources.find(source=>source.name==='yuv422p-8x6')!,deep={name:'gray16be-8x6',format:'gray16be',size:'8x6',rate:'25'};
 const black='Only black fade colors are implemented',several='fade in graphs with several inputs, outputs, split or join filters is not implemented';
 const timed:readonly [{readonly name:string;readonly format:string;readonly size:string;readonly rate:string},readonly string[],string][]=[
  [raw,['-vf','fade=c=red'],black],[raw,['-vf','fade=color=white:n=3'],black],[raw,['-vf','fade=c=0x102030'],black],[raw,['-vf','fade=c=black@0.5'],black],[raw,['-vf','fade=c=#000000fe'],black],[raw,['-vf','fade=c=BLACK'],black],
  [raw,['-vf','fade=in:0:5:enable=gte(n\\,2)'],'fade generic option enable is not implemented'],
  [raw,['-vf','fade=in:0:5:threads=2'],'fade generic option threads is not implemented'],
  [raw,['-vf',"fade=t=\\'out\\'"],'Quoted or escaped fade options are not implemented'],
  [raw,['-vf','fade=n=1.5'],'Only integer fade n values are implemented'],
  [raw,['-vf','fade=t=in+1'],'Only integer fade t values are implemented'],
  [raw,['-vf','fade=s=PI'],'Only integer fade s values are implemented'],
  [deep,['-vf','fade=n=3'],'fade pixel format yuv444p16le is not implemented'],
  [yuv422,['-vf','fade=alpha=1:n=3'],'fade pixel format yuva422p is not implemented'],
  [yuv444,['-vf','fade=alpha=1:n=3'],'fade pixel format yuva444p is not implemented'],
  [raw,['-filter_complex','[0:v]split[a][b];[a]fade=n=3[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several],
  [raw,['-filter_complex','[0:v]fade=n=3[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],several]
 ];
 for(const [source,options,message]of timed)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`,expected=reference(source.name,args.map(arg=>arg==='/other'?join(root,'other.out'):arg)),actual=await candidate(inputs.get(source.name)!,args,scheduler);
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // The media backend's linear, frame-graph and replay paths: rawvideo, image pipes and -filter_complex.
 const media:[string,readonly string[],readonly string[]][]=[
  [raw.name,declared(raw),['-vf','fade=in:0:3']],
  [raw.name,declared(raw),['-filter_complex','[0:v]fade=out:1:2[out]','-map','[out]']],
  ['bmp',['-f','image2pipe','-framerate','25'],['-vf','fade=in:0:3']],
  ['qoi',['-f','image2pipe'],['-vf','hflip,fade=out:0:2']]
 ];
 for(const [name,before,options]of media){
  const args=['-cpuflags','0',...before,'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=`${name} ${options.join(' ')}`,expected=reference(name,args),actual=await candidate(readFileSync(join(root,name)),args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:'fade is implemented only on the timed video backend with declared rawvideo input'});
 }
},180000);
