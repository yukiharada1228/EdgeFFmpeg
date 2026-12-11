import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
import {pixelLayout} from '@edge-ffmpeg/avutil';
const native=resolve('.build/reference/ffmpeg'),hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
const sources=[{name:'yuv420p-25',format:'yuv420p',size:'8x8',rate:'25'},{name:'rgb24-ntsc',format:'rgb24',size:'8x12',rate:'30000/1001'},{name:'nv12-7_3',format:'nv12',size:'10x8',rate:'7/3'}] as const;
/** Positioned, centred, exact and clipped crops, crop beside hflip, scale, trim/setpts and fps, and per-frame n/t positions
 * (actor and timed schedulers only), through R2 on workerd; the media backend runs the linear and frame-graph paths. */
const chains=['crop=4:4:1:1','crop=w=iw/2:h=ih-2:exact=1:x=1:y=1','crop=out_w=iw-4:out_h=ih-3','hflip,crop=5:3:100:-1','scale=10:12,crop=6:6:2:2',
 'trim=start_frame=1,crop=4:4,setpts=PTS-STARTPTS','crop=6:4,fps=10','crop=4:4:x=mod(n*2\\,iw-ow):y=t*10'] as const;
const times=[[[],[]],[['-ss','0.2'],[]],[[],['-t','0.6','-fps_mode','cfr']]] as const;
const backends=['media','activation','producer','pull'] as const;
/** Chains whose operators run only on the actor and timed paths (trim, setpts, fps and per-frame n/t crops). */
const timedOnly=(chain:string)=>/trim|setpts|fps|n\*/.test(chain);
const rows:{id:string;source:typeof sources[number];args:string[];backend:typeof backends[number]}[]=[];
for(const source of sources)for(const chain of chains)for(const [before,after]of times){const index=rows.length%2,backend=backends[rows.length%backends.length]!;rows.push({id:`${source.name}/${chain}/${[...before,'|',...after].join(' ')}`,source,backend:backend==='media'&&timedOnly(chain)?'producer':backend,
 args:['-y','-cpuflags','0','-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate,...before,'-i','/in',...(index?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),...after,'-bitexact','-c:v','rawvideo','-f',index?'rawvideo':'framecrc','/out']});}
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;const inputs=new Map<string,Buffer>(),expected=new Map<string,Buffer>();
const nativeRun=(args:readonly string[],name:string)=>spawnSync(native,['-v','error',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?join(root,'out'):arg)],{encoding:'utf8',timeout:10000});
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;root=mkdtempSync(join(tmpdir(),'edge-crop-r2-'));
 for(const source of sources){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pixelLayout(source.format,width,height).bytes,data=Buffer.alloc(bytes*12);for(let i=0;i<data.length;i++)data[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;writeFileSync(join(root,source.name),data);inputs.set(source.name,data);}
 for(const row of rows){rmSync(join(root,'out'),{force:true});const run=nativeRun(row.args,row.source.name);expect(run.status,`${row.id}: ${run.stderr}`).toBe(0);expected.set(row.id,readFileSync(join(root,'out')));}
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/crop-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile!.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/crop-r2-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(hash(readFileSync(native))).toBe(identity);});
const profile=process.arch==='arm64'?'darwin-arm64':'linux-x64';
type Result={exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];sha256:string|null;opens:number;faults:number;temporary:number};
async function exec(args:readonly string[],backend:string,fault='none'){
 const response=await mf.dispatchFetch(`https://crop.test/?backend=${backend}&profile=${profile}&fault=${fault}&args=`+encodeURIComponent(JSON.stringify(args.map(arg=>arg==='/in'?'/input/input.raw':arg==='/out'?'/output/result.raw':arg))));
 expect(response.status).toBe(200);return await response.json() as Result;
}
it('publishes Native crop output on workerd with R2 input, spool stores and output',async()=>{
 for(const row of rows){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.delete('output/result.raw');
  expect(await exec(row.args,row.backend),`${row.backend} ${row.id}`).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,faults:0,temporary:0});
 }
 expect(rows.length).toBe(72);
},600000);
it('rolls back a failed R2 publication and keeps the previously published object',async()=>{
 const row=rows[1]!,sentinel=Buffer.from('previous crop output');
 for(const backend of ['media','pull'] as const){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.put('output/result.raw',sentinel);
  const result=await exec(row.args,backend,'publication');
  expect(result.exitCode,`${backend} ${JSON.stringify(result.diagnostics)}`).not.toBe(0);
  expect(result).toMatchObject({outputs:[],sha256:hash(sentinel),opens:1,temporary:0});expect(result.faults,backend).toBeGreaterThan(0);
  expect(await exec(row.args,backend)).toMatchObject({exitCode:0,outputs:['/output/result.raw'],sha256:hash(expected.get(row.id)!),temporary:0});
 }
},120000);
it('refuses unproven crop combinations and Native option errors without touching the published R2 object',async()=>{
 const sentinel=Buffer.from('published before the refusal');
 const declared=(index:number)=>{const source=sources[index]!;return ['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];};
 // [source, backend, options, Native status (0: Native succeeds), expected diagnostic code (null: any), message fragment]
 const rows:[number,string,readonly string[],number,string|null,string][]=[
  [0,'media',['-vf','crop=4:4:x=n'],0,null,'crop x/y expressions of n or t need per-frame state'],
  [0,'media',['-vf','crop=4:4:threads=2'],0,null,'crop generic option threads is not implemented'],
  [2,'media',['-vf','crop=9:3:1:1:exact=1'],0,null,'line padding'],
  [0,'media',['-vf','crop=16:2'],234,null,"Invalid too big or non positive size for width '16' or height '2'"],
  [0,'media',['-vf','crop=w=nan'],234,null,"Error when evaluating the expression 'nan'"],
  [0,'media',['-vf','crop=foo=1'],8,null,"Error applying option 'foo' to filter 'crop': Option not found"],
  [0,'media',['-vf','crop=enable=1'],176,null,"Timeline ('enable' option) not supported with filter 'crop'"],
  [0,'pull',['-vf','crop=0:2'],234,null,'crop'],
  [0,'producer',['-vf','crop=enable=1'],176,null,'crop']
 ];
 for(const [index,backend,options,status,code,message]of rows){
  const source=sources[index]!,args=['-y','-cpuflags','0',...declared(index),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'];
  const run=nativeRun(args,source.name);expect(run.status,`${backend} ${options.join(' ')}: ${run.stderr}`).toBe(status);if(status)expect(run.stderr).toContain(message==='crop'?'':message);
  await bucket.put('source/input.raw',inputs.get(source.name)!);await bucket.delete('output/result.raw');
  const fresh=await exec(args,backend);
  expect(fresh,`${backend} ${options.join(' ')}`).toMatchObject({outputs:[],sha256:null,opens:0,temporary:0});expect(fresh.exitCode,backend).not.toBe(0);expect(JSON.stringify(fresh.diagnostics),backend).toContain(JSON.stringify(message).slice(1,-1));if(code)expect(fresh.diagnostics.at(-1)?.code).toBe(code);
  expect(await bucket.get('output/result.raw')).toBeNull();
  // A refusal leaves an earlier published object as it was.
  await bucket.put('output/result.raw',sentinel);
  expect(await exec(args,backend)).toMatchObject({outputs:[],sha256:hash(sentinel),opens:0,temporary:0});
 }
},120000);
