import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
import {pixelLayout} from '@edge-ffmpeg/avutil';
const native=resolve('.build/reference/ffmpeg'),hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
const sources=[{name:'yuv420p-25',format:'yuv420p',size:'8x8',rate:'25'},{name:'rgb24-ntsc',format:'rgb24',size:'8x12',rate:'30000/1001'},{name:'yuva420p-7_3',format:'yuva420p',size:'7x9',rate:'7/3'}] as const;
/** The default kernel, blur and sharpen at the amount limits, scalebits 24, chroma on, and unsharp beside hflip, pad, trim,
 * setpts, fps and scale, through R2 on workerd (rgb24 negotiates yuv444p as Native does). */
const chains=['unsharp','unsharp=3:3:-2:3:3:5','unsharp=23:3:5','hflip,unsharp=lx=5:ly=3:la=1.2:ca=0.4','pad=w=iw+2:h=ih+2:x=1:y=1,unsharp=3:3:2',
 'trim=start_frame=1,unsharp=3:5:-1,setpts=PTS-STARTPTS','unsharp=3:3:1,fps=10','scale=10:12,unsharp=3:3:0.7'] as const;
const times=[[[],[]],[['-ss','0.2'],[]],[[],['-t','0.6','-fps_mode','cfr']]] as const;
const backends=['activation','producer','queued','pull'] as const;
const rows:{id:string;source:typeof sources[number];args:string[];backend:typeof backends[number]}[]=[];
for(const source of sources)for(const chain of chains)for(const [before,after]of times){const index=rows.length%2;rows.push({id:`${source.name}/${chain}/${[...before,'|',...after].join(' ')}`,source,backend:backends[rows.length%backends.length]!,
 args:['-y','-cpuflags','0','-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate,...before,'-i','/in',...(index?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),...after,'-bitexact','-c:v','rawvideo','-f',index?'rawvideo':'framecrc','/out']});}
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;const inputs=new Map<string,Buffer>(),expected=new Map<string,Buffer>();
const nativeRun=(args:readonly string[],name:string)=>spawnSync(native,['-v','error',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?join(root,'out'):arg)],{encoding:'utf8',timeout:10000});
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;root=mkdtempSync(join(tmpdir(),'edge-unsharp-r2-'));
 for(const source of sources){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pixelLayout(source.format,width,height).bytes,data=Buffer.alloc(bytes*12);for(let i=0;i<data.length;i++)data[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;writeFileSync(join(root,source.name),data);inputs.set(source.name,data);}
 for(const row of rows){rmSync(join(root,'out'),{force:true});const run=nativeRun(row.args,row.source.name);expect(run.status,`${row.id}: ${run.stderr}`).toBe(0);expected.set(row.id,readFileSync(join(root,'out')));}
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/unsharp-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile!.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/unsharp-r2-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(hash(readFileSync(native))).toBe(identity);});
const profile=process.arch==='arm64'?'darwin-arm64':'linux-x64';
type Result={exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];sha256:string|null;opens:number;faults:number;temporary:number};
async function exec(args:readonly string[],backend:string,fault='none'){
 const response=await mf.dispatchFetch(`https://unsharp.test/?backend=${backend}&profile=${profile}&fault=${fault}&args=`+encodeURIComponent(JSON.stringify(args.map(arg=>arg==='/in'?'/input/input.raw':arg==='/out'?'/output/result.raw':arg))));
 expect(response.status).toBe(200);return await response.json() as Result;
}
it('publishes Native unsharp output on workerd with R2 input, spool stores and output',async()=>{
 for(const row of rows){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.delete('output/result.raw');
  expect(await exec(row.args,row.backend),`${row.backend} ${row.id}`).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,faults:0,temporary:0});
 }
 expect(rows.length).toBe(72);
},600000);
it('rolls back a failed R2 publication and keeps the previously published object',async()=>{
 const row=rows[1]!,sentinel=Buffer.from('previous unsharp output');
 for(const backend of ['activation','pull'] as const){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.put('output/result.raw',sentinel);
  const result=await exec(row.args,backend,'publication');
  expect(result.exitCode,`${backend} ${JSON.stringify(result.diagnostics)}`).not.toBe(0);
  expect(result).toMatchObject({outputs:[],sha256:hash(sentinel),opens:1,temporary:0});expect(result.faults,backend).toBeGreaterThan(0);
  expect(await exec(row.args,backend)).toMatchObject({exitCode:0,outputs:['/output/result.raw'],sha256:hash(expected.get(row.id)!),temporary:0});
 }
},120000);
it('refuses unproven unsharp combinations and Native option errors without touching the published R2 object',async()=>{
 const sentinel=Buffer.from('published before the refusal');
 const declared=(index:number)=>{const source=sources[index]!;return ['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];};
 const rows:[number,string,readonly string[],number,string,string,boolean][]=[
  [2,'producer',['-vf','unsharp=3:3:1:3:3:0:3:3:1'],1,'unsupported-filter','unsharp with a nonzero alpha amount on a format with alpha is not implemented (Native has no alpha workspace)',false],
  [0,'activation',['-vf','unsharp=3:3:enable=1'],1,'unsupported-filter','unsharp timeline (enable) is not implemented',true],
  [0,'pull',['-vf','unsharp=threads=2'],1,'unsupported-filter','unsharp generic option threads is not implemented',true],
  [0,'queued',['-vf',"unsharp=la=\\'1\\'"],1,'unsupported-filter','Quoted or escaped unsharp options are not implemented',true],
  [2,'pull',['-vf','unsharp=lx=13:ly=13'],1,'unsupported-filter','unsharp on inputs shorter than 4*(ly/2)=24 rows is not implemented (Native runs no slice and leaves the output buffer unwritten)',true],
  [0,'activation',['-vf','unsharp=la=6'],222,'invalid-arguments',"Error applying option 'la' to filter 'unsharp': Result too large",true],
  [0,'producer',['-vf','unsharp=lx=23:ly=23'],234,'invalid-arguments','luma matrix size (lx/2+ly/2)*2=44 greater than maximum value 25',true],
  [0,'pull',['-vf','unsharp=cy=4'],234,'invalid-arguments','Invalid even size for chroma matrix size 5x4',true],
  [0,'queued',['-vf','unsharp=foo=1'],8,'invalid-arguments',"Error applying option 'foo' to filter 'unsharp': Option not found",true]
 ];
 for(const [index,backend,options,status,code,message,runNative]of rows){
  const source=sources[index]!,args=['-y','-cpuflags','0',...declared(index),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'];
  // Native dereferences the missing alpha workspace for a nonzero alpha amount, so that row is not run there.
  if(runNative){const run=nativeRun(args,source.name);expect(run.status,`${backend} ${options.join(' ')}: ${run.stderr}`).toBe(status===1?0:status);}
  await bucket.put('source/input.raw',inputs.get(source.name)!);await bucket.delete('output/result.raw');
  const fresh=await exec(args,backend);
  expect(fresh,`${backend} ${options.join(' ')}`).toMatchObject({exitCode:status,outputs:[],sha256:null,opens:0,temporary:0});expect(fresh.diagnostics.at(-1),backend).toEqual({code,message});
  expect(await bucket.get('output/result.raw')).toBeNull();
  // A refusal leaves an earlier published object as it was.
  await bucket.put('output/result.raw',sentinel);
  expect(await exec(args,backend)).toMatchObject({exitCode:status,outputs:[],sha256:hash(sentinel),opens:0,temporary:0});
 }
},120000);
