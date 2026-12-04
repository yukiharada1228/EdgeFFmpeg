import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
import type {PngEncodeCliCase} from './png-encode-cli-cases.js';
export const monowInputFormats=['monow'] as const;
export const monowTargets=['gray','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp','yuv444p','yuv422p','yuv420p','yuva420p','nv12','nv21'] as const;
export const monowPatterns=['mixed','black','white'] as const;
export function monowFrame(source:string,width:number,height:number,padding=0,pattern:string='mixed'){const frame=pngEncoderFrame(source,width,height,false,padding);if(pattern!=='mixed')for(let y=0;y<height;y++)frame.planes[0]!.fill(pattern==='white'?0:255,y*frame.linesizes[0]!,y*frame.linesizes[0]!+Math.ceil(width/8));return frame;}
export function monowCases(source:string,target:string):PngEncodeCliCase[]{
 const cases:PngEncodeCliCase[]=[];for(const [width,height]of [[1,1],[3,5],[9,9],[16,16]])for(const scalar of [false,true])for(const format of ['rawvideo','framecrc'])for(const pattern of monowPatterns)cases.push({name:`${source} ${target} ${width}x${height} scalar${scalar} ${format} ${pattern}`,bytes:pngEncoderWire(monowFrame(source,width!,height!,0,pattern)),before:[...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`],after:['-c:v','rawvideo','-pix_fmt',target,'-f',format]});return cases;
}
export const monowGroups=monowInputFormats.flatMap(source=>monowTargets.map(target=>({source,target})));export function monowIdentityCases():PngEncodeCliCase[]{return monowCases('monow','monow');}
