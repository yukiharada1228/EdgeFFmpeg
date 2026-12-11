import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
import {pixelLayout} from '@edge-ffmpeg/avutil';
const native=resolve('.build/reference/ffmpeg'),hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
const sources=[{name:'yuv420p-25',format:'yuv420p',size:'8x8',rate:'25',chains:['negate','negate=components=y+u','negate=negate_alpha=1','hflip,negate=components=y,vflip','negate,scale=10:12','crop=6:6:1:1,negate=components=v+u']},
 {name:'rgb24-ntsc',format:'rgb24',size:'8x12',rate:'30000/1001',chains:['negate','negate=components=r+g','negate=negate_alpha=1','hflip,negate=components=r,vflip','negate,scale=10:12','crop=6:6:1:1,negate=components=b+g']},
 {name:'yuva420p-7_3',format:'yuva420p',size:'7x9',rate:'7/3',chains:['negate','negate=negate_alpha=1','negate=components=y+u,vflip,negate=components=a+v','hflip,negate=components=y,vflip','negate,scale=10:12','crop=6:6:1:1,negate=components=v+u']}] as const;
const times=[[[],[]],[['-ss','0.2'],[]],[[],['-t','0.6','-fps_mode','cfr']]] as const;
const backends=['activation','producer','queued','pull'] as const;
const rows:{id:string;source:typeof sources[number];args:string[];backend:typeof backends[number]}[]=[];
for(const source of sources)for(const chain of source.chains)for(const [before,after]of times){const index=rows.length%2;rows.push({id:`${source.name}/${chain}/${[...before,'|',...after].join(' ')}`,source,backend:backends[rows.length%backends.length]!,
 args:['-y','-cpuflags','0','-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate,...before,'-i','/in',...(index?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),...after,'-bitexact','-c:v','rawvideo','-f',index?'rawvideo':'framecrc','/out']});}
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;const inputs=new Map<string,Buffer>(),expected=new Map<string,Buffer>();
const nativeRun=(args:readonly string[],name:string)=>spawnSync(native,['-v','error',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?join(root,'out'):arg)],{encoding:'utf8',timeout:10000});
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;root=mkdtempSync(join(tmpdir(),'edge-negate-r2-'));
 for(const source of sources){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pixelLayout(source.format,width,height).bytes,data=Buffer.alloc(bytes*12);for(let i=0;i<data.length;i++)data[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;writeFileSync(join(root,source.name),data);inputs.set(source.name,data);}
 for(const row of rows){rmSync(join(root,'out'),{force:true});const run=nativeRun(row.args,row.source.name);expect(run.status,`${row.id}: ${run.stderr}`).toBe(0);expected.set(row.id,readFileSync(join(root,'out')));}
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/negate-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile!.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/negate-r2-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(hash(readFileSync(native))).toBe(identity);});
const profile=process.arch==='arm64'?'darwin-arm64':'linux-x64';
type Result={exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];sha256:string|null;opens:number;faults:number;temporary:number};
async function exec(args:readonly string[],backend:string,fault='none'){
 const response=await mf.dispatchFetch(`https://negate.test/?backend=${backend}&profile=${profile}&fault=${fault}&args=`+encodeURIComponent(JSON.stringify(args.map(arg=>arg==='/in'?'/input/input.raw':arg==='/out'?'/output/result.raw':arg))));
 expect(response.status).toBe(200);return await response.json() as Result;
}
it('publishes Native negate output on workerd with R2 input, spool stores and output',async()=>{
 for(const row of rows){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.delete('output/result.raw');
  expect(await exec(row.args,row.backend),`${row.backend} ${row.id}`).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,faults:0,temporary:0});
 }
 expect(rows.length).toBe(54);
},600000);
it('rolls back a failed R2 publication and keeps the previously published object',async()=>{
 const row=rows[1]!,sentinel=Buffer.from('previous negate output');
 for(const backend of ['activation','pull'] as const){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.put('output/result.raw',sentinel);
  const result=await exec(row.args,backend,'publication');
  expect(result.exitCode,`${backend} ${JSON.stringify(result.diagnostics)}`).not.toBe(0);
  expect(result).toMatchObject({outputs:[],sha256:hash(sentinel),opens:1,temporary:0});expect(result.faults,backend).toBeGreaterThan(0);
  expect(await exec(row.args,backend)).toMatchObject({exitCode:0,outputs:['/output/result.raw'],sha256:hash(expected.get(row.id)!),temporary:0});
 }
},120000);
it('refuses unavailable negate components and unknown options without touching the published R2 object',async()=>{
 const sentinel=Buffer.from('published before the refusal');
 const declared=(index:number)=>{const source=sources[index]!;return ['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];};
 const rows:[number,string,readonly string[],string][]=[
  [0,'producer',['-vf','negate=components=r'],'Requested components not available'],
  [0,'activation',['-vf','negate=foo=1'],'Unsupported negate option'],
  [2,'pull',['-vf','negate=components=r'],'Requested components not available']
 ];
 for(const [index,backend,options,message]of rows){
  const source=sources[index]!,args=['-y','-cpuflags','0',...declared(index),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'];
  // Native fails the same rows before opening the output.
  const run=nativeRun(args,source.name);expect(run.status,`${backend} ${options.join(' ')}: ${run.stderr}`).not.toBe(0);
  await bucket.put('source/input.raw',inputs.get(source.name)!);await bucket.delete('output/result.raw');
  const fresh=await exec(args,backend);
  expect(fresh.exitCode,`${backend} ${options.join(' ')} ${JSON.stringify(fresh.diagnostics)}`).not.toBe(0);
  expect(fresh).toMatchObject({outputs:[],sha256:null,opens:0,temporary:0});expect(JSON.stringify(fresh.diagnostics),backend).toContain(message);
  expect(await bucket.get('output/result.raw')).toBeNull();
  // A refusal leaves an earlier published object as it was.
  await bucket.put('output/result.raw',sentinel);
  expect(await exec(args,backend)).toMatchObject({exitCode:fresh.exitCode,outputs:[],sha256:hash(sentinel),opens:0,temporary:0});
 }
},120000);
