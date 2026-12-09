import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
import {pixelLayout} from '@edge-ffmpeg/avutil';
const native=resolve('.build/reference/ffmpeg'),hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
const sources=[{name:'gray-25',format:'gray',size:'8x6',rate:'25'},{name:'yuv420p-ntsc',format:'yuv420p',size:'8x6',rate:'30000/1001'},{name:'rgb24-7-3',format:'rgb24',size:'6x4',rate:'7/3'}] as const;
/** Gapped selections with CFR duplication, VFR and passthrough output, setpts and trim neighbours, through R2 on workerd. */
const chains=['select=not(mod(n\\,3))','select=between(n\\,2\\,5)+eq(n\\,9),setpts=N/FRAME_RATE/TB','trim=start_frame=2,select=lt(selected_n\\,4)','hflip,select=gte(t\\,0.3)*lt(t\\,1)','select=0'] as const;
const times=[[[],[]],[[],['-fps_mode','vfr']],[[],['-fps_mode','passthrough']],[['-ss','0.08'],['-frames:v','3']]] as const;
const backends=['activation','producer','queued','pull'] as const;
const rows:{id:string;source:typeof sources[number];args:string[];backend:typeof backends[number]}[]=[];
for(const source of sources)for(const chain of chains)for(const [before,after]of times){const index=rows.length%2;rows.push({id:`${source.name}/${chain}/${[...before,'|',...after].join(' ')}`,source,backend:backends[rows.length%backends.length]!,
 args:['-y','-cpuflags','0','-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate,...before,'-i','/in',...(index?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),...after,'-bitexact','-c:v','rawvideo','-f',index?'rawvideo':'framecrc','/out']});}
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;const inputs=new Map<string,Buffer>(),expected=new Map<string,Buffer>();
const nativeRun=(args:readonly string[],name:string)=>spawnSync(native,['-v','error',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?join(root,'out'):arg)],{encoding:'utf8',timeout:10000});
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;root=mkdtempSync(join(tmpdir(),'edge-select-r2-'));
 for(const source of sources){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pixelLayout(source.format,width,height).bytes,data=Buffer.alloc(bytes*12);for(let i=0;i<data.length;i++)data[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;writeFileSync(join(root,source.name),data);inputs.set(source.name,data);}
 for(const row of rows){rmSync(join(root,'out'),{force:true});const run=nativeRun(row.args,row.source.name);expect(run.status,`${row.id}: ${run.stderr}`).toBe(0);let bytes=Buffer.alloc(0);try{bytes=readFileSync(join(root,'out'));}catch{/* an empty rawvideo output is not created */}expected.set(row.id,bytes);}
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/select-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile!.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/select-r2-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(hash(readFileSync(native))).toBe(identity);});
const profile=process.arch==='arm64'?'darwin-arm64':'linux-x64';
type Result={exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];sha256:string|null;opens:number;faults:number;temporary:number};
async function exec(args:readonly string[],backend:string,fault='none'){
 const response=await mf.dispatchFetch(`https://select.test/?backend=${backend}&profile=${profile}&fault=${fault}&args=`+encodeURIComponent(JSON.stringify(args.map(arg=>arg==='/in'?'/input/input.raw':arg==='/out'?'/output/result.raw':arg))));
 expect(response.status).toBe(200);return await response.json() as Result;
}
it('publishes Native select output on workerd with R2 input, spool stores and output',async()=>{
 for(const row of rows){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.delete('output/result.raw');
  expect(await exec(row.args,row.backend),`${row.backend} ${row.id}`).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,faults:0,temporary:0});
 }
 expect(rows.length).toBe(60);
},600000);
it('rolls back a failed R2 publication and keeps the previously published object',async()=>{
 const row=rows[0]!,sentinel=Buffer.from('previous select output');
 for(const backend of ['activation','pull'] as const){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.put('output/result.raw',sentinel);
  const result=await exec(row.args,backend,'publication');
  expect(result.exitCode,`${backend} ${JSON.stringify(result.diagnostics)}`).not.toBe(0);
  expect(result).toMatchObject({outputs:[],sha256:hash(sentinel),opens:1,temporary:0});expect(result.faults,backend).toBeGreaterThan(0);
  expect(await exec(row.args,backend)).toMatchObject({exitCode:0,outputs:['/output/result.raw'],sha256:hash(expected.get(row.id)!),temporary:0});
 }
},120000);
it('refuses unproven select combinations and Native option errors without touching the published R2 object',async()=>{
 const source=sources[0],declared=['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate],sentinel=Buffer.from('published before the refusal');
 await bucket.put('source/input.raw',inputs.get(source.name)!);
 const refusals:[string,readonly string[],number,string,string][]=[
  ['producer',['-vf','select=gt(scene\\,0.2)'],1,'unsupported-filter','select scene detection is not implemented'],
  ['activation',['-vf','select=isnan(concatdec_select)'],1,'unsupported-filter','select concatdec_select is not implemented'],
  ['pull',['-filter_complex','[0:v]select=lt(n\\,3)[a];[0:v]null[b];[a][b]hstack=shortest=1[out]','-map','[out]'],1,'unsupported-filter','select in graphs with several inputs, outputs, split or join filters is not implemented'],
  ['media',['-vf','select=lt(n\\,3)'],1,'unsupported-filter','select is implemented only on the timed video backend with declared rawvideo input'],
  ['activation',['-vf','select=n=0'],222,'invalid-arguments',"Error applying option 'n' to filter 'select': Result too large"],
  ['pull',['-vf','select=foo('],234,'invalid-arguments',"Error while parsing expression 'foo('"]
 ];
 for(const [backend,options,status,code,message]of refusals){
  const args=['-y','-cpuflags','0',...declared,'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],run=nativeRun(args,source.name);
  expect(run.status,`${backend} ${options.join(' ')}: ${run.stderr}`).toBe(status===1?0:status);
  await bucket.delete('output/result.raw');
  const fresh=await exec(args,backend);
  expect(fresh,backend).toMatchObject({exitCode:status,outputs:[],sha256:null,opens:0,temporary:0});expect(fresh.diagnostics.at(-1),backend).toEqual({code,message});
  expect(await bucket.get('output/result.raw')).toBeNull();
  // A refusal leaves an earlier published object as it was.
  await bucket.put('output/result.raw',sentinel);
  expect(await exec(args,backend)).toMatchObject({exitCode:status,outputs:[],sha256:hash(sentinel),opens:0,temporary:0});
 }
},120000);
