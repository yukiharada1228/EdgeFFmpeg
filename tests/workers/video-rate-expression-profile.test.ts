import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
it('routes explicit video-rate numeric profiles through public rawvideo and BMP R2 execution',async()=>{
 const bundle=await build({entryPoints:['tests/workers/raw-indexed-color-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));
 try{
  await mf.ready;const {bmpFrameCrcInput}=await import('../helpers/bmp-framecrc-cases.js');let comparisons=0;
  for(const profile of ['darwin-arm64','linux-x64'])for(const kind of ['raw','forced','output-copy','bmp']){
   const expression='bitand(1e99,31)+1',isBmp=kind==='bmp',bytes=isBmp?bmpFrameCrcInput('bgr24',3):Uint8Array.from({length:27*4},(_,i)=>i&255),before=isBmp?['-f','image2pipe','-c:v','bmp','-framerate',expression]:['-f','rawvideo','-pixel_format','bgr24','-video_size','3x3',kind==='forced'?'-r':'-framerate',kind==='output-copy'?'25':expression],after=['-frames:v','2','-c:v',kind==='output-copy'?'copy':'rawvideo',...(kind==='output-copy'?['-r',expression]:[]),'-bitexact','-f','framecrc'];
   const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({bytes:Array.from(bytes),before,after,arithmetic:'aarch64',numericProfile:profile})}),edge=await response.json() as {exitCode:number;diagnostics:unknown;data:number[]|null;temporary:number;commits:number;aborts:number};
   const label=profile+'/'+kind;expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(new TextDecoder().decode(Uint8Array.from(edge.data??[])),label).toContain(profile==='darwin-arm64'?'#tb 0: 1/32\n':'#tb 0: 1/1\n');expect(edge.commits,label).toBe(1);expect(edge.aborts,label).toBe(0);expect(edge.temporary,label).toBe(0);comparisons++;
  }
  expect(comparisons).toBe(8);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);
 }finally{await mf.dispose();}
});
