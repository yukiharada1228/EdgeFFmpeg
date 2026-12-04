import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {encodeQoi} from '@edge-ffmpeg/avcodec';
import {qoiOptions,qoiFrame} from '../helpers/qoi-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();let mf:Miniflare;const input=Uint8Array.from(['random','black','palette'].flatMap((pattern,i)=>Array.from(encodeQoi(qoiFrame(i===1?'rgb24':'rgba',i===1?63:3,i===1?2:5,pattern),qoiOptions).data)));
beforeAll(async()=>{const bundle=await build({entryPoints:['tests/workers/qoi-stream-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const output of Object.values(bundle.metafile!.outputs))expect(output.imports).toHaveLength(0);mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
interface Result {packets?:{data:number[];pts:string;dts:string;duration:string;num:string;den:string}[];reads:number;maxRead:number;error?:string}
for(const text of ['25','30000/1001','7'])it.each([1,7,17])(`matches Native QOI ${text} fps packet clocks and hashes through %i-byte R2 pages`,async page=>{
 const [num,den='1']=text.split('/'),native=spawnSync('.build/reference/ffprobe',['-v','error','-f','qoi_pipe','-framerate',text,'-show_packets','-show_entries','packet=pts,dts,duration,size,data_hash','-show_data_hash','sha256','-of','json','pipe:0'],{input,timeout:5000,maxBuffer:2097152});expect(native.status,String(native.stderr)).toBe(0);const expected=(JSON.parse(String(native.stdout)) as {packets:{pts:number;dts:number;duration:number;size:string;data_hash:string}[]}).packets,response=await mf.dispatchFetch('https://qoi-stream.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),page,num,den})}),actual=await response.json() as Result;
 expect(actual.error).toBeUndefined();expect(actual.packets).toHaveLength(3);expect(actual.maxRead).toBeLessThanOrEqual(page);expect(actual.packets!.map(p=>({pts:Number(p.pts),dts:Number(p.dts),duration:Number(p.duration),size:String(p.data.length),data_hash:'SHA256:'+createHash('sha256').update(Uint8Array.from(p.data)).digest('hex')}))).toEqual(expected);for(const packet of actual.packets!)expect({num:packet.num,den:packet.den}).toEqual({num:den,den:num});expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
});
it.each(['change','replace','cancel'])('rejects QOI parsing after R2 source %s',async mode=>{
 const response=await mf.dispatchFetch('https://qoi-stream.test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),page:7,num:'25',den:'1',mode})}),actual=await response.json() as Result;expect(actual.error).toBeTruthy();expect(actual.packets).toBeUndefined();expect(actual.maxRead).toBeLessThanOrEqual(7);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
});
