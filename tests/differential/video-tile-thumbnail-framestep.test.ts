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
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
// tile, thumbnail and framestep (packages/avfilter/src/video-ops/tile.ts, thumbnail.ts, framestep.ts) through the timed CLI backend
// against the pinned Native build.
const native=resolve('.build/reference/ffmpeg'),png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
/** testsrc rendered by the pinned build as rawvideo: gray, yuv420p and rgb24 at 10, 30000/1001 and 7/3 fps, 8x6 and 7x5 (odd chroma), with 0, 1, 5 and 11 frames. */
export const formats=['gray','yuv420p','rgb24'] as const;
export const rates=['10','30000/1001','7/3'] as const;
export const counts=[0,1,5,11] as const;
export const sizes=['8x6','7x5'] as const;
export const sources=sizes.flatMap(size=>formats.flatMap(format=>rates.flatMap(rate=>counts.map(frames=>({name:`${format}-${size}-${rate.replace('/','_')}-${frames}`,format,size,rate,frames})))));
/** Each filter alone (defaults, positional and keyed options, grids, margins, padding, colours, nb_frames, overlap clamping,
 * init_padding, batch sizes larger than the input) and beside each other, trim, setpts, select, fps, format and hflip. */
export const chains=[
 'framestep','framestep=2','framestep=step=3','framestep=20','framestep=2.5','framestep=2,framestep=2','setpts=2*PTS,framestep=3','framestep=3,setpts=PTS-STARTPTS',
 'trim=start_frame=1,framestep=2','fps=20,framestep=3','framestep=2,fps=5',
 'thumbnail','thumbnail=2','thumbnail=3','thumbnail=n=4:log=quiet','thumbnail=20','framestep=2,thumbnail=2','thumbnail=2,framestep=2',
 'select=not(mod(n\\,2)),thumbnail=2','thumbnail=3,setpts=N/TB','thumbnail=2,format=yuv444p',
 'tile=2x2','tile=3x1','tile=1x1','tile','tile=2x2:nb_frames=3','tile=2x2:margin=1:padding=2:color=red','tile=3x2:overlap=2','tile=2x2:overlap=5:init_padding=2',
 'tile=2x1:init_padding=1:color=0x336699@0.5','tile=layout=2x3:padding=1:color=white:nb_frames=5','tile=2x2:init_padding=9:margin=1','tile=3x1:1:2:3:yellow:0:0',
 'framestep=2,tile=2x2','thumbnail=2,tile=2x1:padding=1','tile=2x2,framestep=2','tile=2x1,tile=1x2','tile=2x2,hflip','format=yuv444p,tile=2x2:margin=1',
 'trim=start_frame=2,tile=2x1','tile=3x1:overlap=1,setpts=PTS-STARTPTS','setpts=3*PTS,tile=2x2'
] as const;
/** Input and output time options, frame limits, output rates and every -fps_mode. */
export const times:readonly (readonly [readonly string[],readonly string[]])[]=[
 [[],[]],[['-ss','0.1'],[]],[['-t','0.4'],[]],[[],['-t','0.5']],[[],['-frames:v','2']],[[],['-r','25']],[[],['-fps_mode','cfr']],[[],['-fps_mode','vfr']],[[],['-fps_mode','passthrough']]
];
let root='';const inputs=new Map<string,Buffer>();
beforeAll(()=>{
 localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-tile-thumbnail-'));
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
function reference(name:string,args:readonly string[],binary=native){
 const out=join(root,'reference.out');rmSync(out,{force:true});
 const run=spawnSync(binary,['-v','error','-y',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?out:arg)],{encoding:'utf8',timeout:20000,killSignal:'SIGKILL'});
 let bytes:Buffer|null=null;if(run.status===0)bytes=existsSync(out)?readFileSync(out):Buffer.alloc(0);/* an empty rawvideo output is not created */
 return {status:run.status,bytes,stderr:run.stderr};
}
/** Native results are shared by the scheduler runs of the same command. */
const cached=new Map<string,ReturnType<typeof reference>>(),memo=(name:string,args:readonly string[])=>{const key=name+'\0'+args.join('\0');let result=cached.get(key);if(!result){result=reference(name,args);cached.set(key,result);}return result;};
const declared=(source:{format:string;size:string;rate:string})=>['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];
const outputs=[['-c:v','rawvideo','-f','framecrc'],['-c:v','rawvideo','-f','rawvideo']] as const;
/** Four sources per chain and time profile, rotating through all 72 so every format, size, rate and frame count meets every chain. */
const rows=chains.flatMap((chain,c)=>times.flatMap((time,t)=>[0,1,2,3].map(k=>({chain,time,source:sources[(c*7+t*5+k*19)%sources.length]!,index:(c+t+k)%2,complex:(c+k)%2===1}))));
async function compare(row:{chain:string;time:readonly [readonly string[],readonly string[]];source:{name:string;format:string;size:string;rate:string};index:number;complex:boolean},scheduler:TimedVideoScheduler,failures:string[]){
 const {chain,time:[before,after],source,index,complex}=row,filter=complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain];
 const args=['-cpuflags','0',...declared(source),...before,'-i','/in',...filter,...after,'-bitexact',...outputs[index]!,'/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${source.name} ${args.join(' ')}`;
 if(expected.status!==0){failures.push(`${id}: unexpected native failure ${expected.status} ${expected.stderr}`);return;}
 if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);return;}
 if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs\n${expected.bytes!.toString(index===0?'utf8':'hex').slice(0,900)}\n--\n${actual.bytes.toString(index===0?'utf8':'hex').slice(0,900)}`);
}
const schedulers=[['activation',1],['pull',1],['producer',4],['read-frames',4],['queued',4],['scheduled',4]] as const;
it.each(schedulers)('matches Native tile, thumbnail and framestep through -vf and -filter_complex on the %s scheduler',async(scheduler,stride)=>{
 const failures:string[]=[];let checked=0;
 for(const [row,entry]of rows.entries()){if(row%stride)continue;checked++;await compare(entry,scheduler,failures);}
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');
 expect(checked).toBe(Math.ceil(rows.length/stride));
},3600000);
/** Every format tile draws in and thumbnail histograms, at an even and an odd size, with eleven frames. */
export const wideFormats=['gray','yuv420p','yuv422p','yuv444p','yuva420p','nv12','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'] as const;
export const wideChains=['tile=2x2','tile=3x2:margin=1:padding=1:color=0x4080c0@0.6:overlap=1','tile=2x1:init_padding=1:color=orange','thumbnail=3','thumbnail=4,tile=2x1:padding=2','framestep=3,tile=2x2'] as const;
it('matches Native on every eight-bit format tile and thumbnail run in, with Native negotiation of the others',async()=>{
 const failures:string[]=[];let checked=0;
 for(const format of wideFormats)for(const size of ['6x4','5x3'])for(const [c,chain]of wideChains.entries())for(const scheduler of ['activation','pull'] as const){
  const name=`wide-${format}-${size}`;
  if(!inputs.has(name)){const path=join(root,name);execFileSync(native,['-v','error','-y','-f','lavfi','-i',`testsrc=size=${size}:rate=10`,'-frames:v','11','-pix_fmt',format,'-f','rawvideo',path]);inputs.set(name,readFileSync(path));}
  const args=['-cpuflags','0','-f','rawvideo','-pixel_format',format,'-video_size',size,'-framerate','10','-i','/in','-vf',chain,'-bitexact',...outputs[c%2]!,'/out'],expected=memo(name,args),actual=await candidate(inputs.get(name)!,args,scheduler),id=`${scheduler} ${name} ${chain}`;
  checked++;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  if(actual.result.exitCode!==0){failures.push(`${id}: ${JSON.stringify(actual.result.diagnostics)}`);continue;}
  if(!actual.bytes.equals(expected.bytes!))failures.push(`${id}: output differs`);
 }
 expect(failures.slice(0,6).join('\n'),String(failures.length)).toBe('');expect(checked).toBe(13*2*6*2);
},600000);
/** Per-frame MD5 of a rawvideo stream, compared with the hash column of Native framemd5. */
const frameHashes=(bytes:Buffer,frameBytes:number)=>Array.from({length:bytes.length/frameBytes},(_,i)=>createHash('md5').update(bytes.subarray(i*frameBytes,(i+1)*frameBytes)).digest('hex'));
const nativeHashes=(text:string)=>text.split('\n').filter(line=>/^\d+,/.test(line)).map(line=>line.split(',').at(-1)!.trim());
it('matches the Native framemd5 frame hashes of contact sheets and selections',async()=>{
 let checked=0;
 const cases:readonly (readonly [string,string,string,readonly string[]])[]=[
  ['yuv420p','8x6','thumbnail=3,tile=2x2',[]],['rgb24','7x5','framestep=2,tile=3x1:padding=1:color=gray',[]],['gray','7x5','tile=2x2:margin=2:color=white',['-frames:v','1']],
  ['yuv420p','7x5','thumbnail=2',[]],['rgb24','8x6','framestep=4',[]],['yuv420p','8x6','tile=3x2:overlap=3:init_padding=1',[]]
 ];
 for(const [format,size,chain,after]of cases){
  const name=`${format}-${size}-10-11`;
  // framemd5 is a variable-rate muxer and rawvideo a constant-rate one: both run passthrough for the per-frame hashes.
  const md5=memo(name,['-cpuflags','0',...declared({format,size,rate:'10'}),'-i','/in','-vf',chain,...after,'-fps_mode','passthrough','-bitexact','-c:v','rawvideo','-f','framemd5','/out']);
  expect(md5.status,md5.stderr).toBe(0);
  const hashes=nativeHashes(md5.bytes!.toString());expect(hashes.length,chain).toBeGreaterThan(0);
  for(const scheduler of ['activation','pull','producer','scheduled'] as const){
   const args=['-cpuflags','0',...declared({format,size,rate:'10'}),'-i','/in','-vf',chain,...after,'-fps_mode','passthrough','-bitexact','-c:v','rawvideo','-f','rawvideo','/out'],actual=await candidate(inputs.get(name)!,args,scheduler);
   expect(actual.result.exitCode,`${scheduler} ${chain} ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);
   const frame=Number(md5.bytes!.toString().split('\n').find(line=>/^\d+,/.test(line))!.split(',')[4]);
   expect(frameHashes(actual.bytes,frame),`${scheduler} ${chain}`).toEqual(hashes);checked++;
  }
 }
 expect(checked).toBe(24);
},180000);
it('matches a Native contact sheet encoded as PNG by the PNG oracle when the timed rawvideo sheet is encoded by the media backend',async()=>{
 // The timed backend writes rawvideo and framecrc only and the PNG oracle build has no tile filter: the sheet is compared as
 // rawvideo first, then both PNG encoders take the same pixels (thumbnail batches, scaled, tiled, first sheet only).
 const oracle=verifyPngFilterReference();let checked=0;
 for(const [format,size,chain,sheetSize]of [['rgb24','8x6','thumbnail=3,scale=4:-1,tile=2x2:padding=1:margin=1','11x9'],['rgba','7x5','framestep=2,tile=3x2:color=navy','21x10'],['gray','8x6','thumbnail=2,tile=2x2','16x12']] as const){
  const name=`png-${format}-${size}`,path=join(root,name);
  execFileSync(native,['-v','error','-y','-f','lavfi','-i',`testsrc=size=${size}:rate=10`,'-frames:v','11','-pix_fmt',format,'-f','rawvideo',path]);inputs.set(name,readFileSync(path));
  const args=['-cpuflags','0','-f','rawvideo','-pixel_format',format,'-video_size',size,'-framerate','10','-i','/in','-vf',chain,'-frames:v','1','-bitexact','-c:v','rawvideo','-f','rawvideo','/out'];
  const sheet=reference(name,args);expect(sheet.status,sheet.stderr).toBe(0);
  const [w,h]=sheetSize.split('x').map(Number) as [number,number];expect(sheet.bytes!.length,chain).toBe(pixelLayout(format,w,h).bytes);
  const actual=await candidate(inputs.get(name)!,args,'activation');expect(actual.result.exitCode,JSON.stringify(actual.result.diagnostics)).toBe(0);expect(actual.bytes.equals(sheet.bytes!),chain).toBe(true);
  const sheetFile=join(root,`${name}.sheet`);writeFileSync(sheetFile,sheet.bytes!);
  const encode=['-f','rawvideo','-pixel_format',format,'-video_size',sheetSize,'-framerate','1','-i','/in','-c:v','png','-bitexact','-f','image2pipe','/out'];
  const expected=spawnSync(oracle,['-v','error','-y',...encode.map(arg=>arg==='/in'?sheetFile:arg==='/out'?'pipe:1':arg)],{timeout:20000,maxBuffer:1<<24});expect(expected.status,String(expected.stderr)).toBe(0);
  const encoded=await candidate(actual.bytes,encode,'media');expect(encoded.result.exitCode,JSON.stringify(encoded.result.diagnostics)).toBe(0);
  expect(encoded.bytes.equals(expected.stdout),`${chain} PNG`).toBe(true);checked++;
 }
 expect(checked).toBe(3);
},180000);
/** Native ff_filter_opt_parse whitespace, trailing separators, positional order, overrides and the numeric option forms. */
export const syntax=['tile=','tile=2x2:','tile = 2x2 : margin = 1 ','tile=layout=3x1:layout=2x2','tile=2x2:color=RED','tile=2x2:color=#ff000080','tile=2x2:color=0x00FF00@0x80','tile=2x2:color=Blue@0.25',
 'tile=2x2:overlap=max:padding=min','tile=2x2:nb_frames=default','tile=hd480:nb_frames=2','tile=2x2:margin=1e0','tile=2x2:margin=+2','tile=2x2:overlap=1.5','tile=2x2:overlap=2.5','tile=2x2:init_padding=none',
 'framestep=','framestep=step=1e0','framestep= 3 ','framestep=step=max','framestep=step=default','thumbnail=n=2:n=3','thumbnail=3:verbose','thumbnail=log=info:n=2','thumbnail=log=-8:n=2','thumbnail=n=2.5'];
it('matches Native tile, thumbnail and framestep option syntax, shorthand and last-wins overrides',async()=>{
 const source=sources.find(source=>source.name==='yuv420p-8x6-10-11')!;let checked=0;
 for(const chain of syntax)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(source),'-i','/in','-vf',chain,'-frames:v','2','-bitexact','-c:v','rawvideo','-f','framecrc','/out'],expected=memo(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${scheduler} ${chain}`;
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);
  // tile=hd480 builds an 852x480 grid of 8x6 frames (about 29 MB per sheet): the frame bound refuses it before output.
  if(chain.startsWith('tile=hd480')){expect(actual.result.exitCode,id).toBe(1);expect(actual.result.diagnostics.at(-1)?.code,id).toBe('resource-budget');expect(actual.opens,id).toBe(0);checked++;continue;}
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(0);expect(actual.bytes.toString(),id).toBe(expected.bytes!.toString());checked++;
 }
 expect(checked).toBe(syntax.length*2);
},300000);
/** Option, init and configuration errors with the Native status and message. */
export const errors:readonly (readonly [string,number,string])[]=[
 ['framestep=0',222,"Error applying option 'step' to filter 'framestep': Result too large"],
 ['framestep=x',234,"Error applying option 'step' to filter 'framestep': Invalid argument"],
 ['framestep=step=',234,"Error applying option 'step' to filter 'framestep': Invalid argument"],
 ['framestep=foo=1',8,"Error applying option 'foo' to filter 'framestep': Option not found"],
 ['framestep=2:3',234,"No option name near '3'"],
 ['framestep=step=2147483648',222,"Error applying option 'step' to filter 'framestep': Result too large"],
 ['thumbnail=1',222,"Error applying option 'n' to filter 'thumbnail': Result too large"],
 ['thumbnail=n=-5',222,"Error applying option 'n' to filter 'thumbnail': Result too large"],
 ['thumbnail=n=2:log=bogus',234,"Error applying option 'log' to filter 'thumbnail': Invalid argument"],
 ['thumbnail=n=nan',234,"Error applying option 'n' to filter 'thumbnail': Invalid argument"],
 ['thumbnail=bar=2',8,"Error applying option 'bar' to filter 'thumbnail': Option not found"],
 ['thumbnail=2:quiet:3',234,"No option name near '3'"],
 ['tile=0x2',234,"Error applying option 'layout' to filter 'tile': Invalid argument"],
 ['tile=2x',234,"Error applying option 'layout' to filter 'tile': Invalid argument"],
 ['tile=2x2x',234,"Error applying option 'layout' to filter 'tile': Invalid argument"],
 ['tile=2x2:nb_frames=5',234,'nb_frames must be less than or equal to 2x2=4'],
 ['tile=2x2:color=nope',234,"Error applying option 'color' to filter 'tile': Invalid argument"],
 ['tile=2x2:color=#12345',234,"Error applying option 'color' to filter 'tile': Invalid argument"],
 ['tile=2x2:color=red@2',234,"Error applying option 'color' to filter 'tile': Invalid argument"],
 ['tile=2x2:margin=1025',222,"Error applying option 'margin' to filter 'tile': Result too large"],
 ['tile=2x2:padding=-1',222,"Error applying option 'padding' to filter 'tile': Result too large"],
 ['tile=2x2:overlap=-1',222,"Error applying option 'overlap' to filter 'tile': Result too large"],
 ['tile=2x2:foo=1',8,"Error applying option 'foo' to filter 'tile': Option not found"],
 ['tile=1:2:3:4:red:0:0:9',234,"No option name near '9'"],
 ['tile=2x2:enable=1',176,"Timeline ('enable' option) not supported with filter 'tile'"],
 ['tile=100000x100000',234,'Tile size 100000x100000 is insane.'],
 ['tile=70000x70000:padding=1024',234,'Tile size 70000x70000 is insane.'],
 ['tile=300000000x1',234,'Total width 300000000x8 is too much.'],
 ['tile=1x400000000',234,'Total height 400000000x6 is too much.'],
 ['tile=enable=1:margin=-2',222,"Error applying option 'margin' to filter 'tile': Result too large"]
];
it('fails invalid tile, thumbnail and framestep options in both builds with the Native status and message before opening output',async()=>{
 let checked=0;
 for(const frames of ['yuv420p-8x6-10-11','gray-8x6-7_3-0'])for(const [chain,status,message]of errors)for(const scheduler of ['activation','pull'] as const){
  const source=sources.find(source=>source.name===frames)!,complex=scheduler==='pull',args=['-cpuflags','0',...declared(source),'-i','/in',...(complex?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),'-c:v','rawvideo','-f','rawvideo','/out'],expected=reference(source.name,args),actual=await candidate(inputs.get(source.name)!,args,scheduler),id=`${frames} ${scheduler} ${chain}`;
  expect(expected.status,id).toBe(status);expect(expected.stderr,id).toContain(message);
  expect(actual.result.exitCode,`${id}: ${JSON.stringify(actual.result.diagnostics)}`).toBe(status);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'invalid-arguments',message});checked++;
 }
 expect(checked).toBe(errors.length*4);
},300000);
it('refuses unproven tile, thumbnail and framestep combinations before opening output while Native succeeds',async()=>{
 const raw=sources.find(source=>source.name==='yuv420p-8x6-10-11')!;
 const several=(name:string)=>`${name} in graphs with several inputs, outputs, split or join filters is not implemented`;
 const timed:readonly [readonly string[],string][]=[
  [['-vf','framestep=enable=1'],'framestep timeline (enable) is not implemented'],
  [['-vf','thumbnail=enable=lt(t\\,1)'],'thumbnail timeline (enable) is not implemented'],
  [['-vf',"thumbnail=n=\\'3\\'"],'Quoted or escaped thumbnail options are not implemented'],
  [['-vf','thumbnail=enable=1'],'thumbnail timeline (enable) is not implemented'],
  [['-vf','tile=2x2:threads=2'],'tile generic option threads is not implemented'],
  [['-vf','tile=2x2:color=random'],'tile color=random (a random colour) is not implemented'],
  [['-vf','tile=2x2:color=bikeshed@0.5'],'tile color=bikeshed (a random colour) is not implemented'],
  [['-vf','tile=none'],'tile layout=none is not implemented'],
  [['-vf',"tile=2x2:margin=\\'1\\'"],'Quoted or escaped tile options are not implemented'],
  [['-vf','tile=2x2:margin=1+1'],'Only numeric tile margin values are implemented'],
  [['-vf','framestep=step=2*2'],'Only numeric framestep step values are implemented'],
  [['-vf','thumbnail=n=65537'],'thumbnail batch sizes above 65536 frames are not implemented'],
  [['-filter_complex','[0:v]split[a][b];[a]tile=2x2[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several('tile')],
  [['-filter_complex','[0:v]thumbnail=2[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],several('thumbnail')],
  [['-filter_complex','[0:v]split[a][b];[a]framestep=2[x];[b]null[y]','-map','[x]','-c:v','rawvideo','-f','rawvideo','/other','-map','[y]'],several('framestep')]
 ];
 for(const [options,message]of timed)for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],id=`${scheduler} ${options.join(' ')}`;
  // layout=none stores 0x0: init then divides by zero (arm64 udiv/sdiv give 0, x86-64 traps), so Native fails only by accident here.
  const expected=reference(raw.name,args.map(arg=>arg==='/other'?join(root,'other.out'):arg));expect(expected.status,`${id}: ${expected.stderr}`).toBe(options[1]==='tile=none'?234:0);
  const actual=await candidate(inputs.get(raw.name)!,args,scheduler);
  expect(actual.result.exitCode,`${id} ${JSON.stringify(actual.result.diagnostics)}`).toBe(1);expect([actual.opens,actual.commits],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message});
 }
 // An nv21 link negotiates itself for tile (ff_draw_supported_pixel_formats lists it), which draws only in the certified layouts.
 const nv21=join(root,'nv21-8x6');execFileSync(native,['-v','error','-y','-f','lavfi','-i','testsrc=size=8x6:rate=10','-frames:v','5','-pix_fmt','nv21','-f','rawvideo',nv21]);inputs.set('nv21-8x6',readFileSync(nv21));
 for(const scheduler of ['activation','pull'] as const){
  const args=['-cpuflags','0','-f','rawvideo','-pixel_format','nv21','-video_size','8x6','-framerate','10','-i','/in','-vf','tile=2x2','-c:v','rawvideo','-f','rawvideo','/out'];
  expect(reference('nv21-8x6',args).status).toBe(0);
  const actual=await candidate(inputs.get('nv21-8x6')!,args,scheduler);
  expect(actual.result.exitCode,scheduler).toBe(1);expect([actual.opens,actual.commits],scheduler).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),scheduler).toEqual({code:'unsupported-filter',message:'tile in pixel format nv21 is not implemented'});
 }
 // The media backend's linear, frame-graph and replay paths.
 for(const [options,name] of [[['-vf','tile=2x2'],'tile'],[['-filter_complex','[0:v]thumbnail=2[out]','-map','[out]'],'thumbnail'],[['-vf','hflip,framestep=2'],'framestep']] as const){
  const args=['-cpuflags','0',...declared(raw),'-i','/in',...options,'-c:v','rawvideo','-f','framecrc','/out'],id=options.join(' '),expected=reference(raw.name,args),actual=await candidate(inputs.get(raw.name)!,args,'media');
  expect(expected.status,`${id}: ${expected.stderr}`).toBe(0);expect(actual.result.exitCode,id).toBe(1);expect([actual.opens,actual.reads],id).toEqual([0,0]);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'unsupported-filter',message:`${name} is implemented only on the timed video backend with declared rawvideo input`});
 }
},180000);
it('refuses thumbnail batches and tile sheets beyond the state and frame budgets without publishing output',async()=>{
 const raw=sources.find(source=>source.name==='rgb24-8x6-10-11')!,input=Buffer.concat([inputs.get(raw.name)!,inputs.get(raw.name)!,inputs.get(raw.name)!]);
 const tight={...budget,maxResidentBytes:14000,maxBufferBytes:4096};
 for(const scheduler of ['activation','pull','producer','read-frames','queued','scheduled'] as const){
  const args=['-cpuflags','0',...declared(raw),'-i','/in','-vf','thumbnail=30','-c:v','rawvideo','-f','rawvideo','/out'],actual=await candidate(input,args,scheduler,tight),id=`${scheduler} thumbnail`;
  expect(actual.result.exitCode,id).toBe(1);expect(actual.commits,id).toBe(0);
  expect(actual.result.diagnostics.at(-1),id).toEqual({code:'resource-budget',message:expect.stringMatching(/^(?:thumbnail buffering \d+ frames exceeds the \d+-byte state budget|Actor retained frame budget exceeded)$/)});
  const sheet=['-cpuflags','0',...declared(raw),'-i','/in','-vf','tile=64x64','-c:v','rawvideo','-f','rawvideo','/out'],refused=await candidate(input,sheet,scheduler,tight);
  expect(refused.result.exitCode,`${scheduler} tile`).toBe(1);expect([refused.opens,refused.commits],`${scheduler} tile`).toEqual([0,0]);expect(refused.result.diagnostics.at(-1)?.code,`${scheduler} tile`).toBe('resource-budget');
  // Within the budget the same batch runs.
  const small=await candidate(inputs.get(raw.name)!,['-cpuflags','0',...declared(raw),'-i','/in','-vf','thumbnail=3','-c:v','rawvideo','-f','rawvideo','/out'],scheduler,tight);
  expect(small.result.exitCode,`${scheduler} ${JSON.stringify(small.result.diagnostics)}`).toBe(0);
 }
},120000);
