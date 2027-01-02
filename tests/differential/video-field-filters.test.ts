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
// The field filters separatefields, weave, doubleweave, telecine, fieldorder, setfield and setparams
// (packages/avfilter/src/video-field.ts, video-ops/{separatefields,weave,telecine,fieldorder,setparams,field-flags}.ts)
// through the CLI backends against the pinned Native build. weave slices rows only (its compensation applies at the last
// slice), so the thread count changes no byte; every Native run still pins one filter thread.
const native=resolve('.build/reference/ffmpeg');
/** testsrc (even sizes) and geq noise (odd sizes: every byte value) rendered by the pinned build as rawvideo, at 25,
 * 30000/1001 and 7/3 fps, with 0, 1, 2, 5 and 9 frames. Heights are multiples of 4 (separatefields reads past a 4:2:0
 * chroma plane at heights 4n + 2) except 9x5, which only the weave and telecine chains take. */
const formats=['yuv420p','gray','yuv422p','yuv444p','yuva420p','gbrp','rgb24','bgra','nv12','monow'] as const;
const rates=['25','30000/1001','7/3'] as const;
const counts=[0,1,2,5,9] as const;
const sizes=['16x12','7x8','13x4','9x5'] as const;
const sources=sizes.flatMap(size=>formats.flatMap(format=>rates.flatMap(rate=>counts.map(frames=>({name:`${format}-${size}-${rate.replace('/','_')}-${frames}`,format,size,rate,frames})))));
type Source=typeof sources[number];
let root='';const inputs=new Map<string,Buffer>();
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-field-'));
 for(const source of sources){
  const path=join(root,source.name);
  if(source.frames===0){writeFileSync(path,Buffer.alloc(0));inputs.set(source.name,Buffer.alloc(0));continue;}
  const lavfi=source.size==='16x12'?`testsrc=size=${source.size}:rate=${source.rate}`:`cellauto=size=${source.size}:rate=${source.rate}:rule=110,format=gray,geq=lum='mod(X*37+Y*91+N*53+random(0)*255\\,256)'`;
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
async function compare(chain:string,source:Source,time:readonly [readonly string[],readonly string[]],index:number,complex:boolean,scheduler:TimedVideoScheduler,failures:string[]){
 const [before,after]=time,filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
 const args=[...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...outputs[index]!,'/out'],expected=reference(join(root,source.name),args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${source.name} ${args.join(' ')}`;
 if(expected.status!==0){failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);return;}
 if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);return;}
 if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===1?'hex':'utf8').slice(0,900)}\n--\n${actual.bytes.toString(index===1?'hex':'utf8').slice(0,900)}`);
}
/** Formats fieldorder takes without a conversion to yuyv422 (no vertical chroma subsampling, not bitstream). */
const unsubsampled=new Set(['gray','yuv422p','yuv444p','gbrp','rgb24','bgra']);
/** Chains by the sources they fit: separatefields needs an even height (a multiple of 4 for 4:2:0), fieldorder a
 * format without vertical subsampling, and the pixel-reading field filters a format other than monow for telecine. */
const fits=(chain:string,source:Source)=>{
 if(/separatefields/.test(chain)&&source.size==='9x5')return false;
 // A leading format= conversion feeds fieldorder fresh (writable) frames: the source must differ from it and convert
 // deterministically (the default NV12/NV21 to RGB path does not).
 if(chain.startsWith('format='))return ['yuv420p','yuva420p','gray'].includes(source.format);
 if(chain.includes('fieldorder')&&!unsubsampled.has(source.format))return false;
 if(chain.includes('telecine')&&source.format==='monow')return false;
 return true;
};
/** Field splitting and weaving round trips, both field orders, telecine patterns (zero digits, long repeats, single
 * fields), field order changes on writable (weave) and referenced (telecine) frames, the flag setters, the interlaced
 * flag as setpts reads it (cleared by converting scales), colour properties without a downstream conversion, and the field
 * filters beside other timed operators. */
export const chains=[
 'separatefields','separatefields,weave','separatefields,weave=bottom','separatefields,doubleweave','separatefields,doubleweave=b,weave',
 'weave','weave=first_field=bottom','weave=b','doubleweave','doubleweave=bottom','weave,separatefields','doubleweave,separatefields','weave=b,separatefields,weave=b',
 'telecine','telecine=pattern=3222','telecine=first_field=bottom:pattern=2332','telecine=pattern=1','telecine=pattern=02','telecine=pattern=9','telecine=b:pattern=45','telecine=pattern=0123',
 'telecine,separatefields','telecine,separatefields,weave','telecine,fieldorder=bff','telecine=b,fieldorder','weave,fieldorder=bff','doubleweave=b,fieldorder','weave=b,fieldorder=bff',
 'setfield=tff,separatefields','setfield=bff,separatefields','setparams=field_mode=tff,separatefields','setfield=tff,weave,separatefields','setfield=tff,setfield=prog,separatefields',
 'setparams=tff:range=pc:colorspace=bt709:color_primaries=bt709:color_trc=bt709:chroma_location=left,separatefields','setparams','setfield','setfield=tff,hflip,separatefields',
 'weave,setpts=PTS*2+INTERLACED','weave=b,format=gbrp,setpts=PTS*2+INTERLACED','setfield=tff,setpts=PTS*2+INTERLACED','setfield=bff,setfield=prog,setpts=PTS*2+INTERLACED','telecine,setpts=PTS*2+INTERLACED',
 'setpts=2*PTS,separatefields','separatefields,setpts=PTS/2','trim=start_frame=1,weave','weave,fps=10','hflip,telecine,vflip','separatefields,tmix=frames=2,weave','weave,doubleweave,separatefields',
 'format=yuv444p,setfield=bff,fieldorder=tff','format=gbrp,setparams=tff,fieldorder=bff','setpts=PTS*2:strip_fps=1,separatefields','setpts=PTS*2:strip_fps=1,weave=b','setpts=PTS*2:strip_fps=1,doubleweave'
] as const;
const times:readonly (readonly [readonly string[],readonly string[]])[]=[[[],[]],[['-ss','0.1'],[]],[[],['-t','0.25']],[[],['-frames:v','3']],[[],['-r','10']],[[],['-fps_mode','vfr']],[[],['-fps_mode','passthrough']]];
const schedulers=[['activation',1],['pull',1],['producer',3],['read-frames',3],['queued',3],['scheduled',3]] as const;
const rows=chains.flatMap((chain,c)=>times.flatMap((time,t)=>[0,1].map(k=>{const candidates=sources.filter(source=>fits(chain,source));return {chain,time,source:candidates[(c*11+t*7+k*131)%candidates.length]!,index:(c+t+k)%3,complex:(c+k)%2===1};})));
it.each(schedulers)('matches Native field filters through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0;
 for(const [row,entry]of rows.entries()){if(row%stride)continue;checked++;await compare(entry.chain,entry.source,entry.time,entry.index,entry.complex,scheduler,failures);}
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');
 expect(checked).toBe(Math.ceil(rows.length/stride));
},3600000);
/** Every filter on every source it fits, at 25 and 30000/1001 fps. */
it('matches Native field filters on every source for the scoped spellings',async()=>{
 const failures:string[]=[];let checked=0;
 for(const source of sources.filter(source=>source.rate!=='7/3'))for(const [k,chain]of ['separatefields','weave=b','doubleweave','telecine=pattern=3322','weave,fieldorder=bff','setparams=bff,separatefields'].entries()){
  if(!fits(chain,source))continue;
  checked++;await compare(chain,source,[[],[]],k%3,false,k%2?'pull':'activation',failures);
 }
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');expect(checked).toBeGreaterThan(500);
},1800000);
/** Frames flagged by the field filters reaching the other readers and pass-through nodes of the timed path: trim and select
 * (interlace_type reads both flags), yadif and bwdif (parity=auto and deint=interlaced read them), on every scheduler. */
export const flagReaders=[
 'weave,trim=start_frame=1','setfield=tff,select=not(mod(n\\,2))','telecine,trim=end_frame=4','setfield=tff,trim=start_frame=1,separatefields','doubleweave,trim=start_frame=2,fieldorder=bff',
 'weave,select=eq(interlace_type\\,TOPFIRST)','weave=b,select=eq(interlace_type\\,BOTTOMFIRST)','telecine,select=eq(interlace_type\\,TOPFIRST)','telecine=b,select=eq(interlace_type\\,PROGRESSIVE)','setfield=bff,setfield=prog,select=eq(interlace_type\\,PROGRESSIVE)+eq(n\\,1)',
 'setfield=tff,yadif','weave,yadif','weave=b,yadif=mode=1:deint=interlaced','setfield=bff,yadif=deint=interlaced','setfield=bff,yadif=mode=send_field','telecine,yadif=deint=interlaced','telecine=b,yadif=1',
 'setfield=tff,bwdif','telecine,bwdif=deint=interlaced','weave=b,bwdif=mode=send_frame','setfield=bff,bwdif=deint=interlaced:parity=auto','weave,trim=start_frame=1,yadif','setfield=bff,yadif,select=eq(interlace_type\\,PROGRESSIVE)',
 'setfield=tff,yadif=1,separatefields','telecine,bwdif,separatefields','weave,yadif,fieldorder=bff','setfield=tff,yadif=deint=interlaced,setpts=PTS*2+INTERLACED'
] as const;
it.each(schedulers)('matches Native trim, select, yadif and bwdif on frames flagged by the field filters on the %s scheduler',async scheduler=>{
 const failures:string[]=[];let checked=0;
 // yadif and bwdif take eight-bit planar formats and at least 3 lines; fieldorder a format without vertical subsampling.
 const planar=sources.filter(source=>['yuv420p','gray','yuv422p','yuv444p','gbrp'].includes(source.format)&&source.frames>0&&source.size!=='13x4');
 for(const [c,chain]of flagReaders.entries())for(const [t,time]of ([[[],[]],[['-ss','0.1'],[]],[[],['-frames:v','3']]] as const).entries()){
  const candidates=planar.filter(source=>fits(chain,source)),source=candidates[(c*13+t*29)%candidates.length]!;
  checked++;await compare(chain,source,time,(c+t)%3,(c+t)%2===1,scheduler,failures);
 }
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(flagReaders.length*3);
},1800000);
/** Native ff_filter_opt_parse whitespace, positional order, overrides, unit constants and the numeric option forms. */
export const syntax=['weave= first_field = 1 ','weave=first_field=t','weave=first_field=top:first_field=bottom','doubleweave=1','doubleweave=first_field=max','telecine=1:22',
 'telecine=b:pattern=33','telecine=pattern=2:pattern=32','telecine= pattern = 23 ','fieldorder=0','fieldorder=order=tff','fieldorder=order=default','setfield=mode=bff','setfield=1',
 'setfield=-1','setparams=prog:pc','setparams=tff:full:bt709:bt709:bt709:left:straight','setparams=field_mode=2:field_mode=tff','setparams=range=1.4','setfield=mode=min'];
it('matches Native field filter option syntax, shorthand and last-wins overrides',async()=>{
 const failures:string[]=[];
 for(const chain of syntax)for(const [k,name]of ['yuv422p-16x12-25-9','gbrp-7x8-25-9'].entries()){
  const full=chain.startsWith('fieldorder')?`weave,${chain}`:/^set(field|params)/.test(chain)?`${chain},separatefields`:chain;
  await compare(full,sources.find(source=>source.name===name)!,[[],[]],k,false,k?'pull':'activation',failures);
 }
 expect(failures.slice(0,4).join('\n'),String(failures.length)).toBe('');
},300000);
/** Option, init and configuration errors with the Native status and message. */
export const errors:readonly (readonly [string,number,string])[]=[
 ['separatefields=1',234,"No option name near '1'"],['separatefields=foo=1',8,"Error applying option 'foo' to filter 'separatefields': Option not found"],
 ['separatefields=enable=1',176,"Timeline ('enable' option) not supported with filter 'separatefields'"],['weave=x',234,"Error applying option 'first_field' to filter 'weave': Invalid argument"],
 ['weave=2',222,"Error applying option 'first_field' to filter 'weave': Result too large"],['doubleweave=first_field=-1',222,"Error applying option 'first_field' to filter 'doubleweave': Result too large"],
 ['weave=enable=1',176,"Timeline ('enable' option) not supported with filter 'weave'"],['telecine=pattern=',183,'No pattern provided.'],['telecine=pattern=2a',183,'Provided pattern includes non-numeric characters.'],
 ['telecine=pattern=+2',183,'Provided pattern includes non-numeric characters.'],['telecine=first_field=2',222,"Error applying option 'first_field' to filter 'telecine': Result too large"],
 ['telecine=foo=1',8,"Error applying option 'foo' to filter 'telecine': Option not found"],['fieldorder=2',222,"Error applying option 'order' to filter 'fieldorder': Result too large"],
 ['fieldorder=tff:bff',234,"No option name near 'bff'"],['setfield=mode=3',222,"Error applying option 'mode' to filter 'setfield': Result too large"],
 ['setfield=range=pc',8,"Error applying option 'range' to filter 'setfield': Option not found"],['setfield=enable=1',176,"Timeline ('enable' option) not supported with filter 'setfield'"],
 ['setparams=range=3',222,"Error applying option 'range' to filter 'setparams': Result too large"],['setparams=colorspace=18',222,"Error applying option 'colorspace' to filter 'setparams': Result too large"],
 ['setparams=color_primaries=257',222,"Error applying option 'color_primaries' to filter 'setparams': Result too large"],['setparams=color_trc=bad',234,"Error applying option 'color_trc' to filter 'setparams': Invalid argument"],
 ['setpts=PTS*2:strip_fps=1,telecine',234,'The input needs a constant frame rate; current rate of 1/0 is invalid'],['setparams=chroma_location=7',222,"Error applying option 'chroma_location' to filter 'setparams': Result too large"],['setparams=alpha_mode=3',222,"Error applying option 'alpha_mode' to filter 'setparams': Result too large"]
];
it('fails invalid field filter options with the Native status and message before opening output',async()=>{
 const source=sources.find(source=>source.name==='yuv422p-16x12-25-5')!;
 for(const [chain,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const args=[...declared(source),'-i','/in',...(scheduler==='pull'?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(join(root,source.name),args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,id).toBe(status);expect(expected.stderr,id).toContain(message.replace(/^Error applying option .*: Invalid argument$/,'Invalid argument'));
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1)!.message,id).toContain(message);
 }
 // config_props_output: an odd height fails separatefields with AVERROR_INVALIDDATA once the graph is configured.
 const odd=sources.find(source=>source.name==='yuv444p-9x5-25-2')!;
 for(const scheduler of ['activation','pull'] as const){
  const args=[...declared(odd),'-i','/in','-vf','separatefields','-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(join(root,odd.name),args),actual=await candidate(inputs.get(odd.name)!,args,scheduler);
  expect(expected.status).toBe(183);expect(expected.stderr).toContain('height must be even');
  expect(actual.result.exitCode).toBe(183);expect(actual.result.diagnostics.at(-1)!.message).toContain('height must be even');expect([actual.opens,actual.commits]).toEqual([0,0]);
 }
},180000);
it('refuses unproven field filter options, shapes and paths before opening output while Native succeeds',async()=>{
 const several=(name:string)=>`${name} in graphs with several inputs, outputs, split or join filters is not implemented`;
 const cases:readonly [string,readonly string[],string][]=[
  ['yuv420p-16x12-25-5',['-vf','separatefields,weave,crop=16:10,separatefields'],'separatefields of yuv420p at height 10 is not implemented (Native reads past the chroma plane)'],
  ['yuv422p-16x12-25-5',['-vf','setfield=bff,fieldorder=tff'],'fieldorder of interlaced frames straight from the decoder is not implemented (Native processes them in place or copied depending on thread timing)'],
  ['yuv422p-16x12-25-5',['-vf','weave,hflip,fieldorder=tff'],"fieldorder after hflip on interlaced frames is not implemented (the frame's writability is not reproduced)"],
  ['yuv422p-16x12-25-5',['-vf','telecine,tmix=frames=2,separatefields'],'separatefields after tmix on frames with field flags set upstream is not implemented'],
  ['yuv422p-16x12-25-5',['-vf','weave,fieldorder=bff,fieldorder=tff'],"fieldorder after fieldorder on interlaced frames is not implemented (the frame's writability is not reproduced)"],
  ['gray-16x12-25-5',['-vf','telecine=pattern=0'],'telecine with a pattern of zeros only is not implemented'],
  ['yuv422p-16x12-25-5',['-vf','fieldorder=enable=1'],'fieldorder timeline (enable) is not implemented'],
  ['yuv422p-16x12-25-5',['-vf','weave=threads=2'],'weave generic option threads is not implemented'],
  ['yuv422p-16x12-25-5',['-vf',"telecine=pattern=\\'23\\'"],'Quoted or escaped telecine options are not implemented'],
  ['yuv422p-16x12-25-5',['-vf','setparams=range=pc,format=gbrp'],'setparams colour properties followed by a pixel format or size conversion (scale) are not implemented'],
  ['yuv422p-16x12-25-5',['-vf','setparams=colorspace=bt709,scale=8:6'],'setparams colour properties followed by a pixel format or size conversion (scale) are not implemented'],
  ['yuv422p-16x12-25-5',['-vf','setparams=chroma_location=top','-pix_fmt','yuv420p'],'setparams colour properties followed by a pixel format or size conversion (scale) are not implemented'],
  ['yuv420p-16x12-25-5',['-vf','setparams=range=pc,blackdetect=d=0:pix_th=0.05'],'blackdetect after setparams range is not implemented (frames here do not carry the colour properties blackdetect reads)'],
  ['yuv420p-16x12-25-5',['-vf','setparams=range=tv,setfield=tff,blackdetect'],'blackdetect after setparams range is not implemented (frames here do not carry the colour properties blackdetect reads)'],
  ['bgra-16x12-25-5',['-vf','setparams=color_trc=bt709,palettegen'],'palettegen after setparams color_trc is not implemented (frames here do not carry the colour properties palettegen reads)'],
  ['yuv422p-16x12-25-5',['-vf','weave,tmix=frames=2,select=not(mod(n\\,2))'],'select after tmix on frames with field flags set upstream is not implemented'],
  ['yuv422p-16x12-25-5',['-vf','telecine,tmix=frames=2,yadif'],'yadif after tmix on frames with field flags set upstream is not implemented'],
  ['yuv422p-16x12-25-5',['-vf','setfield=tff,tmix=frames=2,bwdif=deint=interlaced'],'bwdif after tmix on frames with field flags set upstream is not implemented'],
  ['yuv420p-16x12-25-5',['-vf','fieldorder'],'Video filter fieldorder input negotiates yuyv422, which is not implemented'],
  ['yuv422p-16x12-25-5',['-filter_complex','[0:v]split[a][b];[a]separatefields[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several('separatefields')],
  ['yuv422p-16x12-25-5',['-filter_complex','[0:v]setfield=tff[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],several('setfield')]
 ];
 for(const [name,options,message]of cases)for(const scheduler of ['activation','pull'] as const){
  const raw=sources.find(source=>source.name===name)!,args=[...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`;
  const expected=reference(join(root,raw.name),args.map(arg=>arg==='/other'?join(root,'other.out'):arg));
  // A pattern of zeros only makes Native's encoder fail (no time base); every other case succeeds in Native.
  if(message.includes('zeros only'))expect(expected.status,id).toBe(234);else expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  const actual=await candidate(inputs.get(raw.name)!,args,scheduler);
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1)!.message,id).toBe(message);
 }
 // The media backend (linear, frame-graph and replay paths) refuses the field filters before reading the input.
 for(const name of ['separatefields','weave','doubleweave','telecine','fieldorder','setfield','setparams']){
  const raw=sources.find(source=>source.name==='yuv422p-16x12-25-5')!,args=[...declared(raw),'-i','/in','-vf',name,'-c:v','rawvideo','-f','framecrc','/out'],expected=reference(join(root,raw.name),args),actual=await candidate(inputs.get(raw.name)!,args,'media');
  expect(expected.status,`${name}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,name).toBe(1);expect([actual.opens,actual.reads],name).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),name).toEqual({code:'unsupported-filter',message:`${name} is implemented only on the timed video backend with declared rawvideo input`});
 }
},300000);
/** Every declared rawvideo format with frame storage: the format each filter negotiates (separatefields and setparams take
 * every format, weave rejects paletted ones, telecine bitstream ones too, fieldorder also vertically subsampled ones) runs
 * byte-exact, or the layout without storage here is refused by name before output. */
it('negotiates the format Native picks from every rawvideo input, or refuses it by name',async()=>{
 const seen:string[]=[];
 for(const format of ['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp','rgb8','bgr8','rgb4_byte','bgr4_byte','monow','monob','pal8','yuv420p10le','gray16le','rgb565le','ya8','rgb0']){
  const path=join(root,`negotiation-${format}`);execFileSync(native,['-v','error','-y','-f','lavfi','-i','testsrc=size=8x8:rate=10','-frames:v','4','-pix_fmt',format,'-f','rawvideo',path]);
  const input=readFileSync(path),picked:string[]=[];
  for(const chain of ['separatefields','weave','telecine','weave,fieldorder=bff','setfield=tff,separatefields']){
   const shown=spawnSync(native,['-hide_banner','-filter_threads','1','-f','rawvideo','-pixel_format',format,'-video_size','8x8','-framerate','10','-i',path,'-vf',`${chain},showinfo`,'-f','null','-'],{encoding:'utf8'});
   const fmt=/fmt:([a-z0-9_]+)/.exec(shown.stderr)?.[1];expect(fmt,`${format} ${chain}`).toBeDefined();
   const args=['-f','rawvideo','-pixel_format',format,'-video_size','8x8','-framerate','10','-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=reference(path,args),actual=await candidate(input,args,'pull'),id=`${format} ${chain}`;
   expect(expected.status,id).toBe(0);
   if(actual.result.exitCode===0)expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());
   else{expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);expect(actual.result.diagnostics.at(-1)!.message,id).toMatch(/not implemented/);}
   picked.push(`${fmt}${actual.result.exitCode?'!':''}`);
  }
  seen.push(`${format}>${picked.join('/')}`);
 }
 expect(seen).toEqual(['yuv420p>yuv420p/yuv420p/yuv420p/yuyv422!/yuv420p','rgb24>rgb24/rgb24/rgb24/rgb24/rgb24','bgr24>bgr24/bgr24/bgr24/bgr24/bgr24',
  'yuv422p>yuv422p/yuv422p/yuv422p/yuv422p/yuv422p','yuv444p>yuv444p/yuv444p/yuv444p/yuv444p/yuv444p','gray>gray/gray/gray/gray/gray','nv12>nv12/nv12/nv12/yuyv422!/nv12',
  'nv21>nv21/nv21/nv21/yuyv422!/nv21','argb>argb/argb/argb/argb/argb','rgba>rgba/rgba/rgba/rgba/rgba','abgr>abgr/abgr/abgr/abgr/abgr','bgra>bgra/bgra/bgra/bgra/bgra',
  'yuva420p>yuva420p/yuva420p/yuva420p/yuva422p!/yuva420p','gbrp>gbrp/gbrp/gbrp/gbrp/gbrp','rgb8>rgb8/rgb8/rgb8/rgb8/rgb8','bgr8>bgr8/bgr8/bgr8/bgr8/bgr8',
  'rgb4_byte>rgb4_byte/rgb4_byte/rgb4_byte/rgb4_byte/rgb4_byte','bgr4_byte>bgr4_byte/bgr4_byte/bgr4_byte/bgr4_byte/bgr4_byte','monow>monow/monow/bgr4_byte/bgr4_byte/monow',
  'monob>monob/monob/bgr4_byte/bgr4_byte/monob','pal8>pal8!/rgb24!/rgb24!/rgb24!/pal8!','yuv420p10le>yuv420p10le!/yuv420p10le!/yuv420p10le!/yuv422p10be!/yuv420p10le!',
  'gray16le>gray16le!/gray16le!/gray16le!/gray16le!/gray16le!','rgb565le>rgb565le/rgb565le/rgb565le/rgb565le/rgb565le','ya8>ya8!/ya8!/ya8!/ya8!/ya8!',
  'rgb0>rgb0!/rgb0!/rgb0!/rgb0!/rgb0!']);
},600000);
/** The timed backend writes framecrc and rawvideo; framemd5 is compared as the md5 of every rawvideo frame. */
it('matches Native framemd5 hashes of field filter outputs',async()=>{
 const md5=(bytes:Buffer,size:number)=>Array.from({length:bytes.length/size},(_,n)=>createHash('md5').update(bytes.subarray(n*size,(n+1)*size)).digest('hex'));
 for(const [name,chain,frames]of [['yuv420p-16x12-25-9','separatefields',18],['rgb24-7x8-25-9','telecine',11],['yuv422p-13x4-30000_1001-9','weave,fieldorder=bff',4],['nv12-9x5-25-9','doubleweave=b',8]] as const){
  const source=sources.find(source=>source.name===name)!,hashes=spawnSync(native,['-v','error','-filter_threads','1',...declared(source),'-i',join(root,name),'-vf',chain,'-bitexact','-f','framemd5','-'],{encoding:'utf8'}).stdout.split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').at(-1)!.trim());
  const actual=await candidate(inputs.get(name)!,[...declared(source),'-i','/in','-vf',chain,'-bitexact','-c:v','rawvideo','-f','rawvideo','/out'],'pull');
  expect(actual.result.exitCode,name).toBe(0);expect(hashes.length,name).toBe(frames);expect(md5(actual.bytes,actual.bytes.length/frames),name).toEqual(hashes);
 }
},120000);
