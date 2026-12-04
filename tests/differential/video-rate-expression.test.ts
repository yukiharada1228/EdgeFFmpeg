import {it,expect} from 'vitest';
import {parseVideoFrameRate} from '@edge-ffmpeg/avutil';
import {nativeVideoRates} from '../helpers/video-rate-native.js';
import {videoRateExpressionCases} from '../helpers/video-rate-expression-cases.js';
it('matches 109 pinned Native bounded video-rate expression grammar functions and fresh retry state',()=>{
 expect(videoRateExpressionCases).toHaveLength(109);const cases=videoRateExpressionCases,expected=nativeVideoRates(cases);
 const actual=cases.map(text=>{try{const q=parseVideoFrameRate(text);return {num:String(q.num),den:String(q.den)};}catch{return null;}});
 for(let i=0;i<cases.length;i++)expect(actual[i],cases[i]).toEqual(expected[i]);
});
