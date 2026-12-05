import {packedRgbFormats} from './packed-rgb-cross-cases.js';
import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
import {bmpColorInput} from './bmp-color-cases.js';
export const packedImageCases=packedRgbFormats.flatMap(pixel=>[[1,1],[3,5],[16,16]].flatMap(([width,height],geometry)=>[false,true].flatMap(scalar=>['png','qoi','bmp'].flatMap(codec=>{
 const bytes=codec==='bmp'?bmpColorInput('bgr24',width!,height!):pngEncoderWire(pngEncoderFrame(pixel,width!,height!)),input=Uint8Array.from([...bytes,...bytes]),before=[...(scalar?['-cpuflags','0']:[]),...(codec==='bmp'?['-f','image2pipe','-c:v','bmp']:['-f','rawvideo','-pixel_format',pixel,'-video_size',`${width}x${height}`])];
 const profiles=codec==='bmp'?[['-pix_fmt',pixel],['-vf',`format=${pixel}`],['-vf',`scale=7:9,format=${pixel}`],['-pix_fmt','+'+pixel]]:[[],['-pix_fmt',pixel],['-s','7x9'],['-vf',`format=${pixel}`],['-pix_fmt','+'],['-pix_fmt','+'+pixel]];
 return profiles.flatMap((profile,index)=>['framecrc','image2pipe'].map(format=>({name:`${codec}/${pixel}/${geometry}/${scalar}/${index}/${format}`,codec,bytes:input,before,after:['-c:v',codec,...profile,'-f',format]})));
}))));
