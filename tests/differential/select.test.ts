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
const native=resolve('.build/reference/ffmpeg'),profile=process.arch==='arm64'?'darwin-arm64':'linux-x64';
/** Declared rawvideo sources at 1/25, 1001/30000 and 3/7 link time bases, each with 0, 1 and 12 frames. */
export const sources=[{name:'gray-25',format:'gray',size:'8x6',rate:'25'},{name:'yuv420p-ntsc',format:'yuv420p',size:'8x6',rate:'30000/1001'},{name:'rgb24-7-3',format:'rgb24',size:'6x4',rate:'7/3'}] as const;
export const counts=[0,1,12] as const;
/** Constant, counter, time, state, picture-type, NaN-history and generator expressions; every comma escaped once for the option parser. */
export const expressions=['1','0','-1','nan','not(mod(n\\,3))','eq(n\\,0)','gte(t\\,0.2)*lte(t\\,0.6)','lt(selected_n\\,2)','isnan(prev_selected_pts)+gt(pts-prev_selected_pts\\,2)','gt(pts-prev_selected_pts\\,2)',
 'key','eq(pict_type\\,I)','eq(pict_type\\,PICT_TYPE_I)','between(n\\,2\\,5)','isnan(prev_selected_t)',"'st(0\\,ld(0)+1);lt(ld(0)\\,4)'","'not(mod(n\\,4))'",'lt(random(0)\\,0.5)','n-3',
 'eq(S\\,0)*eq(PICT_TYPE_S\\,0)*eq(SI\\,5)','eq(interlace_type\\,PROGRESSIVE)','eq(iw\\,8)+eq(ih\\,4)','isnan(view)*isnan(sample_rate)*isnan(samples_n)','gte(n-prev_selected_n\\,3)+isnan(prev_selected_n)','eq(start_pts\\,0)*eq(start_t\\,0)*gt(TB\\,0)*lt(t-prev_t\\,1)']as const;
const storage:TimedVideoBackendOptions['storage']=()=>{const values=new Map<number,TimedVideoOutputEvent>();return {async append(index,value){values.set(index,structuredClone(value));},async read(index){const value=values.get(index);if(!value)throw new Error('Missing spool event');return structuredClone(value);},async discardBefore(index){for(const key of values.keys())if(key<index)values.delete(key);},async close(){values.clear();}};};
const budget={maxResidentBytes:32*1024*1024,maxBufferBytes:65536,maxPendingPackets:32,maxCpuTimeMs:30000};
let root='';const inputs=new Map<string,Buffer>();
function pattern(format:string,width:number,height:number,frames:number):Buffer{const bytes=pixelLayout(format,width,height).bytes,out=Buffer.alloc(bytes*frames);for(let i=0;i<out.length;i++)out[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;return out;}
const key=(source:typeof sources[number],count:number)=>`${source.name}-${count}`;
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-select-'));
 writeFileSync(join(root,'exprfile'),'lt(n,3)');
 for(const source of sources)for(const count of counts){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pattern(source.format,width,height,count);writeFileSync(join(root,key(source,count)),bytes);inputs.set(key(source,count),bytes);}
},60000);
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
export async function candidate(input:Uint8Array,args:readonly string[],backend:'media'|TimedVideoScheduler){
 const chunks:Uint8Array[]=[];let opens=0,commits=0,reads=0;
 const api=new FFmpeg({filesystem:{async openRead(){reads++;return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}},
  backend:backend==='media'?createMediaBackend({pixelArithmetic:'scalar'}):createTimedVideoBackend({storage,limits:{numericProfile:profile,maxEvents:256,scheduler:backend}}),budget});
 const result=await api.exec(args);return {result,bytes:Buffer.concat(chunks),opens,commits,reads};
}
function reference(name:string,args:readonly string[]){
 const out=join(root,'reference.out');rmSync(out,{force:true});
 const run=spawnSync(native,['-v','error','-y',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?out:arg)],{encoding:'utf8',timeout:10000});
 let bytes:Buffer|null=null;if(run.status===0){try{bytes=readFileSync(out);}catch{bytes=Buffer.alloc(0);}}
 return {status:run.status,bytes,stderr:run.stderr};
}
/** Native results are shared by the scheduler runs of the same command. */
const cached=new Map<string,ReturnType<typeof reference>>(),memo=(name:string,args:readonly string[])=>{const id=name+'\0'+args.join('\0');let result=cached.get(id);if(!result){result=reference(name,args);cached.set(id,result);}return result;};
const declared=(source:typeof sources[number])=>['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];
const outputs=[['-c:v','rawvideo','-f','framecrc'],['-c:v','rawvideo','-f','rawvideo']] as const;
async function compare(rows:readonly {name:string;args:readonly string[]}[],scheduler:TimedVideoScheduler){
 const failures:string[]=[];let nativeFailures=0;
 for(const row of rows){
  const expected=memo(row.name,row.args),actual=await candidate(inputs.get(row.name)!,row.args,scheduler),id=`${row.name} ${row.args.join(' ')}`;
  if(expected.status!==0){nativeFailures++;if(actual.result.exitCode!==expected.status)failures.push(`${id}: native ${expected.status}, candidate ${actual.result.exitCode}`);continue;}
  if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
  const text=row.args.includes('framecrc');
  if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(text?'utf8':'hex').slice(0,900)}\n--\n${actual.bytes.toString(text?'utf8':'hex').slice(0,900)}`);
 }
 return {failures,nativeFailures};
}
/** Every expression on every source and frame count, alternating -vf and -filter_complex and both outputs. */
export function expressionRows(){
 const rows:{name:string;args:string[]}[]=[];
 for(const source of sources)for(const count of counts)for(const expression of expressions)for(const [index,output]of outputs.entries()){
  const chain=`select=${expression}`,complex=(rows.length>>1)%2===1;
  rows.push({name:key(source,count),args:['-cpuflags','0',...declared(source),'-i','/in',...(complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-bitexact',...output,'/out']});
  void index;
 }
 return rows;
}
it.each(['pull','producer','activation','read-frames','queued','scheduled'] as const)('matches Native select expressions through -vf and -filter_complex on the %s scheduler',async scheduler=>{
 const rows=expressionRows(),{failures,nativeFailures}=await compare(rows,scheduler);
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect([rows.length,nativeFailures]).toEqual([sources.length*counts.length*expressions.length*outputs.length,0]);
},900000);
/** select next to setpts (either side), trim (either side) and frame, identity and resize neighbours. */
export const chains=['select=not(mod(n\\,3))','select=between(n\\,2\\,5)+eq(n\\,9),setpts=N/FRAME_RATE/TB','setpts=PTS*2,select=gt(pts-prev_selected_pts\\,3)+isnan(prev_selected_pts)',
 'select=lt(n\\,3)+eq(n\\,7),trim=end_frame=3','trim=start_frame=2,select=lt(selected_n\\,4)','hflip,select=gte(t\\,0.3),scale=4:4','select=lt(n\\,2)+gt(n\\,8),format=yuv444p,null',
 'select=eq(mod(n\\,4)\\,1),select=lt(selected_n\\,2)','setpts=PTS-STARTPTS,select=gte(t-start_t\\,0.1)*lt(t\\,0.9)','select=0'] as const;
/** Input and output time options, frame limits and the output sync modes (CFR duplication over gaps, VFR, passthrough). */
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[[[],[]],[['-ss','0.08'],[]],[['-t','0.32'],[]],[[],['-ss','0.08']],[[],['-t','0.2']],[[],['-frames:v','3']],
 [[],['-fps_mode','cfr']],[[],['-fps_mode','vfr']],[[],['-fps_mode','passthrough']],[[],['-fps_mode','auto']],[[],['-r','50']],[['-ss','0.04'],['-fps_mode','cfr','-frames:v','5']]];
export function combinationRows(){
 const rows:{name:string;args:string[]}[]=[];
 for(const source of sources)for(const chain of chains)for(const [before,after]of times){
  const index=rows.length%2,complex=(chains.indexOf(chain)+times.findIndex(time=>time[0]===before&&time[1]===after)+sources.indexOf(source))%2===1;
  rows.push({name:key(source,12),args:['-cpuflags','0',...declared(source),...before,'-i','/in',...(complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),...after,'-bitexact',...outputs[index]!,'/out']});
 }
 return rows;
}
it.each(['pull','producer','activation','read-frames','queued','scheduled'] as const)('matches Native select combinations with setpts, trim, time options and sync modes on the %s scheduler',async scheduler=>{
 const rows=combinationRows(),{failures,nativeFailures}=await compare(rows,scheduler);
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect([rows.length,nativeFailures]).toEqual([sources.length*chains.length*times.length,0]);
},900000);
/** ff_filter_opt_parse whitespace, trailing separators, positional values, aliases, overrides, quoting and outputs=1 spellings. */
export const syntax=['select=lt(n\\,2):','select=lt(n\\,2):1',' select = expr = lt(n\\,2) : n = 1 :','select=e=0:e=lt(n\\,3)','select=expr=1:expr=0:e=eq(n\\,4)','select=n=1.4:e=gt(n\\,8)',
 'select=outputs=1e0:expr=lt(n\\,1)',"select='not(mod(n\\,4))'","select=e='between(n,2,5)'","select=e='lt(n,2)':n=1",'select=not(mod(n\\,5)):','select=e=lt(t\\,0.2) :n=1','select'] as const;
it.each(['pull','producer','activation'] as const)('matches Native select option syntax on the %s scheduler',async scheduler=>{
 const source=sources[0],rows=syntax.flatMap(chain=>outputs.map(output=>({name:key(source,12),args:['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-bitexact',...output,'/out']}))),{failures,nativeFailures}=await compare(rows,scheduler);
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');expect(nativeFailures).toBe(0);
},120000);
it('fails invalid select options and expressions in both builds with the Native status and message before opening output',async()=>{
 const source=sources[0];
 const rows:readonly [string,number,string][]=[
  ['select=foo=1',8,"Error applying option 'foo' to filter 'select': Option not found"],['select=1:foo=1',8,"Error applying option 'foo' to filter 'select': Option not found"],
  ['select=foo=1:n=0',8,"Error applying option 'foo' to filter 'select': Option not found"],
  ['select=n=0',222,"Error applying option 'n' to filter 'select': Result too large"],['select=outputs=2147483648',222,"Error applying option 'outputs' to filter 'select': Result too large"],
  ['select=n=0.6',222,"Error applying option 'n' to filter 'select': Result too large"],['select=n=1e999',222,"Error applying option 'n' to filter 'select': Result too large"],
  ['select=n=0:foo=1',222,"Error applying option 'n' to filter 'select': Result too large"],['select=e=foo(:n=0',222,"Error applying option 'n' to filter 'select': Result too large"],
  ['select=n=none',222,"Error applying option 'n' to filter 'select': Result too large"],['select=n=all',222,"Error applying option 'n' to filter 'select': Result too large"],
  ['select=/foo=1',8,"Error applying option '/foo' to filter 'select': Option not found"],['select=//e=x',8,"Error applying option '//e' to filter 'select': Option not found"],
  ['select=n=abc',234,"Error applying option 'n' to filter 'select': Invalid argument"],['select=n=',234,"Error applying option 'n' to filter 'select': Invalid argument"],
  ['select=1:1:1',234,"No option name near '1'"],['select=n=0:1',234,"No option name near '1'"],
  ['select=foo(',234,"Error while parsing expression 'foo('"],['select=e=',234,"Error while parsing expression ''"],['select=:1',234,"Error while parsing expression ''"],
  ['select=unknownvar',234,"Error while parsing expression 'unknownvar'"],['select=eq(n\\,1',234,"Error while parsing expression 'eq(n,1'"],
  ['select=scene+foo(',234,"Error while parsing expression 'scene+foo('"],["select='gte(t\\,0.2)\\,'",234,"Error while parsing expression 'gte(t,0.2),'"]
 ];
 for(const [chain,status,message]of rows)for(const scheduler of ['pull','producer'] as const)for(const complex of [false,true]){
  const args=['-cpuflags','0',...declared(source),'-i','/in',...(complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${args.join(' ')}`,expected=memo(key(source,12),args),actual=await candidate(inputs.get(key(source,12))!,args,scheduler);
  expect(expected.status,id).toBe(status);expect(expected.stderr,id).toContain(message);
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect(actual.opens,id).toBe(0);expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message});
 }
 // Native fails these too (enable: no timeline; several outputs on a simple graph; n=max allocates INT_MAX pads); the candidate refuses them.
 for(const chain of ['select=enable=1','select=e=1:n=2','select=n=1.5','select=n=max']){const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-c:v','rawvideo','-f','rawvideo','/out'];expect(memo(key(source,12),args).status,chain).not.toBe(0);const actual=await candidate(inputs.get(key(source,12))!,args,'pull');expect(actual.result.exitCode,chain).toBe(1);expect(actual.opens,chain).toBe(0);expect(actual.result.diagnostics.at(-1)?.code,chain).toBe('unsupported-filter');}
},300000);
it('refuses unproven select combinations before opening output while Native succeeds',async()=>{
 const source=sources[0],name=key(source,12);
 const timed:readonly [readonly string[],string][]=[
  [['-vf','select=gt(scene\\,0.1)'],'select scene detection is not implemented'],
  [['-vf','select=scene'],'select scene detection is not implemented'],
  [['-vf','select=isnan(concatdec_select)'],'select concatdec_select is not implemented'],
  [['-vf','select=/e=/exprfile'],'select option /e (loading the value from a file) is not implemented'],
  [['-vf','select=threads=1'],'select generic option threads is not implemented'],
  [['-vf','select=1:thread_type=0'],'select generic option thread_type is not implemented'],
  [['-vf','select=extra_hw_frames=1'],'select generic option extra_hw_frames is not implemented'],
  [['-filter_complex','[0:v]select=e=lt(n\\,3)+1:n=2[a][b]','-map','[a]','-c:v','rawvideo','-f','rawvideo','/other','-map','[b]'],'select with several outputs is not implemented'],
  [['-filter_complex','[0:v]split[a][b];[a]select=lt(n\\,3)[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],'select in graphs with several inputs, outputs, split or join filters is not implemented'],
  [['-filter_complex','[0:v]select=lt(n\\,3)[a];[0:v]null[b];[a][b]hstack=shortest=1[out]','-map','[out]'],'select in graphs with several inputs, outputs, split or join filters is not implemented']
 ];
 for(const [options,message]of timed)for(const scheduler of ['pull','producer','activation'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`,expected=memo(name,args.map(arg=>arg==='/other'?join(root,'other.out'):arg.replace('/exprfile',join(root,'exprfile')))),actual=await candidate(inputs.get(name)!,args,scheduler);
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect(actual.opens,id).toBe(0);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // The media backend (linear, frame-graph and replay paths; BMP, PBM, QOI and PNG image pipes; the MP4/H.264 path) refuses every select before reading input.
 for(const codec of ['bmp','pbm','qoi','png']){const run=spawnSync(native,['-v','error','-y','-f','rawvideo','-pix_fmt','rgb24','-s','6x4','-framerate','25','-i',join(root,key(sources[2],12)),'-pix_fmt',codec==='pbm'?'monob':'rgb24','-c:v',codec,'-f','image2pipe',join(root,codec)],{encoding:'utf8'});if(run.status===0)inputs.set(codec,readFileSync(join(root,codec)));}
 const media:[string,readonly string[],readonly string[]][]=[
  [name,declared(source),['-vf','select=lt(n\\,3)']],
  [name,declared(source),['-filter_complex','[0:v]select=not(mod(n\\,2))[out]','-map','[out]']],
  ['bmp',['-f','image2pipe','-framerate','25'],['-vf','select=eq(pict_type\\,I)']],
  ['pbm',['-f','image2pipe','-framerate','7'],['-vf','hflip,select=key']],
  ['qoi',['-f','image2pipe'],['-vf','select=lt(n\\,2),setpts=N/FRAME_RATE/TB']]
 ];
 for(const [input,before,options]of media){
  const args=['-cpuflags','0',...before,'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=`${input} ${options.join(' ')}`,expected=memo(input,args),actual=await candidate(inputs.get(input)??Buffer.alloc(0),args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:'select is implemented only on the timed video backend with declared rawvideo input'});
 }
 for(const args of [['-f','image2pipe','-c:v','png','-i','/in','-vf','select=key','-c:v','rawvideo','-f','framecrc','/out'],['-i','/in.mp4','-vf','select=eq(pict_type\\,I)','-c:v','rawvideo','-f','rawvideo','/out']]){
  const actual=await candidate(inputs.get('png')??Buffer.alloc(0),args,'media');
  expect(actual.result.exitCode,args.join(' ')).toBe(1);expect([actual.opens,actual.reads]).toEqual([0,0]);expect(actual.result.diagnostics.at(-1)).toEqual({code:'unsupported-filter',message:'select is implemented only on the timed video backend with declared rawvideo input'});
 }
},300000);
it('fails positive results that are 0 as a float, where the pinned build crashes, and matches Native just above them',async()=>{
 // select_frame: select_out = FFMIN(ceilf(res)-1, nb_outputs-1) = -1 and activate reads ctx->outputs[-1].
 const source=sources[0],name=key(source,12);
 for(const [expression,message]of [['1e-50','select result 1e-50 selects no output'],['n*1e-50','select result 1e-50 selects no output'],['7e-46','select result 7e-46 selects no output']] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',`select=${expression}`,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'];
  const run=spawnSync(native,['-v','error','-y',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?join(root,'crash.out'):arg)],{encoding:'utf8',timeout:10000});
  expect([run.status,run.signal],expression).toEqual([null,'SIGSEGV']);
  for(const scheduler of ['pull','producer','activation'] as const){
   const actual=await candidate(inputs.get(name)!,args,scheduler),id=`${scheduler} ${expression}`;
   expect(actual.result.exitCode,id).toBe(1);expect(actual.commits,id).toBe(0);
   expect(actual.result.diagnostics.at(-1)?.code,id).toBe('execution-failed');expect(actual.result.diagnostics.at(-1)?.message,id).toContain(message);
  }
 }
 const rows=['8e-46','1e-40','-1e-50'].map(expression=>({name,args:['-cpuflags','0',...declared(source),'-i','/in','-vf',`select=${expression}`,'-bitexact','-c:v','rawvideo','-f','framecrc','/out']}));
 for(const scheduler of ['pull','producer','activation'] as const){const {failures,nativeFailures}=await compare(rows,scheduler);expect(failures.join('\n')).toBe('');expect(nativeFailures).toBe(0);}
},120000);
