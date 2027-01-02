import {assertPackedSourceProfile,isPackedRgb,packedRgbSource,convertPackedRgb,packedRgbNeedsDither,packedRgbGeometry,renderPackedRgb} from './packed-rgb.js';
import {systematicChannel,writeBgr8Palette} from './palette.js';
import {monoColorTarget,needsMonoColorMapping} from './mono-color.js';
import {monoMappedStateBytes,resizeMappedMonochrome} from './mapped-mono.js';
import {validateScalerColors} from './color-format.js';
import {isWideRgb,canResizeWideRgb,wideRgbStateBytes,resizeWideRgb} from './wide-rgb.js';
import {canResizeGray16,gray16StateBytes,resizeGray16} from './gray16.js';
import {lowColorFormats,lowColorSources,lowColorGeometry,pixelDitherStateBytes,renderLowColor,validatePixelDitherState} from './low-color.js';
import type {PixelDitherState} from './low-color.js';
import {monochromeOutputFormats,monochromeInputFormats,monochromeChromaHeight,renderMonochromeOutput} from './monochrome-output.js';
import {bicubicAxis,bicubicAxisBound} from './chroma-filter.js';
import {videoStoragePixelFormat} from '@edge-ffmpeg/avutil';
import {frameInverseCoefficients,defaultInverseCoefficients,convertedColorMetadata,sourceRangeMetadata} from './inverse-coefficients.js';
import {inversePlan,renderInverse} from './inverse.js';
import type {PixelArithmetic} from './inverse.js';
export {UnstablePixelReferenceError} from './inverse.js';
export type {PixelArithmetic} from './inverse.js';
import {chromaAxis,chromaRow,chromaStateBytes} from './chroma-filter.js';
import {rgbLuma,rgbToYuv,rgbChromaQ6,rgbToYuvTruncated,rgbToGray,grayToLimited,limitedToGray,yuvToRgb} from './color.js';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {HighDepthConversionError,canConvertHighDepth,convertHighDepthFrame,highDepthConversionRefusal,involvesHighDepth} from './high-depth.js';
import {PackedYuvConversionError,canConvertPackedYuv422,convertPackedYuv422Frame,involvesPackedYuv422,packedYuvConversionStateBytes} from './packed-yuv422.js';
import type {PackedYuvScaler} from './packed-yuv422.js';
import type {VideoFrameData,VideoPixelFormat} from '@edge-ffmpeg/avutil';
export class PixelConversionError extends Error {}
export interface PixelConversionOptions {readonly scaler?:PackedYuvScaler;readonly filterThreads?:number;readonly maxFrameBytes:number;readonly ditherState?:PixelDitherState;readonly maxStateBytes?:number;readonly arithmetic?:PixelArithmetic;readonly signal?:AbortSignal}
type ComponentName='R'|'G'|'B'|'Y'|'U'|'V'|'A';
interface Component {readonly name:ComponentName;readonly plane:number;readonly step:number;readonly offset:number}
interface Packing {readonly family:string;readonly components:readonly Component[]}
const packed=(family:string,names:readonly ComponentName[]):Packing=>({family,components:names.map((name,offset)=>({name,plane:0,step:names.length,offset}))});
const planar=(family:string,names:readonly ComponentName[]):Packing=>({family,components:names.map((name,plane)=>({name,plane,step:1,offset:0}))});
const padded=(names:readonly (ComponentName|null)[]):Packing=>({family:'rgb',components:names.flatMap((name,offset)=>name?[{name,plane:0,step:4,offset}]:[])});
const systematicFormats=['rgb8','bgr8','rgb4_byte','bgr4_byte'];
const paddedFormats=['rgb0','bgr0','0rgb','0bgr'];

const packing={
 ya8:packed('gray',['Y','A']),
 rgb0:padded(['R','G','B',null]),bgr0:padded(['B','G','R',null]),'0rgb':padded([null,'R','G','B']),'0bgr':padded([null,'B','G','R']),
 rgb8:packed('rgb',['R','G','B','A']),bgr8:packed('rgb',['R','G','B','A']),rgb4_byte:packed('rgb',['R','G','B','A']),bgr4_byte:packed('rgb',['R','G','B','A']),
 bgr555le:packed('rgb',['R','G','B']),bgr555be:packed('rgb',['R','G','B']),bgr565le:packed('rgb',['R','G','B']),bgr565be:packed('rgb',['R','G','B']),bgr444le:packed('rgb',['R','G','B']),bgr444be:packed('rgb',['R','G','B']),rgb555be:packed('rgb',['R','G','B']),rgb565be:packed('rgb',['R','G','B']),rgb444be:packed('rgb',['R','G','B']),rgb555le:packed('rgb',['R','G','B']),rgb565le:packed('rgb',['R','G','B']),rgb444le:packed('rgb',['R','G','B']),pal8:packed('rgb',['B','G','R','A']),monow:planar('gray',['Y']),monob:planar('gray',['Y']),gray:planar('gray',['Y']),rgb24:packed('rgb',['R','G','B']),bgr24:packed('rgb',['B','G','R']),
 rgba:packed('rgb',['R','G','B','A']),bgra:packed('rgb',['B','G','R','A']),argb:packed('rgb',['A','R','G','B']),abgr:packed('rgb',['A','B','G','R']),gbrp:planar('rgb',['G','B','R']),
 yuv420p:planar('yuv420',['Y','U','V']),yuva420p:planar('yuv420',['Y','U','V','A']),
 nv12:{family:'yuv420',components:[{name:'Y',plane:0,step:1,offset:0},{name:'U',plane:1,step:2,offset:0},{name:'V',plane:1,step:2,offset:1}]},
 nv21:{family:'yuv420',components:[{name:'Y',plane:0,step:1,offset:0},{name:'U',plane:1,step:2,offset:1},{name:'V',plane:1,step:2,offset:0}]},
 yuv422p:planar('yuv422',['Y','U','V']),yuv444p:planar('yuv444',['Y','U','V'])
} satisfies Partial<Record<VideoPixelFormat,Packing>>;
function descriptor(format:string):Packing|undefined{format=videoStoragePixelFormat(format);return Object.hasOwn(packing,format==='gray8'?'gray':format)?packing[(format==='gray8'?'gray':format) as keyof typeof packing]:undefined;}
/** Format-level support; geometry, numeric profile and resource limits are validated separately. */
export function canConvertPixelFormat(input:string,output:string):boolean{if(involvesPackedYuv422(videoStoragePixelFormat(input),output))return canConvertPackedYuv422(videoStoragePixelFormat(input),output);if(involvesHighDepth(videoStoragePixelFormat(input),output))return canConvertHighDepth(videoStoragePixelFormat(input),output);if(isPackedRgb(output))return packedRgbSource(input);if(canResizeWideRgb(input,output))return true;if(canResizeGray16(input,output))return true;if(isWideRgb(input)&&!isPackedRgb(output)&&!lowColorFormats.includes(output as 'rgb8')&&!monochromeOutputFormats.includes(output as 'monow'))return canResizeWideRgb(input,output);if((input==='gray16be'||input==='ya16be')&&!lowColorFormats.includes(output as 'rgb8')&&!monochromeOutputFormats.includes(output as 'monow'))return canResizeGray16(input,output);const source=descriptor(input),destination=descriptor(output);if(lowColorFormats.includes(output as 'rgb8'))return input===output||lowColorSources.includes((input==='gray8'?'gray':videoStoragePixelFormat(input)) as 'gray');if(monochromeOutputFormats.includes(output as 'monow'))return monochromeInputFormats.includes(videoStoragePixelFormat(input) as 'gray');if(videoStoragePixelFormat(output)!==output||['pal8','rgb555le','rgb565le','rgb444le',...systematicFormats].includes(output))return false;if(source===undefined||destination===undefined)return false;
 return true;}
/** Conservative typed filter/index/row payload bound; no allocation or pixel reads.
 * Omitting metadata reserves potential monochrome CMS; supplied metadata can
 * retain the smaller no-mapping bound for an already characterized frame. */
export function pixelConversionStateBytes(input:string,output:string,width:number,height:number,arithmetic:PixelArithmetic='aarch64',metadata?:VideoFrameData['metadata'],scaler:PackedYuvScaler='bicubic'):number{if(involvesPackedYuv422(videoStoragePixelFormat(input),output)){try{return packedYuvConversionStateBytes(videoStoragePixelFormat(input),output,width,height,width,height,scaler,arithmetic);}catch(error){if(error instanceof PackedYuvConversionError)throw new PixelConversionError(error.message);throw error;}}if(involvesHighDepth(videoStoragePixelFormat(input),output)){if(!['aarch64','scalar','x86_64'].includes(arithmetic))throw new PixelConversionError('Invalid pixel arithmetic profile');pixelLayout(videoStoragePixelFormat(input),width,height);pixelLayout(output,width,height);const refusal=highDepthConversionRefusal(videoStoragePixelFormat(input),output,width);if(refusal)throw new PixelConversionError(refusal);return 0;}if(monoColorTarget(input,output)&&(!metadata||![1,2,4,5,6,7].includes(Number(metadata.colorPrimaries??2))))return monoMappedStateBytes(width,height,width,height,output,arithmetic);return legacyPixelConversionStateBytes(input,output,width,height,arithmetic);}
function legacyPixelConversionStateBytes(input:string,output:string,width:number,height:number,arithmetic:PixelArithmetic):number{
 if(canResizeWideRgb(input,output))return wideRgbStateBytes(input,width,height,width,height,output,arithmetic);
 if(canResizeGray16(input,output)){pixelLayout(input==='gray8'?'gray':input,width,height);pixelLayout(output,width,height);return gray16StateBytes(width,height,width,height,arithmetic);}
 if(isWideRgb(input)&&!isPackedRgb(output)&&!lowColorFormats.includes(output as 'rgb8')&&!monochromeOutputFormats.includes(output as 'monow'))return wideRgbStateBytes(input,width,height,width,height,output,arithmetic);
 if((input==='gray16be'||input==='ya16be')&&canResizeGray16(input,output)){pixelLayout(input,width,height);pixelLayout(output,width,height);return gray16StateBytes(width,height,width,height,arithmetic);}
 if(!['aarch64','scalar','x86_64'].includes(arithmetic))throw new PixelConversionError('Invalid pixel arithmetic profile');
 if(!canConvertPixelFormat(input,output))throw new PixelConversionError('Unsupported pixel conversion');
 const source=pixelLayout(videoStoragePixelFormat(input),width,height),destination=pixelLayout(output,width,height);
 if(isPackedRgb(output)){assertPackedSourceProfile(input,output,width,height,width,height,arithmetic);const chroma=packedRgbGeometry(width,width,input,height);return packedRgbNeedsDither(input,output)?bicubicAxisBound(chroma.sw,chroma.cw,16384,arithmetic==='scalar'?1:undefined).bytes+bicubicAxisBound(chroma.sh,height,4096,arithmetic==='scalar'?1:undefined).bytes:0;}
 if(monochromeOutputFormats.includes(output as 'monow'))return bicubicAxisBound(monochromeChromaHeight(source.pixelFormat,height),height,4096,arithmetic==='scalar'?1:undefined).bytes;
 if(lowColorFormats.includes(output as 'rgb8')){if(input===output)return 0;const chroma=lowColorGeometry(input,width,height,width);return pixelDitherStateBytes(width)+bicubicAxisBound(chroma.sw,chroma.cw,16384,arithmetic==='scalar'?1:undefined).bytes+bicubicAxisBound(chroma.sh,height,4096,arithmetic==='scalar'?1:undefined).bytes;}
 const a=descriptor(input)!.family,b=descriptor(output)!.family;
 if(a.startsWith('yuv')&&a!=='yuv444'&&b==='rgb')return inversePlan(source.pixelFormat,destination.pixelFormat,width,height,arithmetic).stateBytes;
 if(a==='rgb'&&b.startsWith('yuv')&&b!=='yuv444'){if(source.pixelFormat==='bgr24'&&width%2===0&&['yuv420p','yuva420p'].includes(destination.pixelFormat))return 0;return chromaStateBytes(input==='pal8'||systematicFormats.includes(input)?width:width%2===0?width/2:width,height,destination.planes[1]!.width,destination.planes[1]!.height);}
 if(!a.startsWith('yuv')||!b.startsWith('yuv'))return 0;
 return chromaStateBytes(source.planes[1]!.width,source.planes[1]!.height,destination.planes[1]!.width,destination.planes[1]!.height);
}
/** Converts visible pixels into one owned tight allocation with unchanged geometry. */
export function convertVideoFrame(frame:VideoFrameData,outputPixelFormat:string,options:PixelConversionOptions):VideoFrameData{if(involvesPackedYuv422(videoStoragePixelFormat(frame.pixelFormat),outputPixelFormat)){try{return convertPackedYuv422Frame(frame,frame.width,frame.height,outputPixelFormat,options);}catch(error){if(error instanceof PackedYuvConversionError)throw new PixelConversionError(error.message);throw error;}}if(involvesHighDepth(frame.pixelFormat,outputPixelFormat)){if(options.arithmetic!==undefined&&!['aarch64','scalar','x86_64'].includes(options.arithmetic))throw new PixelConversionError('Invalid pixel arithmetic profile');try{return convertHighDepthFrame(frame,outputPixelFormat,options);}catch(error){if(error instanceof HighDepthConversionError)throw new PixelConversionError(error.message);throw error;}}validateScalerColors(frame,outputPixelFormat,frame.width,frame.height);if(needsMonoColorMapping(frame,outputPixelFormat))return resizeMappedMonochrome(frame,frame.width,frame.height,{...options,outputPixelFormat});if(canResizeWideRgb(frame.pixelFormat,outputPixelFormat))return resizeWideRgb(frame,frame.width,frame.height,{...options,outputPixelFormat});if(canResizeGray16(frame.pixelFormat,outputPixelFormat))return resizeGray16(frame,frame.width,frame.height,{...options,outputPixelFormat});if(isWideRgb(frame.pixelFormat)&&!isPackedRgb(outputPixelFormat)&&!lowColorFormats.includes(outputPixelFormat as 'rgb8')&&!monochromeOutputFormats.includes(outputPixelFormat as 'monow'))return resizeWideRgb(frame,frame.width,frame.height,{...options,outputPixelFormat});if((frame.pixelFormat==='gray16be'||frame.pixelFormat==='ya16be')&&!isPackedRgb(outputPixelFormat)&&!lowColorFormats.includes(outputPixelFormat as 'rgb8')&&!monochromeOutputFormats.includes(outputPixelFormat as 'monow'))return resizeGray16(frame,frame.width,frame.height,{...options,outputPixelFormat});
 const {maxFrameBytes,signal}=options,arithmetic=options.arithmetic??'aarch64';if(!['aarch64','scalar','x86_64'].includes(arithmetic))throw new PixelConversionError('Invalid pixel arithmetic profile');signal?.throwIfAborted();
 const input=pixelLayout(videoStoragePixelFormat(frame.pixelFormat),frame.width,frame.height),output=pixelLayout(outputPixelFormat,frame.width,frame.height);
 if(!canConvertPixelFormat(input.pixelFormat,output.pixelFormat))throw new PixelConversionError(`Unsupported pixel conversion: ${input.pixelFormat} to ${output.pixelFormat}`);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||input.bytes>maxFrameBytes||output.bytes>maxFrameBytes)throw new PixelConversionError('Pixel conversion frame exceeds allocation limit');
 if(frame.planes.length!==input.planes.length||frame.linesizes.length!==input.planes.length)throw new PixelConversionError('Invalid pixel conversion plane count');
 let resident=0n;
 for(const [index,plane]of input.planes.entries()){
  const data=frame.planes[index],stride=frame.linesizes[index];
  if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||data.length<stride!*(plane.height-1)+plane.rowBytes)throw new PixelConversionError('Invalid pixel conversion plane stride or storage');
  resident+=BigInt(data.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new PixelConversionError('Pixel conversion input planes exceed aggregate frame limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new PixelConversionError('Invalid pixel conversion timestamp time base');
 const stateBytes=legacyPixelConversionStateBytes(input.pixelFormat,output.pixelFormat,frame.width,frame.height,arithmetic),maxStateBytes=options.maxStateBytes??maxFrameBytes;
 if(!Number.isSafeInteger(maxStateBytes)||maxStateBytes<0||stateBytes>maxStateBytes)throw new PixelConversionError('Chroma conversion state exceeds allocation limit');
 const metadata=sourceRangeMetadata(frame.metadata,frame.pixelFormat);
 if(isPackedRgb(output.pixelFormat)){const data=packedRgbNeedsDither(input.pixelFormat,output.pixelFormat)?renderPackedRgb({...frame,metadata},output,(one,src,dst)=>src===dst?null:bicubicAxis(src,dst,one,maxStateBytes,signal,arithmetic==='scalar'?1:undefined),signal,arithmetic,undefined,options.filterThreads):convertPackedRgb(frame,output,signal);return {width:output.width,height:output.height,pixelFormat:output.pixelFormat,planes:[data],linesizes:[output.width*2],pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:convertedColorMetadata(metadata,descriptor(input.pixelFormat)?.family==='rgb'||isWideRgb(input.pixelFormat),true,false,input.pixelFormat!==output.pixelFormat)};}
 if(lowColorFormats.includes(output.pixelFormat as 'rgb8')){validatePixelDitherState(options.ditherState,output.width);let data:Uint8Array;if(input.pixelFormat===output.pixelFormat){data=new Uint8Array(output.bytes);for(const [index,plane]of output.planes.entries())for(let y=0;y<plane.height;y++){signal?.throwIfAborted();data.set(frame.planes[index]!.subarray(y*frame.linesizes[index]!,y*frame.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);}}
 // swscale writes pal8 as bgr8 indices plus the systematic BGR8 palette, so bgr8 input is copied unchanged.
 else if(input.pixelFormat==='bgr8'&&output.pixelFormat==='pal8'){data=new Uint8Array(output.bytes);const plane=output.planes[0]!;for(let y=0;y<plane.height;y++){signal?.throwIfAborted();data.set(frame.planes[0]!.subarray(y*frame.linesizes[0]!,y*frame.linesizes[0]!+plane.rowBytes),plane.offset+y*plane.rowBytes);}writeBgr8Palette(data,output.planes[1]!.offset);}else{const chroma=lowColorGeometry(input.pixelFormat,frame.width,frame.height,output.width),hc=bicubicAxis(chroma.sw,chroma.cw,16384,maxStateBytes,signal,arithmetic==='scalar'?1:undefined),vc=bicubicAxis(chroma.sh,frame.height,4096,maxStateBytes,signal,arithmetic==='scalar'?1:undefined);data=renderLowColor({...frame,pixelFormat:input.pixelFormat,metadata},output,(one,src,dst)=>src===dst?null:one===16384?hc:vc,options.ditherState,signal,arithmetic);}return {width:output.width,height:output.height,pixelFormat:output.pixelFormat,planes:output.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:output.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:convertedColorMetadata(metadata,descriptor(input.pixelFormat)?.family==='rgb'||isWideRgb(input.pixelFormat),true,false,input.pixelFormat!==output.pixelFormat)};}
 if(monochromeOutputFormats.includes(output.pixelFormat as 'monow')){
  const chromaHeight=monochromeChromaHeight(input.pixelFormat,frame.height),vertical=bicubicAxis(chromaHeight,frame.height,4096,maxStateBytes,signal,arithmetic==='scalar'?1:undefined),axis=(one:number,src:number,dst:number)=>{if(src===dst)return null;if(one===4096&&src===chromaHeight&&dst===frame.height)return vertical;throw new PixelConversionError('Unexpected monochrome conversion axis');},data=renderMonochromeOutput({...frame,pixelFormat:input.pixelFormat,metadata},output,axis,signal,arithmetic);
  return {width:output.width,height:output.height,pixelFormat:output.pixelFormat,planes:[data],linesizes:[output.planes[0]!.rowBytes],pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:convertedColorMetadata(metadata,descriptor(input.pixelFormat)?.family==='rgb'||isWideRgb(input.pixelFormat),false,true,input.pixelFormat!==output.pixelFormat)};
 }
 const source=descriptor(input.pixelFormat)!,destination=descriptor(output.pixelFormat)!,coefficients=source.family.startsWith('yuv')&&destination.family==='rgb'?frameInverseCoefficients(metadata):defaultInverseCoefficients;
 const paletteInput=input.pixelFormat==='pal8'||systematicFormats.includes(input.pixelFormat);
 const rgbChroma=descriptor(input.pixelFormat)!.family==='rgb'&&['yuv420','yuv422'].includes(descriptor(output.pixelFormat)!.family),fastBgr=input.pixelFormat==='bgr24'&&frame.width%2===0&&['yuv420p','yuva420p'].includes(output.pixelFormat);
 const inverse=descriptor(input.pixelFormat)!.family.startsWith('yuv')&&input.pixelFormat!=='yuv444p'&&descriptor(output.pixelFormat)!.family==='rgb';
 const resampling=stateBytes>0&&!inverse,sw=rgbChroma?(paletteInput?frame.width:frame.width%2===0?frame.width/2:frame.width):input.planes[1]?.width??0,sh=rgbChroma?frame.height:input.planes[1]?.height??0,dw=output.planes[1]?.width??0,dh=output.planes[1]?.height??0;
 const horizontal=resampling?chromaAxis(sw,dw,16384,signal):null,vertical=resampling?chromaAxis(sh,dh,4096,signal):null,scratch=new Int16Array(vertical?vertical.taps*dw:0);
 const data=new Uint8Array(output.bytes);
 const sourceComponents:Partial<Record<ComponentName,Component>>={};for(const component of source.components)sourceComponents[component.name]=component;
 const monochrome=input.pixelFormat==='monob'||input.pixelFormat==='monow';
 const packedRgb=['bgr555le','bgr555be','bgr565le','bgr565be','bgr444le','bgr444be','rgb555le','rgb565le','rgb444le','rgb555be','rgb565be','rgb444be'].includes(input.pixelFormat),systematic=systematicFormats.includes(input.pixelFormat);
 const systematicOrder=output.pixelFormat==='rgb24'||output.pixelFormat==='rgba'?['R','G','B','A']:output.pixelFormat==='argb'?['A','R','G','B']:output.pixelFormat==='abgr'?['A','B','G','R']:output.pixelFormat==='gbrp'?['G','B','R','A']:['B','G','R','A'];
 const redShift=systematicOrder.indexOf('R')*8,greenShift=systematicOrder.indexOf('G')*8,blueShift=systematicOrder.indexOf('B')*8,alphaShift=systematicOrder.indexOf('A')*8;
 const paletteOffsets={R:2,G:1,B:0,A:3};
 // Palette YUV rounds to eight bits before filtering, unlike packed RGB Q6.
 const paletteYuv=(name:'Y'|'U'|'V',row:number,column:number)=>{const index=systematic?frame.planes[0]![row*frame.linesizes[0]!+column]!:0,r=systematic?systematicChannel(input.pixelFormat,index,'R'):read('R',row,column),g=systematic?systematicChannel(input.pixelFormat,index,'G'):read('G',row,column),b=systematic?systematicChannel(input.pixelFormat,index,'B'):read('B',row,column),sum=name==='Y'?rgbLuma(r,g,b):name==='U'?-4865*r-9528*g+14392*b:14392*r-12061*g-2332*b;return Math.max(0,Math.min(255,Math.floor((sum+16384)/32768)+(name==='Y'?16:128)));};
 const read=(name:ComponentName,row:number,column:number)=>{
 if(systematic){
  if(name==='A'&&destination.family!=='rgb')return 255;
  const index=frame.planes[0]![row*frame.linesizes[0]!+column]!;let r:number,g:number,b:number;
  if(input.pixelFormat==='rgb8'){r=(index>>5)*36;g=((index>>2)&7)*36;b=(index&3)*85;}
  else if(input.pixelFormat==='bgr8'){b=(index>>6)*85;g=((index>>3)&7)*36;r=(index&7)*36;}
  else if(input.pixelFormat==='rgb4_byte'){r=(index>>3)*255;g=((index>>1)&3)*85;b=(index&1)*255;}
  else{b=(index>>3)*255;g=((index>>1)&3)*85;r=(index&1)*255;}
  const word=((r<<redShift)+(g<<greenShift)+(b<<blueShift)+(255<<alphaShift))>>>0;return(word>>>(name==='R'?redShift:name==='G'?greenShift:name==='B'?blueShift:alphaShift))&255;
 }
 if(monochrome)return (((frame.planes[0]![row*frame.linesizes[0]!+(column>>3)]!>>(7-(column&7)))&1)^(input.pixelFormat==='monow'?1:0))*255;
 // Packed 555/565 to interleaved RGB replicates low bits; planar RGB and 444 use left shifts.
 if(packedRgb){
  const at=row*frame.linesizes[0]!+column*2,word=input.pixelFormat.endsWith('be')?256*frame.planes[0]![at]!+frame.planes[0]![at+1]!:frame.planes[0]![at]!+256*frame.planes[0]![at+1]!;
  const bits=(input.pixelFormat.slice(3,6)==='444')?4:(input.pixelFormat.slice(3,6)==='565')&&name==='G'?6:5,offset=name===(input.pixelFormat.startsWith('bgr')?'R':'B')?0:name==='G'?((input.pixelFormat.slice(3,6)==='444')?4:5):(input.pixelFormat.slice(3,6)==='444')?8:(input.pixelFormat.slice(3,6)==='565')?11:10,value=(word>>offset)&((1<<bits)-1);
  return destination.family==='rgb'&&!(input.pixelFormat.slice(3,6)==='444')&&output.pixelFormat!=='gbrp'?(bits===4?value*17:bits===5?(value<<3)|(value>>2):(value<<2)|(value>>4)):value*(1<<(8-bits));
 }
 if(input.pixelFormat==='pal8'){const index=frame.planes[0]![row*frame.linesizes[0]!+column]!;return frame.planes[1]![index*4+paletteOffsets[name as keyof typeof paletteOffsets]]!;}const component=sourceComponents[name]!;return frame.planes[component.plane]![row*frame.linesizes[component.plane]!+column*component.step+component.offset]!;};
 if(paddedFormats.includes(output.pixelFormat)){const zero=output.pixelFormat.startsWith('0')?0:3,sourceZero=paddedFormats.includes(input.pixelFormat)?input.pixelFormat.startsWith('0')?0:3:null;for(let y=0;y<output.height;y++){signal?.throwIfAborted();for(let x=0;x<output.width;x++)data[y*output.planes[0]!.rowBytes+x*4+zero]=sourceZero!==null?frame.planes[0]![y*frame.linesizes[0]!+x*4+sourceZero]!:sourceComponents.A?read('A',y,x):255;}}
 if(inverse){
  renderInverse(inversePlan(input.pixelFormat,output.pixelFormat,frame.width,frame.height,arithmetic),read,sourceComponents.A!==undefined,(row,column,r,g,b,a)=>{
   if(paddedFormats.includes(output.pixelFormat))data[row*output.planes[0]!.rowBytes+column*4+(output.pixelFormat.startsWith('0')?0:3)]=a;
   for(const component of destination.components){const plane=output.planes[component.plane]!;data[plane.offset+row*plane.rowBytes+column*component.step+component.offset]=component.name==='R'?r:component.name==='G'?g:component.name==='B'?b:a;}
  },signal,coefficients);
 }else{
 const yuv=source.family.startsWith('yuv')&&destination.family.startsWith('yuv'),color=source.family!==destination.family&&!yuv;
 for(const component of destination.components){
  const previous=sourceComponents[component.name],plane=output.planes[component.plane]!;
  if((resampling||rgbChroma)&&(component.name==='U'||component.name==='V')){
   const name=component.name,sum=(channel:ComponentName,y:number,next:number,x:number)=>read(channel,y,x)+read(channel,y,x+1)+read(channel,next,x)+read(channel,next,x+1),average=(channel:ComponentName,y:number,next:number,x:number)=>Math.floor(sum(channel,y,next,x)/4);
   const sample=(row:number,column:number)=>{if(!rgbChroma)return read(name,row,column);if(paletteInput)return paletteYuv(name,row,column)*64;const count=frame.width%2===0?2:1,left=column*count,right=Math.min(frame.width-1,left+1);return rgbChromaQ6(name,read('R',row,left)+(count===2?read('R',row,right):0),read('G',row,left)+(count===2?read('G',row,right):0),read('B',row,left)+(count===2?read('B',row,right):0),count);};
   for(let row=0;row<plane.height;row++){signal?.throwIfAborted();
    if(fastBgr){for(let column=0;column<plane.width;column++){if((column&4095)===0)signal?.throwIfAborted();const x=2*column,y=2*row,next=Math.min(frame.height-1,y+1);data[plane.offset+row*plane.rowBytes+column*component.step+component.offset]=arithmetic==='aarch64'&&x<(frame.width&~15)&&y+1<frame.height?Math.floor((name==='U'?-4865*sum('R',y,next,x)-9528*sum('G',y,next,x)+14392*sum('B',y,next,x):14392*sum('R',y,next,x)-12061*sum('G',y,next,x)-2332*sum('B',y,next,x))/131072)+128:rgbToYuvTruncated(name,average('R',y,next,x),average('G',y,next,x),average('B',y,next,x));}}
    else chromaRow(row,plane.width,sample,horizontal,vertical,scratch,(column,value)=>{data[plane.offset+row*plane.rowBytes+column*component.step+component.offset]=value;},signal,rgbChroma);
   }
   continue;
  }
  for(let row=0;row<plane.height;row++){
   signal?.throwIfAborted();const outputOffset=plane.offset+row*plane.rowBytes+component.offset;
   const inputOffset=previous?row*frame.linesizes[previous.plane]!+previous.offset:0;
   for(let column=0;column<plane.width;column++){
    if((column&4095)===0)signal?.throwIfAborted();
    let value:number;
    if(!color||component.name==='A'){value=previous?((input.pixelFormat==='pal8'||monochrome||packedRgb||systematic)?read(component.name,row,column):frame.planes[previous.plane]![inputOffset+column*previous.step]!):255;if((rgbChroma||output.pixelFormat==='ya8'&&source.family==='rgb')&&component.name==='A')value=Math.min(255,value+(value>=128?1:0));}
    else if(source.family==='gray'){const gray=read('Y',row,column);value=destination.family==='rgb'?gray:component.name==='Y'?(monochrome?gray:grayToLimited(gray)):128;}
    else if(destination.family==='gray')value=source.family==='rgb'?(paletteInput?limitedToGray(paletteYuv('Y',row,column)*128):rgbToGray(read('R',row,column),read('G',row,column),read('B',row,column))):metadata.colorRange===2?read('Y',row,column):limitedToGray(read('Y',row,column)*128);
    else if(fastBgr)value=rgbToYuvTruncated(component.name as 'Y',read('R',row,column),read('G',row,column),read('B',row,column));
    else if(source.family==='rgb')value=paletteInput?paletteYuv(component.name as 'Y'|'U'|'V',row,column):rgbToYuv(component.name as 'Y'|'U'|'V',read('R',row,column),read('G',row,column),read('B',row,column));
    else value=yuvToRgb(component.name as 'R'|'G'|'B',read('Y',row,column),read('U',row,column),read('V',row,column),coefficients);
    data[outputOffset+column*component.step]=value;
   }
  }
 }
 }
 return {width:output.width,height:output.height,pixelFormat:output.pixelFormat,planes:output.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:output.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:convertedColorMetadata(metadata,source.family==='rgb',destination.family==='rgb',destination.family==='gray',input.pixelFormat!==output.pixelFormat)};
}
