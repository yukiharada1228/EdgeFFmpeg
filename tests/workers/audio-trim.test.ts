import {expect,it,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let mf:Miniflare;
beforeAll(async()=>{
 localReferenceIdentity();const bundle=await build({entryPoints:['tests/workers/audio-trim-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,platform:'browser',format:'esm',write:false});
 mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19'}));await mf.ready;
});
afterAll(async()=>{try{await mf?.dispose();}finally{localReferenceIdentity();}});
it('matches Native packed and planar trim output on actual workerd',async()=>{
 const profiles=[{text:'start_sample=3:end_sample=73',selection:{startSample:'3',endSample:'73'}},{text:'start_pts=3:end_pts=73',selection:{startPts:'3',endPts:'73'}},{text:'start_sample=13:start_pts=7:end_sample=41:end_pts=67',selection:{startSample:'13',startPts:'7',endSample:'41',endPts:'67'}},{text:'start_sample=3:duration=0.004125',selection:{startSample:'3',duration:'4125'}},{text:'end_sample=0',selection:{endSample:'0'}}];
 for(const rate of [8000,11025])for(const channels of [1,2])for(const planar of [false,true])for(const origin of [-31,47])for(const span of [7,32])for(const profile of profiles){
  const data=Uint8Array.from({length:257*channels*2},(_,i)=>(i*37+71)%256),response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({rate,channels,span,origin,planar,data:Array.from(data),selection:profile.selection})});expect(response.status).toBe(200);
  const frames=await response.json() as {samples:number;planes:number[][]}[],parts=frames.map(frame=>Buffer.from(planar?Array.from({length:frame.samples*channels*2},(_,i)=>frame.planes[Math.floor(i/2)%channels]![Math.floor(i/(channels*2))*2+i%2]!):frame.planes[0]!));
  const expected=execFileSync(resolve('.build/reference/ffmpeg'),['-v','error','-cpuflags','0','-copyts','-f','s16le','-ar',String(rate),'-ac',String(channels),'-i','pipe:0','-af',`aformat=sample_fmts=${planar?'s16p':'s16'},asetnsamples=${span}:p=0,asetpts=PTS+${origin},atrim=${profile.text}`,'-c:a','pcm_s16le','-f','s16le','pipe:1'],{input:data});
  expect(Buffer.concat(parts),`${rate}/${channels}/${planar}/${origin}/${span}/${profile.text}`).toEqual(expected);
 }
},30000);
