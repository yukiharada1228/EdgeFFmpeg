import {checkpointThreadCases} from '../helpers/checkpoint-thread-cases.js';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {expect,it} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import type {MediaCheckpointStatus,MediaCheckpointWorkflowManifest,MediaCheckpointWorkflowSpec} from '@edge-ffmpeg/runtime-cloudflare/checkpoints';
import {videoCheckpointCliCases,videoCheckpointPbmCliCases} from '../helpers/video-checkpoint-command-cases.js';
import type {VideoCheckpointCliCase} from '../helpers/video-checkpoint-command-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
type Instance={status:string;output?:MediaCheckpointWorkflowManifest;error?:{message:string}};
type Spec={spec:MediaCheckpointWorkflowSpec;plan:{units:number;outputBytes:string;error?:string}};
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
it('plans video argv into actual resumable Workflows and preserves Native output after runtime replacement and overwrite publication',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-video-command-')),root=resolve('tests/workers'),binary=resolve('.build/reference/ffmpeg');expect(sha(readFileSync(binary))).toBe(pinnedReference().ffmpeg);
 const bundle=await build({entryPoints:[root+'/video-checkpoint-pipeline-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:workers'],metafile:true});for(const path of Object.keys(bundle.metafile!.inputs))expect(path.startsWith('node:')).toBe(false);
 const start=()=>new Miniflare(convertV4MiniflareOptions({name:'video-checkpoint-command-test',modules:[{type:'ESModule',path:root+'/video-checkpoint-pipeline-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',compatibilityFlags:[],resourcePersistencePath:join(directory,'persist'),durableObjects:{CHECKPOINTS:{className:'PipelineCheckpointCoordinator',useSQLite:true}},r2Buckets:['MEDIA_BUCKET'],workflows:{CHECKPOINT_WORKFLOW:{name:'video-checkpoint-command-local',className:'VideoPipelineCheckpointWorkflow'}}}));let mf=start();await mf.ready;let bucket=await mf.getR2Bucket('MEDIA_BUCKET');
 const call=async<T>(path:string,body?:unknown,status=200):Promise<T>=>{const response=await mf.dispatchFetch('https://pipeline.test'+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}),value=await response.json() as T;expect(response.status,JSON.stringify(value)).toBe(status);return value;};
 const journal=(spec:MediaCheckpointWorkflowSpec)=>call<MediaCheckpointStatus>('/journal',{spec});
 const wait=async(id:string,phase:string)=>{for(const end=Date.now()+90000;;){const value=await call<Instance>('/status?id='+id);if(value.status===phase)return value;if(['complete','errored','terminated'].includes(value.status)||Date.now()>end)throw Error('Unexpected workflow '+JSON.stringify(value));await new Promise(resolve=>setTimeout(resolve,25));}};
 const until=async(spec:MediaCheckpointWorkflowSpec,revision:number)=>{for(const end=Date.now()+60000;(await journal(spec)).revision<revision;){if(Date.now()>end)throw Error('No committed progress');await new Promise(resolve=>setTimeout(resolve,20));}};
 const bytes=async(key:string)=>Buffer.from(await(await bucket.get(key))!.arrayBuffer()),keys=async(prefix:string)=>(await bucket.list({prefix})).objects.map(o=>o.key).sort();
 const native=(row:VideoCheckpointCliCase)=>{const argv=row.argv.map(arg=>arg==='/input/media'?'pipe:0':arg==='/output/media'?'pipe:1':arg),result=spawnSync(binary,['-v','error',...argv],{input:row.bytes,timeout:5000,maxBuffer:2097152});expect(result.status,String(result.stderr)).toBe(0);return result.stdout;};
 const request=(row:VideoCheckpointCliCase,id:string,unitFrames:number,delayMs=0)=>({id,jobId:id,input:id,path:'/output/'+id,argv:row.argv.map(arg=>arg==='/input/media'?'/input/'+id:arg==='/output/media'?'/output/'+id:arg),arithmetic:row.options.arithmetic,unitsPerInvocation:1,leaseMs:2000,delayMs,pipeline:{unitFrames,limits:row.options.limits}});
 try{
  const base=videoCheckpointCliCases('gray')[56]!,main={...base,bytes:Buffer.concat([base.bytes,base.bytes,base.bytes])},expected=native(main),id='cli-restart';await bucket.put(id,main.bytes);
  const {spec,plan}=await call<Spec>('/spec',request(main,id,1,400));expect(plan).toMatchObject({units:15,outputBytes:String(expected.length)});await call('/start',{spec});await until(spec,3);const prefix=await journal(spec);
  await mf.dispose();mf=start();await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');const interrupted=await journal(spec);expect(interrupted.revision).toBeGreaterThanOrEqual(prefix.revision);expect(interrupted.revision).toBeLessThan(15);await call('/pause?id='+id);await wait(id,'paused');await call('/resume?id='+id);const done=await wait(id,'complete'),finished=await journal(spec);
  expect(finished.commits.slice(0,interrupted.revision)).toEqual(interrupted.commits);expect(finished).toMatchObject({phase:'finished',revision:15,inputPosition:'15',outputPosition:String(expected.length)});expect(await bytes('final/'+id)).toEqual(expected);expect(done.output).toMatchObject({bytes:String(expected.length),outputSha256:sha(expected)});
  const rows=[...checkpointThreadCases.filter(row=>row.name.startsWith('yuv420p/rgb444le/')&&[1,16].includes(row.threads)).map(row=>({...row,options:{unitFrames:1,limits:row.limits,arithmetic:process.arch==='arm64'?'aarch64' as const:'x86_64' as const},argv:row.argv.map(arg=>arg==='/input'?'/input/media':arg==='/output'?'/output/media':arg)})),videoCheckpointCliCases('rgb24')[46]!,videoCheckpointCliCases('monow')[49]!,videoCheckpointCliCases('yuv420p')[17]!,...['gray','rgb24','monow'].map((source,i)=>videoCheckpointPbmCliCases(source)[i*7]!)];
  for(const [index,original]of rows.entries()){const row=index===0?{...original,argv:['-y',...original.argv]}:original,job='cli-profile-'+index,expected=native(row);await bucket.put(job,row.bytes);if(index===0)await bucket.put('final/'+job,'old output');const other=await call<Spec>('/spec',request(row,job,index%3+1));await call('/start',{spec:other.spec});const result=await wait(job,'complete');expect(await bytes('final/'+job),row.name).toEqual(expected);expect(result.output).toMatchObject({bytes:String(expected.length),outputSha256:sha(expected)});expect((await journal(other.spec)).revision).toBe(other.plan.units);}
  const invalid=request(base,'cli-invalid',1);await bucket.put(invalid.input,base.bytes);await call('/spec',{...invalid,argv:[...invalid.argv.slice(0,-1),'-r','30','-fps_mode','vfr',invalid.path]},500);await call('/spec',{...invalid,path:'/output/mismatch'},500);expect(await bucket.head('final/cli-invalid')).toBeNull();expect(await keys('final-stage/')).toEqual([]);
 }finally{await mf.dispose();rmSync(directory,{recursive:true,force:true});}
},180000);
