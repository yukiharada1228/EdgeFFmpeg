import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {videoRateApproxCases} from '../helpers/video-rate-approx-cases.js';
import {nativeVideoRates} from '../helpers/video-rate-native.js';
it('matches 197 Native bounded video-rate parses in workerd without Node compatibility',async()=>{
 expect(videoRateApproxCases).toHaveLength(197);const expected=nativeVideoRates(videoRateApproxCases);
 const bundle=await build({entryPoints:['tests/workers/video-rate-approx-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19'}));
 try{await mf.ready;const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify(videoRateApproxCases)});expect(response.status).toBe(200);expect(await response.json()).toEqual(expected);}finally{await mf.dispose();}
});
