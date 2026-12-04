import {it,expect} from 'vitest';
import {parseVideoFrameRate} from '@edge-ffmpeg/avutil';
import {videoRateApproxCases} from '../helpers/video-rate-approx-cases.js';
import {nativeVideoRates} from '../helpers/video-rate-native.js';
it('matches 197 pinned Native bounded video-rate parses and INT_MAX retries',()=>{
 expect(videoRateApproxCases).toHaveLength(197);const expected=nativeVideoRates(videoRateApproxCases);
 const results=videoRateApproxCases.map(text=>{try{const q=parseVideoFrameRate(text);return {num:String(q.num),den:String(q.den)};}catch{return null;}});
 expect(results).toEqual(expected);
});
