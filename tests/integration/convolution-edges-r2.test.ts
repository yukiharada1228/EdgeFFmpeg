import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {pixelLayout} from '@edge-ffmpeg/avutil';
const native=resolve('.build/reference/ffmpeg'),hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
const sources=[{name:'yuv420p-25',format:'yuv420p',size:'8x8',rate:'25'},{name:'rgb24-ntsc',format:'rgb24',size:'17x9',rate:'30000/1001'},{name:'gray-7_3',format:'gray',size:'5x3',rate:'7/3'}] as const;
/** The five operators at defaults, planes masks and scale/delta settings where contraction changes bytes, beside hflip, trim,
 * setpts and scale, through R2 on workerd (rgb24 negotiates gbrp as Native does). */
const chains=['sobel','prewitt=planes=5:scale=0.7:delta=0.3','roberts=15:3.3:-7.1','scharr=scale=2.67712:delta=0.5','kirsch=scale=0.06:delta=-29.6',
 'hflip,sobel=planes=1:scale=2','trim=start_frame=1,kirsch=planes=3,setpts=PTS-STARTPTS','scale=10:12,scharr=delta=-3'] as const;
const backends=['activation','producer','queued','pull','media'] as const;
const rows:{id:string;source:typeof sources[number];args:string[];backend:typeof backends[number]}[]=[];
for(const source of sources)for(const chain of chains)for(const muxer of ['rawvideo','framecrc'] as const){
 // trim is a timed-backend operator; every other row rotates over the four timed schedulers and the media backend.
 const backend=chain.startsWith('trim')?backends[rows.length%4]!:backends[rows.length%backends.length]!,graph=rows.length%3===1;
 rows.push({id:`${source.name}/${chain}/${muxer}`,source,backend,
  args:['-y','-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate,'-i','/in',...(graph?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),...(backend==='media'?[]:['-fps_mode','passthrough','-enc_time_base','filter']),'-bitexact','-c:v','rawvideo','-f',muxer,'/out']});
}
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;const inputs=new Map<string,Buffer>(),expected=new Map<string,Buffer>();
const nativeRun=(args:readonly string[],name:string)=>spawnSync(native,['-v','error',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?join(root,'out'):arg)],{encoding:'utf8',timeout:10000});
const profile=referencePixelArithmetic()==='x86_64'?'linux-x64':'darwin-arm64';
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;root=mkdtempSync(join(tmpdir(),'edge-convolution-edges-r2-'));
 for(const source of sources){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pixelLayout(source.format,width,height).bytes,data=Buffer.alloc(bytes*6);let seed=bytes;for(let i=0;i<data.length;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;data[i]=i%9<2?0:i%9<4?255:seed>>>24;}writeFileSync(join(root,source.name),data);inputs.set(source.name,data);}
 for(const row of rows){rmSync(join(root,'out'),{force:true});const run=nativeRun(row.args,row.source.name);expect(run.status,`${row.id}: ${run.stderr}`).toBe(0);expected.set(row.id,readFileSync(join(root,'out')));}
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/convolution-edges-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile!.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/convolution-edges-r2-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(hash(readFileSync(native))).toBe(identity);});
type Result={exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];sha256:string|null;opens:number;faults:number;temporary:number};
async function exec(args:readonly string[],backend:string,fault='none'){
 const response=await mf.dispatchFetch(`https://edges.test/?backend=${backend}&profile=${profile}&fault=${fault}&args=`+encodeURIComponent(JSON.stringify(args.map(arg=>arg==='/in'?'/input/input.raw':arg==='/out'?'/output/result.raw':arg))));
 expect(response.status).toBe(200);return await response.json() as Result;
}
it('publishes Native edge-detection output on workerd with R2 input, spool stores and output',async()=>{
 for(const row of rows){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.delete('output/result.raw');
  expect(await exec(row.args,row.backend),`${row.backend} ${row.id}`).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,faults:0,temporary:0});
 }
 expect(rows.length).toBe(48);
},600000);
it('rolls back a failed R2 publication and keeps the previously published object',async()=>{
 const row=rows.find(row=>row.backend!=='media')!,sentinel=Buffer.from('previous edge output');
 for(const backend of ['activation','pull'] as const){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.put('output/result.raw',sentinel);
  const args=row.args,result=await exec(args,backend,'publication');
  expect(result.exitCode,`${backend} ${JSON.stringify(result.diagnostics)}`).not.toBe(0);
  expect(result).toMatchObject({outputs:[],sha256:hash(sentinel),opens:1,temporary:0});expect(result.faults,backend).toBeGreaterThan(0);
  expect(await exec(args,backend)).toMatchObject({exitCode:0,outputs:['/output/result.raw'],sha256:hash(expected.get(row.id)!),temporary:0});
 }
},120000);
it('refuses option errors, the generic convolution filter and gbrap negotiation without touching the published R2 object',async()=>{
 const sentinel=Buffer.from('published before the refusal');
 const declared=(format:string)=>['-f','rawvideo','-pixel_format',format,'-video_size','5x3','-framerate','25'];
 const cases:[string,string,string,RegExp][]=[
  ['producer','sobel=planes=16','yuv420p',/sobel planes/],['activation','prewitt=scale=-1','yuv420p',/prewitt scale/],['pull','kirsch=enable=1','yuv420p',/timeline/],
  ['queued','convolution','yuv420p',/convolution|Unsupported/i],['media','scharr=foo=1','yuv420p',/Unsupported scharr option/],['media','roberts','rgba',/gbrap/],['pull','sobel','rgba',/gbrap/],
 ];
 for(const [backend,filter,format,message]of cases){
  const data=Buffer.alloc(pixelLayout(format,5,3).bytes*2,77),args=['-y',...declared(format),'-i','/in','-vf',filter,...(backend==='media'?[]:['-fps_mode','passthrough','-enc_time_base','filter']),'-c:v','rawvideo','-f','rawvideo','/out'];
  await bucket.put('source/input.raw',data);await bucket.delete('output/result.raw');
  const fresh=await exec(args,backend);
  expect(fresh,`${backend} ${filter}`).toMatchObject({outputs:[],sha256:null,opens:0,temporary:0});expect(fresh.exitCode,`${backend} ${filter}`).not.toBe(0);expect(JSON.stringify(fresh.diagnostics),`${backend} ${filter}`).toMatch(message);
  expect(await bucket.get('output/result.raw')).toBeNull();
  await bucket.put('output/result.raw',sentinel);
  expect(await exec(args,backend)).toMatchObject({outputs:[],sha256:hash(sentinel),opens:0,temporary:0});
 }
},120000);
