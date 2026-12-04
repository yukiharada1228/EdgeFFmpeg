import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
import type {PngEncodeCliCase} from './png-encode-cli-cases.js';
export const pngAdditionalInputFormats=['bgr24','bgra','argb','abgr','rgb0','bgr0','0rgb','0bgr','rgb555le','rgb565le','rgb444le','gbrp','yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21','rgb8','bgr8','rgb4_byte','bgr4_byte'] as const;
export function pngAdditionalNegotiations(pixel:string):PngEncodeCliCase[]{
 const cases:PngEncodeCliCase[]=[];
 for(const [width,height]of [[1,1],[3,5],[16,16]])for(const scalar of [false,true])for(const interlace of [false,true]){
  const frame=pngEncoderFrame(pixel,width!,height!,false,7);
  if(['rgb8','bgr8','rgb4_byte','bgr4_byte'].includes(pixel))for(let y=0;y<height!;y++)for(let x=0;x<width!;x++)frame.planes[0]![y*frame.linesizes[0]!+x]=(y*width!+x)&255;
  cases.push({name:`${pixel} ${width}x${height} scalar${scalar} interlace${interlace}`,bytes:pngEncoderWire(frame),before:[...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',pixel,'-video_size',`${width}x${height}`],after:['-c:v','png',...(interlace?['-flags','+ildct']:[]),'-f','image2pipe']});
 }
 return cases;
}

export function isUnstablePngNegotiation(row:PngEncodeCliCase):boolean{return /^(nv12|nv21) 16x16 scalarfalse /.test(row.name);}
export const pngPackingInputFormats=['rgb0','bgr0','0rgb','0bgr','rgb8','bgr8','rgb4_byte','bgr4_byte'] as const;
export function pngPackingRawCases(pixel:string):PngEncodeCliCase[]{
 const frame=pngEncoderFrame(pixel,16,16);
 if(['rgb8','bgr8','rgb4_byte','bgr4_byte'].includes(pixel))for(let i=0;i<256;i++)frame.planes[0]![i]=i;
 const bytes=pngEncoderWire(frame),cases:PngEncodeCliCase[]=[];
 for(const target of ['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'])for(const scalar of [false,true])cases.push({name:`packing ${pixel} ${target} scalar${scalar}`,bytes,before:[...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',pixel,'-video_size','16x16'],after:['-c:v','rawvideo','-pix_fmt',target,'-f','rawvideo']});return cases;
}
