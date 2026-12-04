import {it,expect} from 'vitest';
import {parseVideoFrameRate} from '@edge-ffmpeg/avutil';
import {nativeVideoRates} from '../helpers/video-rate-native.js';
import {videoRateColonCases} from '../helpers/video-rate-colon-cases.js';
it('matches 166 Native signed32 colon rates with whitespace and syntax failures',()=>{
 expect(videoRateColonCases).toHaveLength(166);
 const expected=nativeVideoRates(videoRateColonCases),actual=videoRateColonCases.map(text=>{try{const q=parseVideoFrameRate(text);return {num:String(q.num),den:String(q.den)};}catch{return null;}});
 expect(actual).toEqual(expected);
});
