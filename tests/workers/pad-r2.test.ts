import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
import {pixelLayout} from '@edge-ffmpeg/avutil';
const native=resolve('.build/reference/ffmpeg'),hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
/** An odd subsampled source and an even packed-alpha source, five chains, four time profiles and both outputs: 80 runs. */
const sources=[{name:'yuv420p-7x5',format:'yuv420p',size:'7x5',rate:'7'},{name:'rgba-8x6',format:'rgba',size:'8x6',rate:'25'}] as const;
const chains=['pad=12:10:(ow-iw)/2:(oh-ih)/2:0x4080c0','pad=iw+4:ih+2:-1:-1:#ff8000c0','scale=6:4,pad=10:8:(ow-iw)/2:(oh-ih)/2','pad=iw*2:ih*2:iw/2:ih/2:black@0.5,hflip','pad=width=iw+3:height=ih+3:x=1:y=2'];
const times=[[[],[]],[['-ss','0.08'],[]],[[],['-r','10']],[[],['-frames:v','3']]] as const;
const backends=['activation','producer','queued','pull'] as const;
const rows:{id:string;source:typeof sources[number];args:string[];backend:typeof backends[number]}[]=[];
for(const source of sources)for(const chain of chains)for(const [before,after]of times)for(const [index,format]of ['framecrc','rawvideo'].entries())rows.push({id:`${source.name}/${chain}/${[...before,'|',...after].join(' ')}/${format}`,source,backend:backends[rows.length%backends.length]!,
 args:['-y','-cpuflags','0','-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate,...before,'-i','/in',...(index?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),...after,'-bitexact','-c:v','rawvideo','-f',format,'/out']});
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;const inputs=new Map<string,Buffer>(),expected=new Map<string,Buffer>();
const nativeRun=(args:readonly string[],name:string)=>spawnSync(native,['-v','error',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?join(root,'out'):arg)],{encoding:'utf8',timeout:10000});
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;root=mkdtempSync(join(tmpdir(),'edge-pad-r2-'));
 for(const source of sources){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pixelLayout(source.format,width,height).bytes,data=Buffer.alloc(bytes*12);for(let i=0;i<data.length;i++)data[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;writeFileSync(join(root,source.name),data);inputs.set(source.name,data);}
 for(const row of rows){const run=nativeRun(row.args,row.source.name);expect(run.status,`${row.id}: ${run.stderr}`).toBe(0);expected.set(row.id,readFileSync(join(root,'out')));}
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/pad-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile!.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/pad-r2-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(hash(readFileSync(native))).toBe(identity);});
const profile=process.arch==='arm64'?'darwin-arm64':'linux-x64';
type Result={exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];sha256:string|null;opens:number;faults:number;temporary:number};
async function exec(args:readonly string[],backend:string,fault='none'){
 const response=await mf.dispatchFetch(`https://pad.test/?backend=${backend}&profile=${profile}&fault=${fault}&args=`+encodeURIComponent(JSON.stringify(args.map(arg=>arg==='/in'?'/input/input.raw':arg==='/out'?'/output/result.raw':arg))));
 expect(response.status).toBe(200);return await response.json() as Result;
}
it('matches Native pad CLI output on workerd with R2 input, spool stores and output',async()=>{
 for(const row of rows){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.delete('output/result.raw');
  expect(await exec(row.args,row.backend),`${row.backend} ${row.id}`).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,faults:0,temporary:0});
 }
 expect(rows.length).toBe(80);
},600000);
it('rolls back a failed R2 publication and keeps the previously published object',async()=>{
 const row=rows[0]!,sentinel=Buffer.from('previous pad output');
 for(const backend of ['activation','pull'] as const){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.put('output/result.raw',sentinel);
  const result=await exec(row.args,backend,'publication');
  expect(result.exitCode,`${backend} ${JSON.stringify(result.diagnostics)}`).not.toBe(0);
  expect(result).toMatchObject({outputs:[],sha256:hash(sentinel),opens:1,temporary:0});expect(result.faults,backend).toBeGreaterThan(0);
  // The control without the fault publishes Native's bytes over the same object.
  expect(await exec(row.args,backend)).toMatchObject({exitCode:0,outputs:['/output/result.raw'],sha256:hash(expected.get(row.id)!),temporary:0});
 }
},120000);
it('refuses unproven pad combinations on workerd without creating an R2 output object',async()=>{
 const source=sources[0],declared=['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];
 await bucket.put('source/input.raw',inputs.get(source.name)!);
 const refusals:[string,readonly string[],string][]=[
  ['producer',['-filter_complex','[0:v]pad=iw+1:ih+1[a];[0:v]scale=8:6[b];[a][b]vstack[out]','-map','[out]'],'pad in graphs with several inputs, outputs, split or join filters is not implemented'],
  ['activation',['-vf','pad=12:10:2:2:eval=frame'],'pad eval=frame is not implemented'],
  ['pull',['-vf','pad=12:10:2:2:red'],'Only black, 0xRRGGBB[AA] and #RRGGBB[AA] pad colors with an optional @alpha are implemented'],
  ['activation',['-vf','hflip,pad=12:10:2:2'],'pad of odd-height vertically subsampled frames from a filter is not implemented'],
  ['media',['-vf','pad=12:10:2:2'],'pad is implemented only on the timed video backend with declared rawvideo input']
 ];
 for(const [backend,options,message]of refusals){
  await bucket.delete('output/result.raw');
  const args=['-y','-cpuflags','0',...declared,'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],run=nativeRun(args,source.name);
  expect(run.status,`${backend} ${options.join(' ')}: ${run.stderr}`).toBe(0);
  const result=await exec(args,backend);
  expect(result.exitCode,backend).not.toBe(0);expect(result).toMatchObject({outputs:[],sha256:null,opens:0,temporary:0});expect(result.diagnostics.at(-1),backend).toEqual({code:'unsupported-filter',message});
  expect(await bucket.get('output/result.raw')).toBeNull();
 }
 // A Native configuration error keeps its status and message and creates no object either.
 await bucket.delete('output/result.raw');
 const args=['-y','-cpuflags','0',...declared,'-i','/in','-vf','pad=9:9:2:2','-c:v','rawvideo','-f','rawvideo','/out'],run=nativeRun(args,source.name),message='Input area 2:2:9:7 not within the padded area 0:0:8:8 or zero-sized';
 expect(run.status).toBe(234);expect(run.stderr).toContain(message);
 expect(await exec(args,'activation')).toMatchObject({exitCode:234,outputs:[],sha256:null,opens:0,temporary:0,diagnostics:[{code:'invalid-arguments',message}]});
},120000);
