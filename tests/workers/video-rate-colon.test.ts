import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {nativeVideoRates} from '../helpers/video-rate-native.js';
import {videoRateColonCases} from '../helpers/video-rate-colon-cases.js';
it('matches 166 Native signed32 colon rates in workerd without Node compatibility',async()=>{
 expect(videoRateColonCases).toHaveLength(166);const expected=nativeVideoRates(videoRateColonCases);
 const bundle=await build({entryPoints:['tests/workers/video-rate-approx-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19'}));
 try{await mf.ready;const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify(videoRateColonCases)});expect(response.status).toBe(200);expect(await response.json()).toEqual(expected);}finally{await mf.dispose();}
});
