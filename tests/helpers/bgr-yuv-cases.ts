import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
export const bgrYuvCases=[8,16,18,32].flatMap(width=>[6,16,18].flatMap(height=>[false,true].flatMap(scalar=>['yuv420p','yuva420p'].map(target=>{const frame=pngEncoderFrame('bgr24',width,height,false,7);return {name:`${width}/${height}/${scalar}/${target}`,frame,wire:pngEncoderWire(frame),width,height,scalar,target};}))));
