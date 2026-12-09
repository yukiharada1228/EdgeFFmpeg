import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {execFileSync,spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {afterAll,beforeAll,expect,it} from 'vitest';import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {pinnedReference} from '../helpers/reference-identity.js';
const native=resolve('.build/reference/ffmpeg'),hash=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
const chains=['asetpts=PTS-STARTPTS','asetpts=N/SR/TB','asetpts=PTS-1000','asetpts=PTS*2','asetpts=-PTS',"asetpts='if(gte(N,1024),PTS+64,PTS)'",'atrim=start=0.1:end=0.25,asetpts=PTS-STARTPTS','atrim=start_sample=43,asetpts=N/SR/TB','asetpts=PTS-STARTPTS,atrim=start=0.1','volume=0.5,asetpts=PTS+800,atrim=end=0.2'];
const times=[[[],[]],[['-ss','0.03'],[]],[['-ss','0.03','-t','0.15'],[]],[[],['-ss','0.12','-t','0.05']],[[],['-t','0.07']],[[],['-frames:a','2']],[['-ss','0.03'],['-ss','0.1','-t','0.06']]] as const;
const declared=(source:string)=>source==='raw'?['-f','s16le','-ar','8000','-ac','2']:[];
const rows:{id:string;source:string;args:string[]}[]=[];
for(const source of ['wav','raw','ima'])for(const chain of chains)for(const [before,after]of times)for(const format of ['framecrc','s16le'])for(const copyts of source==='ima'&&before.length?[false,true]:[false])rows.push({id:`${source}/${chain}/${[...before,'|',...after].join(' ')}/${format}${copyts?'/copyts':''}`,source,args:['-y','-cpuflags','0',...(copyts?['-copyts']:[]),...before,...declared(source),'-i','/in.wav',...(source==='ima'?['-map_metadata','-1']:[]),'-af',chain,...after,'-bitexact','-c:a','pcm_s16le','-f',format,'/out']});
let root:string,mf:Miniflare,bucket:Awaited<ReturnType<Miniflare['getR2Bucket']>>,identity:string;const sources=new Map<string,Buffer>(),expected=new Map<string,Buffer>();
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;root=mkdtempSync(join(tmpdir(),'edge-asetpts-r2-'));
 const pcm=Buffer.alloc(3001*4);for(let i=0;i<3001;i++){pcm.writeInt16LE((i*173%65536)-32768,i*4);pcm.writeInt16LE((i*79%65536)-32768,i*4+2);}writeFileSync(join(root,'raw.wav'),pcm);sources.set('raw',pcm);
 for(const [name,codec]of [['wav','pcm_s16le'],['ima','adpcm_ima_wav']]){execFileSync(native,['-v','error','-y','-f','s16le','-ar','8000','-ac','2','-i',join(root,'raw.wav'),'-c:a',codec!,'-bitexact','-f','wav',join(root,`${name}.wav`)]);sources.set(name!,readFileSync(join(root,`${name}.wav`)));}
 for(const row of rows){const args=row.args.map(arg=>arg==='/in.wav'?join(root,`${row.source}.wav`):arg==='/out'?join(root,'out'):arg),run=spawnSync(native,['-v','error',...args],{encoding:'utf8',timeout:10000});expect(run.status,`${row.id}: ${run.stderr}`).toBe(0);expected.set(row.id,readFileSync(join(root,'out')));}
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/ima-wav-backend-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});
 for(const input of Object.keys(bundle.metafile!.inputs)){expect(input.startsWith('node:')).toBe(false);expect(input.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/asetpts-r2-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;bucket=await mf.getR2Bucket('MEDIA_BUCKET');
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(hash(readFileSync(native))).toBe(identity);});
it('matches Native asetpts CLI output on workerd with R2 input and output',async()=>{
 for(const row of rows){
  await bucket.put('source/input.wav',sources.get(row.source)!);await bucket.delete('output/result.raw');
  const args=row.args.map(arg=>arg==='/in.wav'?'/input/input.wav':arg==='/out'?'/output/result.raw':arg),response=await mf.dispatchFetch('https://asetpts.test/?args='+encodeURIComponent(JSON.stringify(args)));expect(response.status).toBe(200);
  expect(await response.json(),row.id).toMatchObject({exitCode:0,outputs:['/output/result.raw'],diagnostics:[],sha256:hash(expected.get(row.id)!),opens:1,stages:0,multipartLive:0});
 }
 expect(rows.length).toBe(480);
},900000);
it('refuses unproven asetpts output on workerd before opening R2 output',async()=>{
 const refusals:[readonly string[],string][]=[[['-af','asetpts=PTS*2','-c:a','pcm_f32le','-f','wav'],'asetpts timestamps with gaps, overlaps or reordering are not implemented for wav output'],[['-af','asetpts=PTS/0*0','-c:a','pcm_s16le','-f','s16le'],'asetpts results without a timestamp (NaN) are not implemented'],[['-af','asetpts=RTCTIME','-c:a','pcm_s16le','-f','s16le'],'The nondeterministic asetpts variable RTCTIME is not implemented']];
 for(const source of ['wav','raw','ima'])for(const [options,message]of refusals){
  const sentinel=Buffer.from('previous committed media');await bucket.put('source/input.wav',sources.get(source)!);await bucket.put('output/result.raw',sentinel);
  const response=await mf.dispatchFetch('https://asetpts.test/?args='+encodeURIComponent(JSON.stringify(['-y','-cpuflags','0',...declared(source),'-i','/input/input.wav',...(source==='ima'?['-map_metadata','-1']:[]),...options,'/output/result.raw']))),result=await response.json() as {exitCode:number;diagnostics:{code:string;message:string}[];sha256:string};
  expect(result.exitCode,source).not.toBe(0);expect(result.diagnostics[0]?.code,source).toBe('unsupported-filter');expect(JSON.stringify(result.diagnostics),source).toContain(message);
  expect(result).toMatchObject({outputs:[],opens:0,stages:0,multipartLive:0,sha256:hash(sentinel)});
 }
},120000);
