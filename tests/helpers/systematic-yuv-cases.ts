import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
import type {PngEncodeCliCase} from './png-encode-cli-cases.js';
export const systematicInputFormats=['rgb8','bgr8','rgb4_byte','bgr4_byte'] as const;
export const systematicYuvTargets=['gray','yuv444p','yuv422p','yuv420p','yuva420p','nv12','nv21'] as const;
export function systematicYuvFrame(source:string,width:number,height:number,padding=0){const frame=pngEncoderFrame(source,width,height,false,padding);for(let y=0;y<height;y++)for(let x=0;x<width;x++)frame.planes[0]![y*frame.linesizes[0]!+x]=(y*width+x)&255;return frame;}
export function systematicYuvCases(source:string,target:string):PngEncodeCliCase[]{
 const cases:PngEncodeCliCase[]=[];for(const [width,height]of [[1,1],[3,5],[8,6],[16,16]])for(const scalar of [false,true])for(const format of ['rawvideo','framecrc'])cases.push({name:`${source} ${target} ${width}x${height} scalar${scalar} ${format}`,bytes:pngEncoderWire(systematicYuvFrame(source,width!,height!)),before:[...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`],after:['-c:v','rawvideo','-pix_fmt',target,'-f',format]});return cases;
}
export const systematicYuvGroups=systematicInputFormats.flatMap(source=>systematicYuvTargets.map(target=>({source,target})));
export function systematicGrayPngCases(source:string):PngEncodeCliCase[]{return systematicYuvCases(source,'gray').map(row=>({...row,name:'PNG '+row.name,after:['-c:v','png','-pix_fmt','gray','-f',row.after.at(-1)==='rawvideo'?'image2pipe':'framecrc']}));}
