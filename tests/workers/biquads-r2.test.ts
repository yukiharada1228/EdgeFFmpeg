import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
const native=resolve('.build/reference/ffmpeg'),hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
/** The arithmetic models the pinned darwin-arm64 reference; elsewhere only the refusal runs. */
const darwin=process.platform==='darwin'&&process.arch==='arm64';
const sources=[{name:'s16-stereo',raw:'s16le',codec:'pcm_s16le',width:2,channels:2,rate:44100},{name:'f32-6ch',raw:'f32le',codec:'pcm_f32le',width:4,channels:6,rate:48000},{name:'s16-mono',raw:'s16le',codec:'pcm_s16le',width:2,channels:1,rate:8000}] as const;
const chains=['highpass=f=200','lowpass=f=1500:p=1','equalizer=f=1000:t=o:w=1.5:g=6','bass=g=6,treble=g=-4','allpass=f=900:o=1:c=FL','tiltshelf=g=3,volume=0.5','biquad=b0=0.2:b1=0.3:b2=0.2:a1=-0.5:a2=0.2'];
const rows:{id:string;source:typeof sources[number];args:string[]}[]=[];
for(const source of sources)for(const chain of chains)for(const format of ['framecrc','wav'])rows.push({id:`${source.name}/${chain}/${format}`,source,
 args:['-y','-cpuflags','0','-f',source.raw,'-ar',String(source.rate),'-ac',String(source.channels),'-i','/in','-af',chain,'-c:a',source.codec,'-bitexact','-f',format,'/out']});
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;const inputs=new Map<string,Buffer>(),expected=new Map<string,Buffer>();
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;root=mkdtempSync(join(tmpdir(),'edge-biquads-r2-'));
 for(const source of sources){
  const count=6000*source.channels,data=Buffer.alloc(count*source.width);
  for(let i=0;i<count;i++){const v=Math.sin(i*0.37)*0.45+Math.sin(i*2.1)*0.3;if(source.width===2)data.writeInt16LE(Math.round(v*32000),i*2);else data.writeFloatLE(v,i*4);}
  writeFileSync(join(root,source.name),data);inputs.set(source.name,data);
 }
 if(darwin)for(const row of rows){const run=spawnSync(native,['-v','error',...row.args.map(arg=>arg==='/in'?join(root,row.source.name):arg==='/out'?join(root,'out'):arg)],{encoding:'utf8',timeout:10000});expect(run.status,`${row.id}: ${run.stderr}`).toBe(0);expected.set(row.id,readFileSync(join(root,'out')));}
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/biquads-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile!.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/biquads-r2-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(hash(readFileSync(native))).toBe(identity);});
type Result={exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];sha256:string|null;opens:number;temporary:number};
async function exec(args:readonly string[]){
 const response=await mf.dispatchFetch('https://biquads.test/?args='+encodeURIComponent(JSON.stringify(args.map(arg=>arg==='/in'?'/input/input.raw':arg==='/out'?'/output/result.raw':arg))));
 expect(response.status).toBe(200);return await response.json() as Result;
}
it.runIf(darwin)('matches Native biquad filter output on workerd with R2 input and output',async()=>{
 for(const row of rows){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.delete('output/result.raw');
  expect(await exec(row.args),row.id).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,temporary:0});
 }
 expect(rows.length).toBe(42);
},600000);
it('refuses libm-dependent binary64 coefficients and unimplemented options on workerd before opening R2 output',async()=>{
 await bucket.put('source/input.raw',Buffer.alloc(4096));
 for(const [raw,chain] of [['s32le','highpass'],['s16le','highpass=a=zdf'],['s16le','equalizer=f=1000:r=f32']] as const){
  await bucket.delete('output/result.raw');
  const result=await exec(['-y','-f',raw,'-ar','44100','-ac','2','-i','/in','-af',chain,'-f','framecrc','/out']);
  expect(result,chain).toMatchObject({sha256:null,opens:0,temporary:0});expect(result.exitCode,chain).not.toBe(0);expect(result.diagnostics.at(-1)?.message,chain).toMatch(/highpass|equalizer/);
 }
},120000);
