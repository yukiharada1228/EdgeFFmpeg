import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
const ffmpeg='.build/reference/ffmpeg';
const pattern=(bytes:number,salt:number)=>Uint8Array.from({length:bytes},(_,i)=>(i*37+salt*13+(i>>3)*101)&255);
it('matches native yuv4mpegpipe bytes in workerd through public R2 staging and refuses before any output object',async()=>{
 const bundle=await build({entryPoints:['tests/workers/yuv4mpegpipe-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));
 const root=mkdtempSync(join(tmpdir(),'edge-y4m-workers-'));let jobs=0;
 const image=(codec:string,pixelFormat:string,width:number,height:number)=>{const file=join(root,'image.raw');writeFileSync(file,pattern(pixelLayout(pixelFormat,width,height).bytes*3,width));const encoded=spawnSync(ffmpeg,['-v','error','-f','rawvideo','-pixel_format',pixelFormat,'-s',`${width}x${height}`,'-i',file,'-c:v',codec,'-f','image2pipe','-']);expect(encoded.status).toBe(0);return Uint8Array.from(encoded.stdout);};
 const raw=(format:string,width:number,height:number)=>pattern(pixelLayout(format,width,height).bytes*4,height);
 try{await mf.ready;
  for(const [input,before,after,output] of [
   [raw('yuv420p',7,5),['-f','rawvideo','-pixel_format','yuv420p','-s','7x5'],['-f','yuv4mpegpipe'],'out.bin'],
   [raw('yuv422p',5,3),['-f','rawvideo','-pixel_format','yuv422p','-s','5x3'],['-vf','vflip','-r','10','-aspect','4:3'],'clip.y4m'],
   [raw('gray',5,3),['-f','rawvideo','-pixel_format','gray','-s','5x3'],['-frames:v','2','-c:v','rawvideo','-f','yuv4mpegpipe'],'out.bin'],
   [raw('rgb24',5,3),['-f','rawvideo','-pixel_format','rgb24','-s','5x3'],['-pix_fmt','yuv420p','-flags','+ildct','-chroma_sample_location','left','-f','yuv4mpegpipe'],'out.bin'],
   [image('bmp','pal8',7,5),['-f','image2pipe','-c:v','bmp'],['-pix_fmt','yuv444p','-t','0.08','-f','yuv4mpegpipe'],'out.bin'],
   [image('qoi','rgba',5,3),[],['-pix_fmt','gray','-f','yuv4mpegpipe'],'out.bin'],
   [image('pbm','monow',9,3),['-f','pbm_pipe'],['-vf','scale=4:2','-pix_fmt','yuv420p','-f','yuv4mpegpipe'],'out.bin'],
   [raw('rgb24',5,3),['-f','rawvideo','-pixel_format','rgb24','-s','5x3'],['-f','yuv4mpegpipe'],'out.bin'],
   [raw('yuv420p',5,3),['-f','rawvideo','-pixel_format','yuv420p','-s','5x3'],['-c:v','bmp','-f','yuv4mpegpipe'],'out.bin'],
  ] as const){
   const file=join(root,'input.bin');writeFileSync(file,input);const target=join(root,output);rmSync(target,{force:true});
   const native=spawnSync(ffmpeg,['-v','error','-cpuflags','0',...before,'-i',file,...after,'-y',target]),response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(input),before,after,output})}),result=await response.json() as {exitCode:number;data:string|null;opens:number;writes:number;maxWrite:number;temporary:number;diagnostics:unknown};
   const label=`${before.join(' ')} ${after.join(' ')}`;expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(native.status);expect(result.temporary,label).toBe(0);
   if(native.status===0){expect(Buffer.from(result.data!,'base64'),label).toEqual(spawnSync('cat',[target]).stdout);expect(result.opens,label).toBe(1);expect(result.maxWrite,label).toBeLessThanOrEqual(65536);}
   else{expect(result.data,label).toBeNull();expect(result.opens,label).toBe(0);expect(result.writes,label).toBe(0);}
   expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects,label).toHaveLength(0);jobs++;
  }
 }finally{await mf.dispose();rmSync(root,{recursive:true,force:true});}
 expect(jobs).toBe(9);
},120000);
