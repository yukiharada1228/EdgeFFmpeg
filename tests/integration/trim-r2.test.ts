import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
import {pixelLayout} from '@edge-ffmpeg/avutil';
const native=resolve('.build/reference/ffmpeg'),hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
const sources=[{name:'yuv420p-25',format:'yuv420p',size:'8x6',rate:'25'},{name:'rgb24-7',format:'rgb24',size:'6x4',rate:'7'}] as const;
const chains=['trim=start=0.12:end=0.4','trim=start_frame=3:end_frame=8','trim=duration=0.2','trim=start=0.1:end=0.3,setpts=PTS-STARTPTS','setpts=PTS-STARTPTS,trim=start=0.08:duration=0.12','trim=start_frame=2,trim=end_frame=3','scale=4:4,trim=start=0.08:end=0.28','trim=end_frame=0'];
const times=[[[],[]],[['-ss','0.08'],[]],[[],['-to','0.28']],[[],['-frames:v','3']],[[],['-r','50']]] as const;
const rows:{id:string;source:typeof sources[number];args:string[];backend:'pull'|'producer'}[]=[];
for(const source of sources)for(const chain of chains)for(const [before,after]of times)for(const [index,format]of ['framecrc','rawvideo'].entries())rows.push({id:`${source.name}/${chain}/${[...before,'|',...after].join(' ')}/${format}`,source,backend:(rows.length+index)%2?'pull':'producer',
 args:['-y','-cpuflags','0','-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate,...before,'-i','/in',...(index?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),...after,'-bitexact','-c:v','rawvideo','-f',format,'/out']});
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;const inputs=new Map<string,Buffer>(),expected=new Map<string,Buffer>();
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;root=mkdtempSync(join(tmpdir(),'edge-trim-r2-'));
 for(const source of sources){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pixelLayout(source.format,width,height).bytes,data=Buffer.alloc(bytes*12);for(let i=0;i<data.length;i++)data[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;writeFileSync(join(root,source.name),data);inputs.set(source.name,data);}
 for(const row of rows){const args=row.args.map(arg=>arg==='/in'?join(root,row.source.name):arg==='/out'?join(root,'out'):arg),run=spawnSync(native,['-v','error',...args],{encoding:'utf8',timeout:10000});expect(run.status,`${row.id}: ${run.stderr}`).toBe(0);expected.set(row.id,readFileSync(join(root,'out')));}
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/trim-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile!.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/trim-r2-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(hash(readFileSync(native))).toBe(identity);});
const profile=process.arch==='arm64'?'darwin-arm64':'linux-x64';
async function exec(args:readonly string[],backend:string){
 const response=await mf.dispatchFetch(`https://trim.test/?backend=${backend}&profile=${profile}&args=`+encodeURIComponent(JSON.stringify(args.map(arg=>arg==='/in'?'/input/input.raw':arg==='/out'?'/output/result.raw':arg))));
 expect(response.status).toBe(200);return await response.json() as {exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];sha256:string|null;opens:number;temporary:number};
}
it('matches Native trim CLI output on workerd with R2 input, spool stores and output',async()=>{
 for(const row of rows){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.delete('output/result.raw');
  expect(await exec(row.args,row.backend),`${row.backend} ${row.id}`).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,temporary:0});
 }
 expect(rows.length).toBe(160);
},600000);
it('refuses unproven trim combinations on workerd without creating an R2 output object',async()=>{
 const source=sources[0],declared=['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];
 await bucket.put('source/input.raw',inputs.get(source.name)!);
 const refusals:[string,readonly string[],string][]=[
  ['producer',['-filter_complex','[0:v]trim=end_frame=3[a];[0:v]null[b];[a][b]hstack[out]','-map','[out]'],'trim in graphs with several inputs, outputs, split or join filters is not implemented'],
  ['pull',['-vf','trim=start_pts=1.5'],'Only integer trim start_pts values are implemented'],
  ['media',['-vf','trim=end_frame=3'],'trim is implemented only on the timed video backend with declared rawvideo input']
 ];
 for(const [backend,options,message]of refusals){
  await bucket.delete('output/result.raw');
  const args=['-y','-cpuflags','0',...declared,'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'],nativeRun=spawnSync(native,['-v','error',...args.map(arg=>arg==='/in'?join(root,source.name):arg==='/out'?join(root,'out'):arg)],{encoding:'utf8',timeout:10000});
  expect(nativeRun.status,`${backend} ${options.join(' ')}: ${nativeRun.stderr}`).toBe(0);
  const result=await exec(args,backend);
  expect(result.exitCode,backend).not.toBe(0);expect(result).toMatchObject({outputs:[],sha256:null,opens:0,temporary:0});expect(result.diagnostics.at(-1),backend).toEqual({code:'unsupported-filter',message});
  expect(await bucket.get('output/result.raw')).toBeNull();
 }
},120000);
