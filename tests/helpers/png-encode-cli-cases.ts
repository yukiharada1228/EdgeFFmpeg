import {pngEncoderFormats,pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
import {pngEncoderHeaderCases} from './png-encode-options.js';
import {pngCase} from './png-cases.js';
export interface PngEncodeCliCase {name:string;bytes:Uint8Array;before:string[];after:string[]}
export function pngEncoderRawCliCases(pixel:string):PngEncodeCliCase[]{
 const bytes=Uint8Array.from(Buffer.concat([0,1,2].map(i=>{const frame=pngEncoderFrame(pixel,9,9,true);for(let j=0;j<frame.planes[0]!.length;j++)frame.planes[0]![j]=(frame.planes[0]![j]!+i*31)&255;return pngEncoderWire(frame);}))),cases:PngEncodeCliCase[]=[];
 for(const interlace of [false,true])for(const format of ['image2pipe','framecrc','rawvideo'])for(const limit of [0,2,null])for(const bitexact of [false,true])cases.push({name:`${pixel} ${interlace} ${format} ${limit} ${bitexact}`,bytes,before:['-f','rawvideo','-pixel_format',pixel,'-video_size','9x9','-framerate','30000/1001'],after:['-c:v','png','-pred','mixed','-compression_level','0',...(interlace?['-flags','+ildct']:[]),...(limit===null?[]:['-frames:v',String(limit)]),...(bitexact?['-bitexact']:[]),'-f',format]});
 return cases;
}
export function pngEncoderPngCliCases():PngEncodeCliCase[]{
 const cases:PngEncodeCliCase[]=[];
 for(const [depth,type]of [[1,0],[8,0],[16,0],[8,2],[16,2],[8,3],[8,4],[16,4],[8,6],[16,6]])for(const interlace of [false,true])for(const format of ['image2pipe','framecrc'])cases.push({name:`${depth}/${type}/${interlace}/${format}`,bytes:Uint8Array.from(Buffer.concat([0,1,2].map(seed=>pngCase(9,9,depth!,type!,seed%2,seed,false,7,false,seed).data))),before:['-f','image2pipe','-c:v','png'],after:['-c:v','png','-pred','paeth',...(interlace?['-flags','+ildct']:[]),'-f',format]});return cases;
}
export function pngEncoderHeaderCliCases(pixel:string):PngEncodeCliCase[]{
 const bytes=pngEncoderWire(pngEncoderFrame(pixel,3,5,true));return pngEncoderHeaderCases.map(row=>({name:pixel+' '+row.name,bytes,before:['-f','rawvideo','-pixel_format',pixel,'-video_size','3x5'],after:['-c:v','png',...row.args,'-f','framecrc']}));
}
export function pngEncoderNegotiationCliCases():PngEncodeCliCase[]{
 const cases:PngEncodeCliCase[]=[];
 for(const source of ['gray','rgb24','rgba','pal8','monob'])for(const target of ['gray','rgb24','rgba','bgr24','bgra','argb','abgr'])for(const scalar of [false,true])cases.push({name:`${source} -> ${target} scalar${scalar}`,bytes:pngEncoderWire(pngEncoderFrame(source,3,5,true)),before:[...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size','3x5'],after:['-c:v','png','-pix_fmt',target,'-f','framecrc']});
 return cases;
}
export const pngEncoderCommandFormats=pngEncoderFormats;
export function pngEncoderOrderCliCases():PngEncodeCliCase[]{
 const bytes=pngEncoderWire(pngEncoderFrame('rgba',3,5)),variants=[
  ['-pred:v','none','-pred','mixed','-pred:v','up'],
  ['-compression_level','-2','-compression_level:v','9','-compression_level','0'],
  ['-flags','+ildct','-flags','-ildct'],
  ['-flags','+ildct','-flags:v','bitexact','-flags','+ildct'],
  ['-flags:v','+ildct','-flags','+bitexact'],
  ['-pred','none','-pred:v:0','avg'],
  ['-dpi','72','-dpi','0','-dpm','65536'],
  ['-compression_level','0','-pred','none','-pred:v','mixed','-compression_level','9'],
  ['-pred','invalid','-pred','up'],
 ];return variants.map((args,index)=>({name:'order '+index,bytes,before:['-f','rawvideo','-pixel_format','rgba','-video_size','3x5'],after:['-c:v','png',...args,'-f','framecrc']}));
}
export function pngEncoderAliasCliCases():PngEncodeCliCase[]{
 const bytes=pngEncoderWire(pngEncoderFrame('rgba',3,5)),after=['-c:v','png','-f','framecrc'];return [
  {name:'raw size typed precedence',bytes,before:['-f','rawvideo','-s','3x5','-video_size','1x1','-pixel_format','rgba'],after},
  {name:'raw pixel typed precedence',bytes,before:['-f','rawvideo','-pix_fmt','rgba','-pixel_format','rgb24','-video_size','3x5'],after},
  {name:'output stream aliases',bytes,before:['-f','rawvideo','-pixel_format','rgba','-video_size','3x5'],after:['-c:v:0','png','-pred:v:0','sub','-pix_fmt:v:0','rgb24','-frames:v:0','1','-fflags','+bitexact','-f','framecrc']},
 ];
}
