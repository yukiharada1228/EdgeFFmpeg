import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
import type {PngEncodeCliCase} from './png-encode-cli-cases.js';
export const paddedInputFormats=['rgb0','bgr0','0rgb','0bgr'] as const;
export const paddedYuvTargets=['yuv444p','yuv422p','yuv420p','yuva420p','nv12','nv21'] as const;
export function paddedYuvFrame(source:string,width:number,height:number,padding=0){return pngEncoderFrame(source,width,height,false,padding);}
export function paddedYuvCases(source:string,target:string):PngEncodeCliCase[]{
 const cases:PngEncodeCliCase[]=[];for(const [width,height]of [[1,1],[3,5],[8,6],[16,16]])for(const scalar of [false,true])for(const format of ['rawvideo','framecrc'])cases.push({name:`${source} ${target} ${width}x${height} scalar${scalar} ${format}`,bytes:pngEncoderWire(paddedYuvFrame(source,width!,height!)),before:[...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`],after:['-c:v','rawvideo','-pix_fmt',target,'-f',format]});return cases;
}
export const paddedYuvGroups=paddedInputFormats.flatMap(source=>paddedYuvTargets.map(target=>({source,target})));