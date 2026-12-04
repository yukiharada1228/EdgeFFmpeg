import {pngCase} from './png-cases.js';
import {bmpColorInput} from './bmp-color-cases.js';
import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
export interface ImageFenceCase {name:string;bytes:Uint8Array;before:string[];after:string[];reference:'canonical'|'png-cli'|'png-encoder'}
export function imageSourceFenceCases():ImageFenceCase[]{const rows:ImageFenceCase[]=[];
 for(const format of ['png','bmp'])for(const codec of ['rawvideo','copy',format])for(const frames of [0,1])rows.push({name:`${format} to ${codec} frames${frames}`,bytes:format==='png'?pngCase(9,9,8,6,0,0).data:bmpColorInput('bgra',9,9),before:['-f','image2pipe','-c:v',format],after:['-frames:v',String(frames),'-c:v',codec,'-bitexact','-f','framecrc'],reference:format==='bmp'?'canonical':codec==='png'?'png-encoder':'png-cli'});
 for(const frames of [0,1])rows.push({name:`raw to png frames${frames}`,bytes:pngEncoderWire(pngEncoderFrame('rgba',9,9)),before:['-f','rawvideo','-pixel_format','rgba','-s','9x9'],after:['-frames:v',String(frames),'-c:v','png','-bitexact','-f','framecrc'],reference:'png-encoder'});return rows;
}
