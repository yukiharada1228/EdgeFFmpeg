export type VideoPixelFormat='gray16be'|'ya8'|'ya16be'|'rgb48be'|'rgba64be'|'gray'|'rgb24'|'bgr24'|'rgba'|'bgra'|'argb'|'abgr'|'yuv420p'|'yuv422p'|'yuv444p'|'yuva420p'|'nv12'|'nv21'|'gbrp'|'bgr555le'|'bgr555be'|'bgr565le'|'bgr565be'|'bgr444le'|'bgr444be'|'rgb555le'|'rgb565le'|'rgb444le'|'rgb555be'|'rgb565be'|'rgb444be'|'rgb0'|'bgr0'|'0rgb'|'0bgr'|'rgb8'|'bgr8'|'rgb4_byte'|'bgr4_byte'|'pal8'|'monob'|'monow'|'yuv420p10le'|'yuv422p10le'|'yuv444p10le'|'yuv422p12le'|'yuv444p12le'|'yuv420p16le'|'gray10le'|'gray16le'|'p010le'|'yuyv422'|'uyvy422'|'yvyu422';
export class PixelLayoutError extends Error {}
export interface PixelPlaneLayout {readonly width:number;readonly height:number;readonly rowBytes:number;readonly offset:number;readonly bytes:number}
export interface PixelLayout {readonly width:number;readonly height:number;readonly pixelFormat:VideoPixelFormat;readonly bytes:number;readonly planes:readonly PixelPlaneLayout[]}
/** Tight wire layouts, including packed samples and separate palette storage. No color conversion, row alignment or payload allocation. */
export function pixelLayout(pixelFormat:string,width:number,height:number):PixelLayout{
  if(!Number.isInteger(width)||width<1||width>2147483647||!Number.isInteger(height)||height<1||height>2147483647)throw new PixelLayoutError('Invalid video dimensions');
  const format=pixelFormat==='gray8'?'gray':pixelFormat,halfWidth=Math.ceil(width/2),halfHeight=Math.ceil(height/2);
  let shapes:readonly (readonly [number,number,number,number?])[];
  switch(format){
    case 'gray16be':case 'ya8':case 'gray10le':case 'gray16le':shapes=[[width,height,2]];break;
    case 'yuv420p10le':case 'yuv420p16le':shapes=[[width,height,2],[halfWidth,halfHeight,2],[halfWidth,halfHeight,2]];break;
    case 'yuv422p10le':case 'yuv422p12le':shapes=[[width,height,2],[halfWidth,height,2],[halfWidth,height,2]];break;
    case 'yuv444p10le':case 'yuv444p12le':shapes=[[width,height,2],[width,height,2],[width,height,2]];break;
    case 'p010le':shapes=[[width,height,2],[halfWidth,halfHeight,4]];break;
    // Packed 4:2:2: one plane of Y0 U Y1 V style macropixels; av_image_fill_linesizes pads odd widths to a whole macropixel.
    case 'yuyv422':case 'uyvy422':case 'yvyu422':shapes=[[halfWidth,height,4]];break;
    case 'ya16be':shapes=[[width,height,4]];break;
    case 'rgb48be':shapes=[[width,height,6]];break;
    case 'rgba64be':shapes=[[width,height,8]];break;
    case 'bgr555le':case 'bgr555be':case 'bgr565le':case 'bgr565be':case 'bgr444le':case 'bgr444be':case 'rgb555le':case 'rgb565le':case 'rgb444le':case 'rgb555be':case 'rgb565be':case 'rgb444be':shapes=[[width,height,2]];break;
    case 'monow':case 'monob':shapes=[[width,height,1,Math.ceil(width/8)]];break;
    case 'pal8':shapes=[[width,height,1],[256,1,4]];break;
    case 'rgb8':case 'bgr8':case 'rgb4_byte':case 'bgr4_byte':
    case 'gray':shapes=[[width,height,1]];break;
    case 'rgb24':case 'bgr24':shapes=[[width,height,3]];break;
    case 'rgba':case 'bgra':case 'argb':case 'abgr':case 'rgb0':case 'bgr0':case '0rgb':case '0bgr':shapes=[[width,height,4]];break;
    case 'yuv420p':shapes=[[width,height,1],[halfWidth,halfHeight,1],[halfWidth,halfHeight,1]];break;
    case 'yuva420p':shapes=[[width,height,1],[halfWidth,halfHeight,1],[halfWidth,halfHeight,1],[width,height,1]];break;
    case 'yuv422p':shapes=[[width,height,1],[halfWidth,height,1],[halfWidth,height,1]];break;
    case 'yuv444p':case 'gbrp':shapes=[[width,height,1],[width,height,1],[width,height,1]];break;
    case 'nv12':case 'nv21':shapes=[[width,height,1],[halfWidth,halfHeight,2]];break;
    default:throw new PixelLayoutError(`Unsupported video pixel format: ${pixelFormat}`);
  }
  let total=0n;const planes=shapes.map(([columns,rows,components,explicitRowBytes])=>{
    const rowBytes=explicitRowBytes===undefined?BigInt(columns)*BigInt(components):BigInt(explicitRowBytes),bytes=rowBytes*BigInt(rows),offset=total;total+=bytes;
    if(total>2147483647n)throw new PixelLayoutError('Video frame exceeds signed32 packet size');
    return Object.freeze({width:columns,height:rows,rowBytes:Number(rowBytes),bytes:Number(bytes),offset:Number(offset)});
  });
  return Object.freeze({width,height,pixelFormat:format as VideoPixelFormat,bytes:Number(total),planes:Object.freeze(planes)});
}
