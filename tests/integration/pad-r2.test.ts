import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
import {pixelLayout} from '@edge-ffmpeg/avutil';
const native=resolve('.build/reference/ffmpeg'),hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
/** The letterbox command of the pad documentation and three more certified layouts, through R2 on workerd. */
const rows=[
 {format:'rgb24',size:'8x6',chain:'scale=6:4,pad=8:6:(ow-iw)/2:(oh-ih)/2',backend:'producer'},
 {format:'yuv420p',size:'7x5',chain:'pad=iw+5:ih+3:(ow-iw)/2:(oh-ih)/2:0x3060a0',backend:'activation'},
 {format:'nv12',size:'8x6',chain:'pad=12:10:-1:-1:#ff8000',backend:'queued'},
 {format:'gray',size:'7x5',chain:'pad=iw+2:ih+2:1:1:0xffffff@0.5',backend:'pull'}
] as const;
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;
const args=(row:typeof rows[number],format:string)=>['-y','-cpuflags','0','-f','rawvideo','-pixel_format',row.format,'-video_size',row.size,'-framerate','25','-i','/in','-vf',row.chain,'-bitexact','-c:v','rawvideo','-f',format,'/out'];
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;root=mkdtempSync(join(tmpdir(),'edge-pad-integration-'));
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/pad-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'});
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/pad-r2-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(hash(readFileSync(native))).toBe(identity);});
async function exec(command:readonly string[],backend:string){
 const response=await mf.dispatchFetch(`https://pad.test/?backend=${backend}&profile=${process.arch==='arm64'?'darwin-arm64':'linux-x64'}&args=`+encodeURIComponent(JSON.stringify(command.map(arg=>arg==='/in'?'/input/input.raw':arg==='/out'?'/output/result.raw':arg))));
 expect(response.status).toBe(200);return await response.json() as {exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];sha256:string|null;opens:number;temporary:number};
}
it('pads R2 rawvideo to the Native bytes and refuses the media backend without an output object',async()=>{
 for(const row of rows){
  const [width,height]=row.size.split('x').map(Number) as [number,number],bytes=pixelLayout(row.format,width,height).bytes,data=Buffer.alloc(bytes*6);for(let i=0;i<data.length;i++)data[i]=(i*29+Math.floor(i/bytes)*53)&255;writeFileSync(join(root,'in'),data);
  await bucket.put('source/input.raw',data);
  for(const format of ['framecrc','rawvideo']){
   const command=args(row,format),run=spawnSync(native,['-v','error',...command.map(arg=>arg==='/in'?join(root,'in'):arg==='/out'?join(root,'out'):arg)],{encoding:'utf8',timeout:10000});
   expect(run.status,`${row.chain}: ${run.stderr}`).toBe(0);await bucket.delete('output/result.raw');
   expect(await exec(command,row.backend),`${row.backend} ${row.chain} ${format}`).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(readFileSync(join(root,'out'))),opens:1,temporary:0});
  }
  await bucket.delete('output/result.raw');
  expect(await exec(args(row,'rawvideo'),'media')).toMatchObject({exitCode:1,outputs:[],sha256:null,opens:0,temporary:0,diagnostics:[{code:'unsupported-filter',message:'pad is implemented only on the timed video backend with declared rawvideo input'}]});
 }
},300000);
