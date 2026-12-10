import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
import {pixelLayout} from '@edge-ffmpeg/avutil';
const native=resolve('.build/reference/ffmpeg'),hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
const sources=[{name:'yuv420p-25',format:'yuv420p',size:'7x5',rate:'25'},{name:'rgb24-ntsc',format:'rgb24',size:'8x6',rate:'30000/1001'},{name:'gray-7_3',format:'gray',size:'8x6',rate:'7/3'}] as const;
/** Add and clone at both ends, durations, an explicit colour, an endless stop under -frames:v, and tpad beside fps, trim,
 * setpts, select, fade and format, through R2 on workerd. */
const chains=['tpad=start=2:stop=3','tpad=start=2:start_mode=clone:stop=2:stop_mode=clone','tpad=start_duration=0.5:stop_duration=1.04:color=0x4080c0','fps=10,tpad=stop=3','tpad=start=3,fps=12',
 'trim=start_frame=2,tpad=start=1:stop=1:stop_mode=clone,setpts=2*PTS','select=not(mod(n\\,3)),tpad=stop_duration=0.3,fade=in:0:4','tpad=stop=-1:stop_mode=clone,format=rgb24'] as const;
const times=[[[],[]],[['-ss','0.2'],[]],[[],['-t','0.6','-fps_mode','cfr']]] as const;
const backends=['activation','producer','queued','pull'] as const;
const rows:{id:string;source:typeof sources[number];args:string[];backend:typeof backends[number]}[]=[];
for(const source of sources)for(const chain of chains)for(const [before,after]of times){const index=rows.length%2;rows.push({id:`${source.name}/${chain}/${[...before,'|',...after].join(' ')}`,source,backend:backends[rows.length%backends.length]!,
 args:['-y','-cpuflags','0','-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate,...before,'-i','/in',...(index?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),...after,...(chain.includes('stop=-1')?['-frames:v','20']:[]),'-bitexact','-c:v','rawvideo','-f',index?'rawvideo':'framecrc','/out']});}
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;const inputs=new Map<string,Buffer>(),expected=new Map<string,Buffer>();
const nativeRun=(args:readonly string[],name:string)=>spawnSync(native,['-v','error',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?join(root,'out'):arg)],{encoding:'utf8',timeout:10000});
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;root=mkdtempSync(join(tmpdir(),'edge-tpad-r2-'));
 for(const source of sources){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pixelLayout(source.format,width,height).bytes,data=Buffer.alloc(bytes*24);for(let i=0;i<data.length;i++)data[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;writeFileSync(join(root,source.name),data);inputs.set(source.name,data);}
 for(const row of rows){rmSync(join(root,'out'),{force:true});const run=nativeRun(row.args,row.source.name);expect(run.status,`${row.id}: ${run.stderr}`).toBe(0);expected.set(row.id,readFileSync(join(root,'out')));}
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/tpad-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile!.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/tpad-r2-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(hash(readFileSync(native))).toBe(identity);});
const profile=process.arch==='arm64'?'darwin-arm64':'linux-x64';
type Result={exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];sha256:string|null;opens:number;faults:number;temporary:number};
async function exec(args:readonly string[],backend:string,fault='none'){
 const response=await mf.dispatchFetch(`https://tpad.test/?backend=${backend}&profile=${profile}&fault=${fault}&args=`+encodeURIComponent(JSON.stringify(args.map(arg=>arg==='/in'?'/input/input.raw':arg==='/out'?'/output/result.raw':arg))));
 expect(response.status).toBe(200);return await response.json() as Result;
}
it('publishes Native tpad output on workerd with R2 input, spool stores and output',async()=>{
 for(const row of rows){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.delete('output/result.raw');
  expect(await exec(row.args,row.backend),`${row.backend} ${row.id}`).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,faults:0,temporary:0});
 }
 expect(rows.length).toBe(72);
},600000);
it('rolls back a failed R2 publication and keeps the previously published object',async()=>{
 const row=rows[1]!,sentinel=Buffer.from('previous tpad output');
 for(const backend of ['activation','pull'] as const){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.put('output/result.raw',sentinel);
  const result=await exec(row.args,backend,'publication');
  expect(result.exitCode,`${backend} ${JSON.stringify(result.diagnostics)}`).not.toBe(0);
  expect(result).toMatchObject({outputs:[],sha256:hash(sentinel),opens:1,temporary:0});expect(result.faults,backend).toBeGreaterThan(0);
  expect(await exec(row.args,backend)).toMatchObject({exitCode:0,outputs:['/output/result.raw'],sha256:hash(expected.get(row.id)!),temporary:0});
 }
},120000);
it('refuses unproven tpad combinations and Native option errors without touching the published R2 object',async()=>{
 const source=sources[0],declared=['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate],sentinel=Buffer.from('published before the refusal');
 await bucket.put('source/input.raw',inputs.get(source.name)!);
 const refusals:[string,readonly string[],number,string,string][]=[
  ['producer',['-vf','tpad=stop=1:color=red'],1,'unsupported-filter','Only black, 0xRRGGBB[AA] and #RRGGBB[AA] tpad colors with an optional @alpha are implemented'],
  ['activation',['-vf','setpts=PTS:strip_fps=1,tpad=start=1'],1,'unsupported-filter','tpad on a link with an unknown or invalid frame rate is not implemented'],
  ['pull',['-filter_complex','[0:v]tpad=stop=1[a];[0:v]null[b];[a][b]hstack=shortest=1[out]','-map','[out]'],1,'unsupported-filter','tpad in graphs with several inputs, outputs, split or join filters is not implemented'],
  ['media',['-vf','tpad=start=1'],1,'unsupported-filter','tpad is implemented only on the timed video backend with declared rawvideo input'],
  ['queued',['-vf','tpad=start=1:threads=2'],1,'unsupported-filter','tpad generic option threads is not implemented'],
  ['activation',['-vf','tpad=start_mode=2'],222,'invalid-arguments',"Error applying option 'start_mode' to filter 'tpad': Result too large"],
  ['pull',['-vf','tpad=stop_duration=abc'],234,'invalid-arguments',"Error applying option 'stop_duration' to filter 'tpad': Invalid argument"],
  ['producer',['-vf','tpad=start=1:enable=1'],176,'invalid-arguments',"Timeline ('enable' option) not supported with filter 'tpad'"],
  ['queued',['-vf','tpad=foo=1'],8,'invalid-arguments',"Error applying option 'foo' to filter 'tpad': Option not found"]
 ];
 // An endless stop without an output bound never finishes in Native, so it is not run there.
 const endless:[string,readonly string[],number,string,string]=['activation',['-vf','tpad=stop=-1'],1,'unsupported-filter','tpad without end (stop=-1) is implemented only with an output -frames:v, -t or -to bound'];

 for(const [backend,options,status,code,message]of [...refusals,endless]){
  const args=['-y','-cpuflags','0',...declared,'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'];
  if(options!==endless[1]){const run=nativeRun(args,source.name);expect(run.status,`${backend} ${options.join(' ')}: ${run.stderr}`).toBe(status===1?0:status);}
  await bucket.delete('output/result.raw');
  const fresh=await exec(args,backend);
  expect(fresh,backend).toMatchObject({exitCode:status,outputs:[],sha256:null,opens:0,temporary:0});expect(fresh.diagnostics.at(-1),backend).toEqual({code,message});
  expect(await bucket.get('output/result.raw')).toBeNull();
  // A refusal leaves an earlier published object as it was.
  await bucket.put('output/result.raw',sentinel);
  expect(await exec(args,backend)).toMatchObject({exitCode:status,outputs:[],sha256:hash(sentinel),opens:0,temporary:0});
 }
},120000);
