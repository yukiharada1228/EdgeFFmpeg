import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
import {packedRgbFormats} from './packed-rgb-cross-cases.js';
const sources=['gray','gray16be','ya8','ya16be','rgb48be','rgba64be','pal8','rgb8','bgr8','rgb4_byte','bgr4_byte','monow','monob','yuv420p','yuva420p','yuv422p','yuv444p','nv12','nv21'];
export const packedRgbCases=sources.flatMap(source=>packedRgbFormats.flatMap(target=>[[3,5,'3x5'],[3,5,'7x9'],[16,16,'16x16']].flatMap(([width,height,size],geometry)=>[false,true].flatMap(scalar=>['framecrc','image2pipe'].map(format=>{
 const one=pngEncoderWire(pngEncoderFrame(source,Number(width),Number(height)));
 return {unstable:['nv12','nv21'].includes(source)&&geometry===2&&!scalar&&target.slice(3,6)!=='444',name:`${source}/${target}/${geometry}/${scalar}/${format}`,bytes:Uint8Array.from([...one,...one]),before:['-filter_threads','16',...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`],after:['-c:v','rawvideo','-pix_fmt',target,'-s',String(size),'-f',format]};
})))));

const threadSeeds=packedRgbCases.filter(row=>['yuv420p','yuva420p','yuv422p'].includes(row.name.split('/')[0]!)&&row.name.split('/')[1]!.slice(3,6)==='444'&&row.name.split('/')[2]==='2');
packedRgbCases.push(...threadSeeds.flatMap(row=>['1','2','4'].map(threads=>({...row,name:`threads${threads}/${row.name}`,before:row.before.map((arg,i)=>i===1?threads:arg)}))));
