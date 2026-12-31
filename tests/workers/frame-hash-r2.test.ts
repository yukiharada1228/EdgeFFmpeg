import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterAll,beforeAll,expect,it} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
const native=resolve('.build/reference/ffmpeg');
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>;
type Result={exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];text:string|null;keys:string[];opens:number;checks:number};
const raw=(()=>{const bytes=new Uint8Array(4097*2*2),view=new DataView(bytes.buffer);for(let i=0;i<4097*2;i++)view.setInt16(i*2,(i*3137+11)%65536-32768,true);return bytes;})();
beforeAll(async()=>{
 const lock=JSON.parse(readFileSync('compat/upstream.lock.json','utf8')) as {commit:string},metadata=JSON.parse(readFileSync('.build/reference/build-metadata.json','utf8')) as {commit:string};expect(metadata.commit).toBe(lock.commit);
 root=mkdtempSync(join(tmpdir(),'edgeffmpeg-framehash-r2-'));writeFileSync(join(root,'in.raw'),raw);
 const bundle=await build({entryPoints:['tests/workers/frame-hash-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
 await bucket.put('source/in.raw',raw);
},120000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
async function exec(args:readonly string[]):Promise<Result>{
 const response=await mf.dispatchFetch('https://framehash.test/?args='+encodeURIComponent(JSON.stringify(args)));expect(response.status).toBe(200);return await response.json() as Result;
}
const input=['-f','s16le','-ar','44100','-ac','2','-i'];
it('publishes Native framemd5, framehash and -hash listings through R2 on workerd',async()=>{
 let compared=0;
 for(const [muxer,extra] of [['framemd5',[]],['framehash',[]],['framemd5',['-bitexact','-c:a','pcm_s24be']],['framehash',['-hash','crc32','-t','0.05']],['framehash',['-hash','SHA160','-frames:a','2','-c:a','pcm_mulaw']],['streamhash',['-hash','adler32']],['md5',['-hash','sha224']]] as const){
  const nativeRun=spawnSync(native,['-v','error','-y',...input,join(root,'in.raw'),...extra,'-f',muxer,join(root,'out.txt')],{encoding:'utf8',timeout:30000});expect(nativeRun.status,nativeRun.stderr).toBe(0);
  await bucket.delete('output/result.txt');
  const result=await exec(['-y',...input,'/input/in.raw',...extra,'-f',muxer,'/output/result.txt']);
  expect(result,`${muxer} ${extra.join(' ')}`).toMatchObject({exitCode:0,outputs:['/output/result.txt'],diagnostics:[],keys:['output/result.txt'],opens:1});
  expect(result.text,`${muxer} ${extra.join(' ')}`).toBe(readFileSync(join(root,'out.txt'),'utf8'));compared++;
 }
 expect(compared).toBe(7);
},120000);
it('leaves R2 untouched for the null muxer and refuses unsupported digests before staging',async()=>{
 await bucket.delete('output/result.txt');
 for(const target of ['-','/dev/null','/output/result.txt','/input/in.raw']){
  const result=await exec(['-n',...input,'/input/in.raw','-c:a','pcm_f32le','-f','null',target]);
  expect(result,target).toMatchObject({exitCode:0,outputs:[],diagnostics:[],text:null,keys:[],opens:0,checks:0});
 }
 for(const [value,exitCode,code] of [['murmur3',1,'invalid-arguments'],['sha512/256',1,'invalid-arguments'],['bogus',234,'invalid-arguments']] as const)for(const muxer of ['framemd5','framehash','md5']){
  const result=await exec(['-y',...input,'/input/in.raw','-hash',value,'-f',muxer,'/output/result.txt']);
  expect(result.exitCode,`${muxer}/${value}`).toBe(exitCode);expect(result.diagnostics.at(-1)?.code).toBe(code);expect(result).toMatchObject({outputs:[],keys:[],opens:0,text:null});
 }
},120000);
