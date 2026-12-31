import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
import {pixelLayout} from '@edge-ffmpeg/avutil';
const native=resolve('.build/reference/ffmpeg'),hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
const sources=[{name:'yuv420p-25',format:'yuv420p',size:'8x8',rate:'25'},{name:'rgb24-ntsc',format:'rgb24',size:'8x12',rate:'30000/1001'},{name:'yuva420p-7_3',format:'yuva420p',size:'7x9',rate:'7/3'}] as const;
/** negval, the gamma helpers, w-dependent and scaled tables on all three filters, beside hflip, pad, trim, setpts, fps and scale,
 * through R2 on workerd (lutyuv converts rgb24 to yuv444p and lutrgb converts yuv sources to rgb24 or argb as Native does). */
const chains=['lut=c0=negval:c1=gammaval(0.5)','lutyuv=y=gammaval709(0.45):u=negval','lutrgb=r=negval:g=val/2+w','hflip,lut=c0=clipval*2:c3=negval','pad=w=iw+2:h=ih+2:x=1:y=1,lut=c2=255-val:c3=val/3',
 'trim=start_frame=1,lutyuv=y=negval:v=gammaval(2.2),setpts=PTS-STARTPTS','lut=c1=negval:c2=val/2+h,fps=10','scale=10:12,lutrgb=g=gammaval(2.2)'] as const;
const times=[[[],[]],[['-ss','0.2'],[]],[[],['-t','0.6','-fps_mode','cfr']]] as const;
const backends=['activation','producer','queued','pull'] as const;
const rows:{id:string;source:typeof sources[number];args:string[];backend:typeof backends[number]}[]=[];
for(const source of sources)for(const chain of chains)for(const [before,after]of times){const index=rows.length%2;rows.push({id:`${source.name}/${chain}/${[...before,'|',...after].join(' ')}`,source,backend:backends[rows.length%backends.length]!,
 args:['-y','-cpuflags','0','-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate,...before,'-i','/in',...(index?['-filter_complex',`[0:v]${chain}[out]`,'-map','[out]']:['-vf',chain]),...after,'-bitexact','-c:v','rawvideo','-f',index?'rawvideo':'framecrc','/out']});}
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;const inputs=new Map<string,Buffer>(),expected=new Map<string,Buffer>();
const nativeRun=(args:readonly string[],name:string)=>spawnSync(native,['-v','error',...args.map(arg=>arg==='/in'?join(root,name):arg==='/out'?join(root,'out'):arg)],{encoding:'utf8',timeout:10000});
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;root=mkdtempSync(join(tmpdir(),'edge-lut-r2-'));
 for(const source of sources){const [width,height]=source.size.split('x').map(Number) as [number,number],bytes=pixelLayout(source.format,width,height).bytes,data=Buffer.alloc(bytes*12);for(let i=0;i<data.length;i++)data[i]=(i*37+Math.floor(i/bytes)*101+(i>>3)*13)&255;writeFileSync(join(root,source.name),data);inputs.set(source.name,data);}
 for(const row of rows){rmSync(join(root,'out'),{force:true});const run=nativeRun(row.args,row.source.name);expect(run.status,`${row.id}: ${run.stderr}`).toBe(0);expected.set(row.id,readFileSync(join(root,'out')));}
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/lut-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile!.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/lut-r2-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(hash(readFileSync(native))).toBe(identity);});
const profile=process.arch==='arm64'?'darwin-arm64':'linux-x64';
type Result={exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];sha256:string|null;opens:number;faults:number;temporary:number};
async function exec(args:readonly string[],backend:string,fault='none'){
 const response=await mf.dispatchFetch(`https://lut.test/?backend=${backend}&profile=${profile}&fault=${fault}&args=`+encodeURIComponent(JSON.stringify(args.map(arg=>arg==='/in'?'/input/input.raw':arg==='/out'?'/output/result.raw':arg))));
 expect(response.status).toBe(200);return await response.json() as Result;
}
it('publishes Native lut, lutyuv and lutrgb output on workerd with R2 input, spool stores and output',async()=>{
 for(const row of rows){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.delete('output/result.raw');
  expect(await exec(row.args,row.backend),`${row.backend} ${row.id}`).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,faults:0,temporary:0});
 }
 expect(rows.length).toBe(72);
},600000);
it('rolls back a failed R2 publication and keeps the previously published object',async()=>{
 const row=rows[1]!,sentinel=Buffer.from('previous lut output');
 for(const backend of ['activation','pull'] as const){
  await bucket.put('source/input.raw',inputs.get(row.source.name)!);await bucket.put('output/result.raw',sentinel);
  const result=await exec(row.args,backend,'publication');
  expect(result.exitCode,`${backend} ${JSON.stringify(result.diagnostics)}`).not.toBe(0);
  expect(result).toMatchObject({outputs:[],sha256:hash(sentinel),opens:1,temporary:0});expect(result.faults,backend).toBeGreaterThan(0);
  expect(await exec(row.args,backend)).toMatchObject({exitCode:0,outputs:['/output/result.raw'],sha256:hash(expected.get(row.id)!),temporary:0});
 }
},120000);
it('refuses unproven lut combinations and Native expression and option errors without touching the published R2 object',async()=>{
 const sentinel=Buffer.from('published before the refusal');
 const declared=(index:number)=>{const source=sources[index]!;return ['-f','rawvideo','-pixel_format',source.format,'-video_size',source.size,'-framerate',source.rate];};
 const rows:[number,string,readonly string[],number,string,string][]=[
  [0,'activation',['-vf','lut=c0=negval:enable=1'],1,'unsupported-filter','lut timeline (enable) is not implemented'],
  [0,'pull',['-vf','lutyuv=threads=2'],1,'unsupported-filter','lutyuv generic option threads is not implemented'],
  [0,'queued',['-vf',"lutrgb=r=\\'val\\'"],1,'unsupported-filter','Quoted or escaped lutrgb options are not implemented'],
  [1,'producer',['-vf','lutrgb=g=1/0'],1,'unsupported-filter','lutrgb expression "1/0" gives Infinity for the value 0, whose int conversion is platform dependent'],
  [0,'activation',['-vf','lut=c0=foo'],234,'invalid-arguments',"Error when parsing the expression 'foo' for the component 0 and color 0."],
  [1,'pull',['-vf','lutrgb=b=foo'],234,'invalid-arguments',"Error when parsing the expression 'foo' for the component 2 and color 2."],
  [2,'producer',['-vf','lutyuv=a=sqrt(255-val)'],234,'invalid-arguments',"Error when evaluating the expression 'sqrt(255-val)' for the value 256 for the component 3."],
  [0,'queued',['-vf','lut=foo=1'],8,'invalid-arguments',"Error applying option 'foo' to filter 'lut': Option not found"]
 ];
 for(const [index,backend,options,status,code,message]of rows){
  const source=sources[index]!,args=['-y','-cpuflags','0',...declared(index),'-i','/in',...options,'-c:v','rawvideo','-f','rawvideo','/out'];
  const run=nativeRun(args,source.name);expect(run.status,`${backend} ${options.join(' ')}: ${run.stderr}`).toBe(status===1?0:status);
  await bucket.put('source/input.raw',inputs.get(source.name)!);await bucket.delete('output/result.raw');
  const fresh=await exec(args,backend);
  expect(fresh,`${backend} ${options.join(' ')}`).toMatchObject({exitCode:status,outputs:[],sha256:null,opens:0,temporary:0});expect(fresh.diagnostics.at(-1),backend).toEqual({code,message});
  expect(await bucket.get('output/result.raw')).toBeNull();
  // A refusal leaves an earlier published object as it was.
  await bucket.put('output/result.raw',sentinel);
  expect(await exec(args,backend)).toMatchObject({exitCode:status,outputs:[],sha256:hash(sentinel),opens:0,temporary:0});
 }
},120000);
