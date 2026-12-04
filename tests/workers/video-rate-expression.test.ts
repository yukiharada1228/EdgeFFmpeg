import {it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {nativeVideoRates} from '../helpers/video-rate-native.js';
import {videoRateExpressionCases} from '../helpers/video-rate-expression-cases.js';
it('matches 109 pinned Native video-rate expressions and fresh retry state in workerd',async()=>{
 expect(videoRateExpressionCases).toHaveLength(109);const expected=nativeVideoRates(videoRateExpressionCases),bundle=await build({entryPoints:['tests/workers/video-rate-expression-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm'}),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19'}));
 try{await mf.ready;const response=await mf.dispatchFetch('https://test/',{method:'POST',body:JSON.stringify({cases:videoRateExpressionCases,numericProfile:'darwin-arm64'})});expect(response.status).toBe(200);const actual=await response.json() as unknown[];for(let i=0;i<videoRateExpressionCases.length;i++)expect(actual[i],videoRateExpressionCases[i]).toEqual(expected[i]);expect(actual).toHaveLength(expected.length);}finally{await mf.dispose();}
});
