import {copyFileSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterAll,beforeAll,expect,it} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
const native=resolve('.build/reference/ffmpeg');
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>;
type Result={exitCode:number;outputs:string[];diagnostics:{code:string;message:string}[];data:string|null;keys:string[]};
const names=['a.wav','b.wav','m.mp4','s44-joint-cbr128.mp3','pack.bin'];
function run(args:readonly string[]){const result=spawnSync(native,['-hide_banner','-v','error','-nostdin','-y',...args],{cwd:root,timeout:60000,maxBuffer:1<<26});expect(result.status,result.stderr?.toString()).toBe(0);return result;}
beforeAll(async()=>{
 pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-protocols-r2-'));
 run(['-f','lavfi','-i','sine=frequency=440:sample_rate=8000:duration=0.5','-c:a','pcm_s16le','a.wav']);
 run(['-f','lavfi','-i','sine=frequency=660:sample_rate=8000:duration=0.3','-c:a','pcm_s16le','b.wav']);
 run(['-f','lavfi','-i','sine=frequency=440:sample_rate=44100:duration=0.5','-c:a','aac','m.mp4']);
 copyFileSync('tests/fixtures/mp3/s44-joint-cbr128.mp3',join(root,'s44-joint-cbr128.mp3'));
 writeFileSync(join(root,'pack.bin'),Buffer.concat([Buffer.alloc(300,7),readFileSync(join(root,'s44-joint-cbr128.mp3')),readFileSync(join(root,'a.wav')),Buffer.alloc(50,9)]));
 const bundle=await build({entryPoints:['tests/workers/url-protocols-r2-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
 for(const name of names)await bucket.put(`source/${name}`,readFileSync(join(root,name)));
},120000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
async function exec(args:readonly string[],key:string):Promise<Result>{
 const response=await mf.dispatchFetch('https://protocols.test/',{method:'POST',body:JSON.stringify({args,key})});expect(response.status).toBe(200);return await response.json() as Result;
}
type Path=(name:string)=>string;
const mp3Span=[300,300+readFileSyncSize('tests/fixtures/mp3/s44-joint-cbr128.mp3')] as const;
function readFileSyncSize(path:string){return readFileSync(path).length;}
it('reads concat:, subfile and data: inputs from R2 and publishes Native bytes on workerd',async()=>{
 const cases:readonly (readonly [string,(p:Path)=>readonly string[],string])[]=[
  ['concat-wav',p=>['-i',`concat:${p('a.wav')}|${p('b.wav')}`,'-c','copy','-f','wav'],'wav'],
  ['concat-mp3-decode',p=>['-i',`concat:${p('s44-joint-cbr128.mp3')}|${p('s44-joint-cbr128.mp3')}`,'-f','s16le'],'raw'],
  ['subfile-mp3-copy',p=>['-i',`subfile,,start,${mp3Span[0]},end,${mp3Span[1]},,:${p('pack.bin')}`,'-c','copy','-f','mp3'],'mp3'],
  ['subfile-wav-dict',p=>['-start',String(mp3Span[1]),'-i',`subfile:${p('pack.bin')}`,'-f','framecrc'],'crc'],
  ['data-mp4',()=>['-i',`data:video/mp4;base64,${readFileSync(join(root,'m.mp4')).toString('base64')}`,'-f','s16le'],'raw'],
  ['concat-mp4-adts',p=>['-i',`concat:${p('m.mp4')}`,'-c','copy','-f','adts'],'aac'],
  ['md5-concat',p=>['-i',`concat:${p('a.wav')}|${p('b.wav')}`,'-f','framemd5','md5:OUT'],'txt']];
 for(const [name,args,extension] of cases){
  const nativeOut=`${name}.${extension}`,key=`output/${nativeOut}`;
  const nativeArgs=args(n=>n),edgeArgs=args(n=>`/input/${n}`);
  run(nativeArgs.at(-1)==='md5:OUT'?[...nativeArgs.slice(0,-1),`md5:${nativeOut}`]:[...nativeArgs,nativeOut]);
  await bucket.delete(key);
  const result=await exec(['-y',...(edgeArgs.at(-1)==='md5:OUT'?[...edgeArgs.slice(0,-1),`md5:/${key}`]:[...edgeArgs,`/${key}`])],key);
  expect(result,name).toMatchObject({exitCode:0,outputs:[`/${key}`],diagnostics:[],keys:expect.arrayContaining([key])});
  expect(result.keys.filter(entry=>entry.startsWith('command-staging/')),name).toEqual([]);
  expect(Buffer.from(result.data!,'base64').equals(readFileSync(join(root,nativeOut))),name).toBe(true);
 }
},180000);
it('reports md5: on standard output, Native open failures and refusals on workerd without staging output',async()=>{
 const stdout=spawnSync(native,['-v','error','-i','a.wav','-f','s16le','md5:'],{cwd:root}).stdout.toString().trimEnd();
 expect(await exec(['-i','/input/a.wav','-f','s16le','md5:'],'output/none')).toMatchObject({exitCode:0,outputs:[],diagnostics:[{code:'protocol-stdout',message:stdout}]});
 const missing=await exec(['-y','-i','concat:/input/a.wav|/input/missing.wav','-f','s16le','/output/x.raw'],'output/x.raw');
 expect(missing).toMatchObject({exitCode:254,outputs:[],data:null,diagnostics:[{code:'input-not-found',message:'Error opening input: No such file or directory'}]});
 const whitelist=await exec(['-y','-i','subfile:concat:/input/a.wav','-f','s16le','/output/x.raw'],'output/x.raw');
 expect(whitelist).toMatchObject({exitCode:234,data:null,diagnostics:[{code:'protocol',message:"Protocol 'concat' not on whitelist 'file'!"},{code:'invalid-arguments',message:'Error opening input: Invalid argument'}]});
 const refused=await exec(['-y','-i','/input/a.wav','-f','wav','md5:/output/x.txt'],'output/x.txt');
 expect(refused).toMatchObject({exitCode:1,data:null});expect(refused.diagnostics.at(-1)?.message).toMatch(/md5: output with the wav muxer is not implemented/);
 for(const result of [missing,whitelist,refused])expect(result.keys.filter(key=>key.startsWith('command-staging/'))).toEqual([]);
},120000);
