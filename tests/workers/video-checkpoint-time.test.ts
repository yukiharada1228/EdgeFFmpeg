import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {expect,it} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import type {MediaCheckpointStatus,MediaCheckpointWorkflowManifest,MediaCheckpointWorkflowSpec} from '@edge-ffmpeg/runtime-cloudflare/checkpoints';
import {videoCheckpointTimeCases} from '../helpers/video-checkpoint-time-cases.js';
import type {VideoCheckpointCliCase} from '../helpers/video-checkpoint-command-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
type Instance={status:string;output?:MediaCheckpointWorkflowManifest;error?:{message:string}};
type Spec={spec:MediaCheckpointWorkflowSpec;plan:{units:number;outputBytes:string;error?:string}};
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
it('preserves time selection and discarded filter preroll across actual Workflow restart including empty outputs and source replacement',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-video-time-')),root=resolve('tests/workers'),binary=resolve('.build/reference/ffmpeg');expect(sha(readFileSync(binary))).toBe(pinnedReference().ffmpeg);
 const bundle=await build({entryPoints:[root+'/video-checkpoint-pipeline-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:workers'],metafile:true});for(const path of Object.keys(bundle.metafile!.inputs))expect(path.startsWith('node:')).toBe(false);
 const start=()=>new Miniflare(convertV4MiniflareOptions({name:'video-checkpoint-time-test',modules:[{type:'ESModule',path:root+'/video-checkpoint-pipeline-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',compatibilityFlags:[],resourcePersistencePath:join(directory,'persist'),durableObjects:{CHECKPOINTS:{className:'PipelineCheckpointCoordinator',useSQLite:true}},r2Buckets:['MEDIA_BUCKET'],workflows:{CHECKPOINT_WORKFLOW:{name:'video-checkpoint-time-local',className:'VideoPipelineCheckpointWorkflow'}}}));let mf=start();await mf.ready;let bucket=await mf.getR2Bucket('MEDIA_BUCKET');
 const call=async<T>(path:string,body?:unknown,status=200):Promise<T>=>{const response=await mf.dispatchFetch('https://pipeline.test'+path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}),value=await response.json() as T;expect(response.status,JSON.stringify(value)).toBe(status);return value;};
 const journal=(spec:MediaCheckpointWorkflowSpec)=>call<MediaCheckpointStatus>('/journal',{spec});
 const wait=async(id:string,phase:string)=>{for(const end=Date.now()+90000;;){const value=await call<Instance>('/status?id='+id);if(value.status===phase)return value;if(['complete','errored','terminated'].includes(value.status)||Date.now()>end)throw Error('Unexpected workflow '+JSON.stringify(value));await new Promise(resolve=>setTimeout(resolve,25));}};
 const until=async(spec:MediaCheckpointWorkflowSpec,revision:number)=>{for(const end=Date.now()+60000;(await journal(spec)).revision<revision;){if(Date.now()>end)throw Error('No committed progress');await new Promise(resolve=>setTimeout(resolve,20));}};
 const bytes=async(key:string)=>Buffer.from(await(await bucket.get(key))!.arrayBuffer()),keys=async(prefix:string)=>(await bucket.list({prefix})).objects.map(o=>o.key).sort();
 const native=(row:VideoCheckpointCliCase)=>{const argv=row.argv.map(arg=>arg==='/input/media'?'pipe:0':arg==='/output/media'?'pipe:1':arg),result=spawnSync(binary,['-v','error',...argv],{input:row.bytes,timeout:5000,maxBuffer:2097152});expect(result.status,String(result.stderr)).toBe(0);return result.stdout;};
 const request=(row:VideoCheckpointCliCase,id:string,unitFrames:number,delayMs=0)=>({id,jobId:id,input:id,path:'/output/'+id,argv:row.argv.map(arg=>arg==='/input/media'?'/input/'+id:arg==='/output/media'?'/output/'+id:arg),arithmetic:row.options.arithmetic,unitsPerInvocation:1,leaseMs:2000,delayMs,pipeline:{unitFrames,limits:row.options.limits}});
 try{
  const base=videoCheckpointTimeCases('gray')[6]!,main=base,expected=native(main),id='time-restart';await bucket.put(id,main.bytes);
  const {spec,plan}=await call<Spec>('/spec',request(main,id,1,300));expect(plan).toMatchObject({units:24,outputBytes:String(expected.length)});await call('/start',{spec});await until(spec,1);const prefix=await journal(spec);expect(prefix.outputPosition).toBe('0');
  await mf.dispose();mf=start();await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');const interrupted=await journal(spec);expect(interrupted.revision).toBeGreaterThanOrEqual(prefix.revision);expect(interrupted.revision).toBeLessThan(24);await call('/pause?id='+id);await wait(id,'paused');await call('/resume?id='+id);const done=await wait(id,'complete'),finished=await journal(spec);
  expect(finished.commits.slice(0,interrupted.revision)).toEqual(interrupted.commits);expect(finished).toMatchObject({phase:'finished',revision:24,inputPosition:'24',outputPosition:String(expected.length)});expect(await bytes('final/'+id)).toEqual(expected);expect(done.output).toMatchObject({bytes:String(expected.length),outputSha256:sha(expected)});
  const rows=[...([0,37,60,61,73,103,115,120,127,145].map(index=>videoCheckpointTimeCases('rgb24')[index]!)),videoCheckpointTimeCases('gray',true)[1]!,videoCheckpointTimeCases('rgb24',true)[7]!,videoCheckpointTimeCases('monow',true)[67]!];
  for(const [index,row]of rows.entries()){const job='time-profile-'+index,expected=native(row);await bucket.put(job,row.bytes);const other=await call<Spec>('/spec',request(row,job,index%3+1));await call('/start',{spec:other.spec});const result=await wait(job,'complete');expect(await bytes('final/'+job),row.name).toEqual(expected);expect(result.output).toMatchObject({bytes:String(expected.length),outputSha256:sha(expected)});expect((await journal(other.spec)).revision).toBe(other.plan.units);const version=(await bucket.head('final/'+job))!.version;await bucket.delete(job);expect(await call('/publish',{spec:other.spec})).toEqual(result.output);expect((await bucket.head('final/'+job))!.version).toBe(version);}
  const job='time-replaced';await bucket.put(job,base.bytes);const fault=await call<Spec>('/spec',request(base,job,1,300));await call('/start',{spec:fault.spec});await until(fault.spec,1);const before=await journal(fault.spec);expect(before.outputPosition).toBe('0');await bucket.put(job,new Uint8Array(base.bytes.length));expect((await wait(job,'errored')).error?.message).toMatch(/Pinned input object changed|Pinned input generation changed/);expect((await journal(fault.spec)).commits).toEqual(before.commits);expect(await bucket.head('final/'+job)).toBeNull();expect(await keys('final-stage/')).toEqual([]);
 }finally{await mf.dispose();rmSync(directory,{recursive:true,force:true});}
},180000);
