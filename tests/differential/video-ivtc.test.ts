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
// The inverse telecine filters fieldmatch, decimate and detelecine (packages/avfilter/src/video-ivtc.ts,
// video-ops/{fieldmatch,decimate,detelecine}.ts) through the CLI backends against the pinned Native build. Inputs are
// telecined by the pinned build itself (telecine over testsrc, testsrc2, moving noise and a scene cut), declared as
// 30000/1001 rawvideo; every Native run pins one filter thread.
const native=resolve('.build/reference/ffmpeg');
/** 24000/1001 lavfi content, telecined (3:2 unless stated), in four layouts and three sizes, cut to 0-30 telecined frames. */
const contents={
 bars:'testsrc=size=%s:rate=24000/1001',
 moving:'testsrc2=size=%s:rate=24000/1001',
 noise:"cellauto=size=%s:rate=24000/1001:rule=110,format=gray,geq=lum='mod(X*37+Y*91+N*53+random(0)*255\\,256)'",
 cut:"testsrc=size=%s:rate=24000/1001,geq=lum='if(gt(N\\,7)\\,255-lum(X\\,Y)\\,lum(X\\,Y))':cb='cb(X\\,Y)':cr='cr(X\\,Y)'",
} as const;
type Content=keyof typeof contents;
const formats=['yuv420p','yuv422p','yuv444p','gray'] as const;
const sizes=['64x48','48x36','40x20'] as const;
const counts=[0,1,2,5,12,30] as const;
const patterns=['23','3322','2'] as const;
const sources=(Object.keys(contents) as Content[]).flatMap(content=>formats.flatMap(format=>sizes.flatMap(size=>counts.flatMap(frames=>patterns.filter(pattern=>pattern==='23'||frames===12).map(pattern=>({name:`${content}-${format}-${size}-${frames}-${pattern}`,content,format,size,frames,pattern}))))));
type Source=typeof sources[number];
let root='';const inputs=new Map<string,Buffer>();
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-ivtc-'));
 for(const source of sources){
  const path=join(root,source.name);
  if(source.frames===0){writeFileSync(path,Buffer.alloc(0));inputs.set(source.name,Buffer.alloc(0));continue;}
  const lavfi=contents[source.content].replace('%s',source.size);
  // telecine runs at the lavfi clock (24000/1001); the output is declared 30000/1001 below whatever the pattern gives.
  execFileSync(native,['-v','error','-y','-filter_threads','1','-f','lavfi','-i',lavfi,'-frames:v',String(source.frames),'-vf',`format=${source.format==='gray'?'gray':source.format},telecine=pattern=${source.pattern}`,'-pix_fmt',source.format,'-f','rawvideo',path]);
  inputs.set(source.name,readFileSync(path));
 }
},600000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:64*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:120000};
async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:process.arch==='arm64'?'darwin-arm64':'linux-x64',maxEvents:8192,scheduler:backend}}),budget});
 const result=await api.exec(args);return {result,bytes:Buffer.concat(chunks),opens,commits,reads};
}
/**
 * vf_detelecine.c hands its two reused output buffers on without copy-on-write, so the encoder thread races the next
 * filter_frame and Native's own framecrc differs from run to run. A copy filter after each detelecine snapshots the frame
 * in the filter thread at emission, which is the output defined here (the rows below only place detelecine before the
 * output or pass-through nodes; anything else is refused).
 */
const snapshot=(arg:string)=>arg.replace(/(detelecine(?:=[^,;[]*)?)/g,'$1,copy');
function reference(path:string,args:readonly string[]){
 const out=join(root,'reference.out');rmSync(out,{force:true});
 const run=spawnSync(native,['-v','error','-y','-filter_threads','1',...args.map(arg=>arg==='/in'?path:arg==='/out'?out:snapshot(arg))],{encoding:'utf8',timeout:60000,killSignal:'SIGKILL'});
 let bytes:Buffer|null=null;if(run.status===0)bytes=existsSync(out)?readFileSync(out):Buffer.alloc(0);
 return {status:run.status,bytes,stderr:run.stderr};
}
const declared=(source:{format:string;size:string})=>['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate','30000/1001'];
const outputs=[['-c:v','rawvideo','-f','framecrc'],['-c:v','rawvideo','-f','rawvideo'],['-c:v','rawvideo','-enc_time_base','filter','-f','framecrc']] as const;
async function compare(chain:string,source:Source,time:readonly [readonly string[],readonly string[]],index:number,complex:boolean,scheduler:TimedVideoScheduler,failures:string[]){
 const [before,after]=time,filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
 const args=[...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...outputs[index]!,'/out'],expected=reference(join(root,source.name),args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${source.name} ${args.join(' ')}`;
 if(expected.status!==0){failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);return;}
 if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);return;}
 if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===1?'hex':'utf8').slice(0,900)}\n--\n${actual.bytes.toString(index===1?'hex':'utf8').slice(0,900)}`);
}
/** Matching modes, parities, scene change and comb matching variants, exclusion bands, thresholds and block sizes;
 * decimate cycles and thresholds; detelecine patterns, parities and start frames; the classic IVTC chains. */
export const chains=[
 'fieldmatch','fieldmatch=order=tff','fieldmatch=order=bff','fieldmatch=mode=pc','fieldmatch=mode=pc_u','fieldmatch=mode=pc_n_ub','fieldmatch=mode=pcn','fieldmatch=mode=pcn_ub',
 'fieldmatch=field=top','fieldmatch=order=tff:field=bottom','fieldmatch=mchroma=0','fieldmatch=y0=8:y1=20','fieldmatch=scthresh=0.5','fieldmatch=scthresh=100','fieldmatch=combmatch=none','fieldmatch=combmatch=full',
 'fieldmatch=combmatch=full:mode=pc','fieldmatch=combmatch=full:mode=pcn_ub:chroma=1','fieldmatch=cthresh=-1:combmatch=full','fieldmatch=cthresh=0:combmatch=full:combpel=20','fieldmatch=chroma=1:combmatch=full',
 'fieldmatch=blockx=4:blocky=4:combpel=4:combmatch=full','fieldmatch=blockx=8:blocky=8:combpel=0:combmatch=full:mode=pc_n_ub','fieldmatch=blockx=32:blocky=16:combpel=300:combmatch=full',
 'decimate','decimate=cycle=2','decimate=cycle=25','decimate=cycle=4:dupthresh=0','decimate=dupthresh=100','decimate=scthresh=0','decimate=scthresh=100:dupthresh=0','decimate=blockx=4:blocky=4','decimate=blockx=512:blocky=256','decimate=chroma=0','decimate=blockx=8:blocky=64:cycle=3',
 'detelecine','detelecine=first_field=bottom','detelecine=pattern=3322','detelecine=pattern=32','detelecine=pattern=1','detelecine=pattern=9','detelecine=pattern=02','detelecine=pattern=0230','detelecine=start_frame=1','detelecine=pattern=3322:start_frame=3','detelecine=b:pattern=2332:start_frame=2',
 'fieldmatch,decimate','fieldmatch=order=tff:combmatch=full,decimate','fieldmatch,yadif=deint=interlaced,decimate','fieldmatch=order=bff:mode=pcn,decimate=cycle=5:chroma=0','detelecine,setpts=PTS+1,format=gbrp',
 'setfield=tff,fieldmatch','setfield=bff,fieldmatch,separatefields','fieldmatch,setpts=PTS*2+INTERLACED','telecine,fieldmatch,decimate','setpts=PTS-STARTPTS,detelecine=pattern=3322','hflip,detelecine=b','hflip,fieldmatch,vflip','fieldmatch,fps=20','trim=start_frame=3,detelecine=start_frame=1','detelecine,trim=start_frame=2,setfield=tff'
] as const;
const times:readonly (readonly [readonly string[],readonly string[]])[]=[[[],[]],[['-ss','0.1'],[]],[[],['-t','0.5']],[[],['-frames:v','7']],[[],['-r','10']],[[],['-fps_mode','vfr']],[[],['-fps_mode','passthrough']]];
const schedulers=[['activation',1],['pull',1],['producer',3],['read-frames',3],['queued',3],['scheduled',3]] as const;
const rows=chains.flatMap((chain,c)=>times.flatMap((time,t)=>[0,1].map(k=>{// Every chain fits every source (even heights above blocky / 2; gray converts to yuv444p for fieldmatch, as in Native).
 const candidates=sources.filter(source=>source.frames>=5);return {chain,time,source:candidates[(c*11+t*7+k*131)%candidates.length]!,index:(c+t+k)%3,complex:(c+k)%2===1};})));
it.each(schedulers)('matches Native inverse telecine filters through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0;
 for(const [row,entry]of rows.entries()){if(row%stride)continue;checked++;await compare(entry.chain,entry.source,entry.time,entry.index,entry.complex,scheduler,failures);}
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');
 expect(checked).toBe(Math.ceil(rows.length/stride));
},3600000);
/** Every filter on every source it fits. */
it('matches Native inverse telecine filters on every source for the scoped spellings',async()=>{
 const failures:string[]=[];let checked=0;
 for(const source of sources)for(const [k,chain]of ['fieldmatch','decimate','detelecine','fieldmatch=combmatch=full:mode=pc_n_ub:chroma=1,decimate=cycle=4'].entries()){
  checked++;await compare(chain,source,[[],[]],k%3,false,k%2?'pull':'activation',failures);
 }
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');expect(checked).toBeGreaterThan(900);
},3600000);
/** Native ff_filter_opt_parse whitespace, positional order, overrides, unit constants and the numeric option forms. */
export const syntax=['fieldmatch=tff','fieldmatch=bff:pcn','fieldmatch=-1:pc_u:0:top:0:4:12:5.5:full:none:12:1:8:8:10','fieldmatch= order = tff ','fieldmatch=order=tff:order=auto','fieldmatch=mode=5',
 'fieldmatch=field=1:mchroma=false','fieldmatch=combmatch=2:cthresh=max','fieldmatch=scthresh=1e1','fieldmatch=combpel=min:combmatch=full','fieldmatch=chroma=yes:combmatch=full',
 'decimate=3','decimate=4:2.5:20:16:16:0:0:0','decimate=cycle=max','decimate=dupthresh=1e0:scthresh=.5','decimate=chroma=off','decimate= cycle = 3 ','decimate=cycle=2:cycle=6',
 'detelecine=1','detelecine=b:32','detelecine=t:3322:2','detelecine=start_frame=max:pattern=9999','detelecine=first_field=bottom:first_field=top','detelecine= pattern = 23 '];
it('matches Native inverse telecine option syntax, shorthand and last-wins overrides',async()=>{
 const failures:string[]=[];
 for(const chain of syntax)for(const [k,name]of ['moving-yuv420p-64x48-30-23','bars-yuv444p-48x36-12-23'].entries())await compare(chain,sources.find(source=>source.name===name)!,[[],[]],k,false,k?'pull':'activation',failures);
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');
},600000);
/** Option, init and configuration errors with the Native status and message. */
export const errors:readonly (readonly [string,number,string])[]=[
 ['fieldmatch=blockx=6',234,'blockx and blocky settings must be power of two'],['fieldmatch=blocky=24',234,'blockx and blocky settings must be power of two'],
 ['fieldmatch=combpel=300',234,'Combed pixel should not be larger than blockx x blocky'],['fieldmatch=order=2',222,"Error applying option 'order' to filter 'fieldmatch': Result too large"],
 ['fieldmatch=mode=foo',234,"Error applying option 'mode' to filter 'fieldmatch': Invalid argument"],['fieldmatch=blockx=2',222,"Error applying option 'blockx' to filter 'fieldmatch': Result too large"],
 ['fieldmatch=cthresh=256',222,"Error applying option 'cthresh' to filter 'fieldmatch': Result too large"],['fieldmatch=scthresh=101',222,"Error applying option 'scthresh' to filter 'fieldmatch': Result too large"],
 ['fieldmatch=mchroma=2',234,"Error applying option 'mchroma' to filter 'fieldmatch': Invalid argument"],['fieldmatch=foo=1',8,"Error applying option 'foo' to filter 'fieldmatch': Option not found"],
 ['fieldmatch=enable=1',176,"Timeline ('enable' option) not supported with filter 'fieldmatch'"],
 ['decimate=cycle=1',222,"Error applying option 'cycle' to filter 'decimate': Result too large"],['decimate=cycle=26',222,"Error applying option 'cycle' to filter 'decimate': Result too large"],
 ['decimate=blockx=12',234,'blockx and blocky settings must be power of two'],['decimate=dupthresh=-1',222,"Error applying option 'dupthresh' to filter 'decimate': Result too large"],
 ['decimate=mixed=x',234,"Error applying option 'mixed' to filter 'decimate': Invalid argument"],['decimate=enable=1',176,"Timeline ('enable' option) not supported with filter 'decimate'"],
 ['detelecine=pattern=',183,'No pattern provided.'],['detelecine=pattern=2a',183,'Provided pattern includes non-numeric characters.'],['detelecine=start_frame=5',183,'Provided start_frame is too big.'],
 ['detelecine=pattern=00',183,'Provided start_frame is too big.'],['detelecine=start_frame=14',222,"Error applying option 'start_frame' to filter 'detelecine': Result too large"],
 ['detelecine=first_field=2',222,"Error applying option 'first_field' to filter 'detelecine': Result too large"],['detelecine=enable=1',176,"Timeline ('enable' option) not supported with filter 'detelecine'"],
 ['setpts=PTS*2:strip_fps=1,decimate',234,'The input needs a constant frame rate; current rate of 1/0 is invalid'],['setpts=PTS*2:strip_fps=1,detelecine',234,'The input needs a constant frame rate; current rate of 1/0 is invalid']
];
it('fails invalid inverse telecine options with the Native status and message before opening output',async()=>{
 const source=sources.find(source=>source.name==='bars-yuv422p-64x48-5-23')!;
 for(const [chain,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const args=[...declared(source),'-i','/in',...(scheduler==='pull'?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(join(root,source.name),args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,id).toBe(status);expect(expected.stderr,id).toContain(message.replace(/^Error applying option .*: Invalid argument$/,'Invalid argument'));
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1)!.message,id).toContain(message);
 }
},300000);
it('refuses unproven inverse telecine options, shapes, formats and paths before opening output while Native succeeds',async()=>{
 const several=(name:string)=>`${name} in graphs with several inputs, outputs, split or join filters is not implemented`;
 const cases:readonly [string,readonly string[],string][]=[
  ['bars-yuv420p-64x48-12-23',['-filter_complex','[0:v]fieldmatch=combdbg=pcn[out]','-map','[out]'],'fieldmatch combdbg=pcn and combdbg=pcnub are not implemented'],
  ['bars-yuv420p-64x48-12-23',['-vf','fieldmatch=combdbg=pcnub'],'fieldmatch combdbg=pcn and combdbg=pcnub are not implemented'],
  ['bars-yuv420p-64x48-12-23',['-filter_complex','[0:v]split[a][b];[a][b]fieldmatch=ppsrc=1[out]','-map','[out]'],'fieldmatch ppsrc=1 (a second clean source input) is not implemented'],
  ['bars-yuv420p-64x48-12-23',['-filter_complex','[0:v]split[a][b];[a][b]decimate=ppsrc=1[out]','-map','[out]'],'decimate ppsrc=1 (a second clean source input) is not implemented'],
  ['bars-yuv420p-64x48-12-23',['-vf','decimate=mixed=1'],'decimate mixed=1 (variable frame rate output) is not implemented'],
  ['bars-yuv420p-64x48-12-23',['-vf','crop=64:46,fieldmatch'],'fieldmatch of yuv420p at height 46 is not implemented (Native reads one line past a compared plane at odd plane heights)'],
  ['bars-yuv444p-64x48-12-23',['-vf','crop=64:47,fieldmatch'],'fieldmatch of yuv444p at height 47 is not implemented (Native reads one line past a compared plane at odd plane heights)'],
  ['bars-yuv444p-64x48-12-23',['-vf','crop=64:2,fieldmatch=blocky=4:combpel=4'],'fieldmatch of yuv444p at height 2 is not implemented (Native reads outside the plane below four lines)'],
  ['bars-yuv444p-64x48-12-23',['-vf','crop=64:16,fieldmatch=blocky=32'],'fieldmatch at height 16 with blocky 32 is not implemented (Native reads past the combing mask)'],
  ['bars-yuv422p-64x48-12-23',['-vf','fieldmatch=threads=2'],'fieldmatch generic option threads is not implemented'],
  ['bars-yuv422p-64x48-12-23',['-vf',"detelecine=pattern=\\'23\\'"],'Quoted or escaped detelecine options are not implemented'],
  ['bars-yuv422p-64x48-12-23',['-vf','detelecine,decimate'],'decimate after detelecine is not implemented (Native detelecine overwrites its output buffers while decimate may still read them)'],
  ['bars-yuv422p-64x48-12-23',['-vf','detelecine,setpts=PTS*2,hflip'],'hflip after detelecine is not implemented (Native detelecine overwrites its output buffers while hflip may still read them)'],
  ['bars-yuv422p-64x48-12-23',['-vf','telecine,detelecine'],'detelecine after telecine is not implemented (Native detelecine overwrites its output buffers when several input frames are queued at once)'],
  ['bars-yuv422p-64x48-12-23',['-vf','fieldmatch,decimate,setpts=PTS*2,detelecine'],'detelecine after decimate is not implemented (Native detelecine overwrites its output buffers when several input frames are queued at once)'],
  ['bars-yuv422p-64x48-12-23',['-vf','weave,tmix=frames=2,fieldmatch'],'fieldmatch after tmix on frames with field flags set upstream is not implemented'],
  ['bars-yuv422p-64x48-12-23',['-filter_complex','[0:v]split[a][b];[a]fieldmatch[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several('fieldmatch')],
  ['bars-yuv422p-64x48-12-23',['-filter_complex','[0:v]decimate[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],several('decimate')]
 ];
 for(const [name,options,message]of cases)for(const scheduler of ['activation','pull'] as const){
  const raw=sources.find(source=>source.name===name)!,args=[...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`;
  const expected=reference(join(root,raw.name),args.map(arg=>arg==='/other'?join(root,'other.out'):arg));
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  const actual=await candidate(inputs.get(raw.name)!,args,scheduler);
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1)!.message,id).toBe(message);
 }
 // The media backend (linear, frame-graph and replay paths) refuses the inverse telecine filters before reading the input.
 for(const name of ['fieldmatch','decimate','detelecine']){
  const raw=sources.find(source=>source.name==='bars-yuv422p-64x48-12-23')!,args=[...declared(raw),'-i','/in','-vf',name,'-c:v','rawvideo','-f','framecrc','/out'],expected=reference(join(root,raw.name),args),actual=await candidate(inputs.get(raw.name)!,args,'media');
  expect(expected.status,`${name}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,name).toBe(1);expect([actual.opens,actual.reads],name).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),name).toEqual({code:'unsupported-filter',message:`${name} is implemented only on the timed video backend with declared rawvideo input`});
 }
},600000);
/** Every declared rawvideo format with frame storage: the format each filter negotiates runs byte-exact, or is refused by name before output. */
it('negotiates the format Native picks from every rawvideo input, or refuses it by name',async()=>{
 const seen:string[]=[];
 for(const format of ['yuv420p','rgb24','yuv422p','yuv444p','gray','nv12','bgra','yuva420p','gbrp','monow','pal8','yuv420p10le','gray16le','yuv422p10le']){
  const path=join(root,`negotiation-${format}`);execFileSync(native,['-v','error','-y','-f','lavfi','-i','testsrc=size=32x24:rate=10','-frames:v','7','-pix_fmt',format,'-f','rawvideo',path]);
  const input=readFileSync(path),picked:string[]=[];
  for(const chain of ['fieldmatch','decimate','detelecine']){
   const shown=spawnSync(native,['-hide_banner','-filter_threads','1','-f','rawvideo','-pixel_format',format,'-video_size','32x24','-framerate','10','-i',path,'-vf',`${chain},showinfo`,'-f','null','-'],{encoding:'utf8'});
   const fmt=/fmt:([a-z0-9_]+)/.exec(shown.stderr)?.[1];expect(fmt,`${format} ${chain}`).toBeDefined();
   const args=['-f','rawvideo','-pixel_format',format,'-video_size','32x24','-framerate','10','-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(path,args),actual=await candidate(input,args,'pull'),id=`${format} ${chain}`;
   expect(expected.status,id).toBe(0);
   if(actual.result.exitCode===0)expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
   else{expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);expect(actual.result.diagnostics.at(-1)!.message,id).toMatch(/not implemented/);}
   picked.push(`${fmt}${actual.result.exitCode?'!':''}`);
  }
  seen.push(`${format}>${picked.join('/')}`);
 }
 expect(seen).toEqual(['yuv420p>yuv420p/yuv420p/yuv420p','rgb24>yuv444p/yuv444p/rgb24','yuv422p>yuv422p/yuv422p/yuv422p','yuv444p>yuv444p/yuv444p/yuv444p','gray>yuv444p/gray/gray',
  'nv12>yuv420p/yuv420p/nv12','bgra>yuv444p/yuva444p!/bgra','yuva420p>yuv420p/yuva420p/yuva420p','gbrp>yuv444p/yuv444p/gbrp','monow>yuv444p/gray/bgr4_byte','pal8>yuv444p!/yuv444p!/rgb24!',
  'yuv420p10le>yuv420p!/yuv420p10le!/yuv420p10le!','gray16le>yuv444p!/gray16le!/gray16le!','yuv422p10le>yuv422p!/yuv422p10le!/yuv422p10le!']);
 // decimate names the layouts of more than eight bits itself, before the storage refusal.
 for(const format of ['yuv420p10le','gray16le']){
  const actual=await candidate(readFileSync(join(root,`negotiation-${format}`)),['-f','rawvideo','-pixel_format',format,'-video_size','32x24','-framerate','10','-i','/in','-vf','decimate','-c:v','rawvideo','-f','framecrc','/out'],'pull');
  expect(actual.result.diagnostics.at(-1)!.message).toBe(`decimate of ${format} (more than eight bits per component) is not implemented`);
 }
},600000);
/** The timed backend writes framecrc and rawvideo; framemd5 is compared as the md5 of every rawvideo frame, with the
 * 30000/1001 -> 24000/1001 clock of the classic chain checked on the framemd5 timestamps. */
it('matches Native framemd5 hashes and timestamps of inverse telecine outputs',async()=>{
 const md5=(bytes:Buffer,size:number)=>Array.from({length:bytes.length/size},(_,n)=>createHash('md5').update(bytes.subarray(n*size,(n+1)*size)).digest('hex'));
 for(const [name,chain,frames]of [['moving-yuv420p-64x48-30-23','fieldmatch,decimate',24],['bars-yuv422p-48x36-30-23','detelecine',24],['noise-yuv444p-64x48-30-23','fieldmatch=combmatch=full,decimate',24],['cut-gray-48x36-30-23','fieldmatch',30]] as const){
  const source=sources.find(source=>source.name===name)!,lines=spawnSync(native,['-v','error','-filter_threads','1',...declared(source),'-i',join(root,name),'-vf',snapshot(chain),'-bitexact','-f','framemd5','-'],{encoding:'utf8'}).stdout.split('\n');
  const hashes=lines.filter(line=>/^0,/.test(line)).map(line=>line.split(',').at(-1)!.trim()),timeBase=lines.find(line=>line.startsWith('#tb 0:'))!;
  const actual=await candidate(inputs.get(name)!,[...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','rawvideo','/out'],'pull');
  expect(actual.result.exitCode,name).toBe(0);expect(hashes.length,name).toBe(frames);expect(md5(actual.bytes,actual.bytes.length/frames),name).toEqual(hashes);
  const crc=await candidate(inputs.get(name)!,[...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],'pull');
  expect(crc.bytes.toString(),name).toContain(timeBase);
  if(chain.includes('decimate'))expect(timeBase,name).toBe('#tb 0: 1001/24000');
 }
},300000);
