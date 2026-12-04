import {pngCase} from './png-cases.js';
import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
import type {PngEncodeCliCase} from './png-encode-cli-cases.js';
export const monobInputFormats=['monob'] as const;
export const monobYuvTargets=['yuv444p','yuv422p','yuv420p','yuva420p','nv12','nv21'] as const;
export const monobPatterns=['mixed','black','white'] as const;
export function monobYuvFrame(source:string,width:number,height:number,padding=0,pattern:string='mixed'){const frame=pngEncoderFrame(source,width,height,false,padding);if(pattern!=='mixed')for(let y=0;y<height;y++)frame.planes[0]!.fill(pattern==='white'?255:0,y*frame.linesizes[0]!,y*frame.linesizes[0]!+Math.ceil(width/8));return frame;}
export function monobYuvCases(source:string,target:string):PngEncodeCliCase[]{
 const cases:PngEncodeCliCase[]=[];for(const [width,height]of [[1,1],[3,5],[9,9],[16,16]])for(const scalar of [false,true])for(const format of ['rawvideo','framecrc'])for(const pattern of monobPatterns)cases.push({name:`${source} ${target} ${width}x${height} scalar${scalar} ${format} ${pattern}`,bytes:pngEncoderWire(monobYuvFrame(source,width!,height!,0,pattern)),before:[...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`],after:['-c:v','rawvideo','-pix_fmt',target,'-f',format]});return cases;
}
export const monobYuvGroups=monobInputFormats.flatMap(source=>monobYuvTargets.map(target=>({source,target})));
export function monobPngYuvCases(target:string):PngEncodeCliCase[]{const cases:PngEncodeCliCase[]=[];
 for(const [width,height]of [[1,1],[3,5],[9,9],[16,16]])for(const interlace of [0,1])for(const format of ['rawvideo','framecrc'])cases.push({name:`monob PNG ${target} ${width}x${height} interlace${interlace} ${format}`,bytes:pngCase(width!,height!,1,0,interlace,2,false,7,true).data,before:['-f','image2pipe','-c:v','png'],after:['-c:v','rawvideo','-pix_fmt',target,'-f',format]});return cases;
}
