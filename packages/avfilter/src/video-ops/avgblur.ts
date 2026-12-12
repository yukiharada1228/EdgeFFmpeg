// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_avgblur.c. See ../../NOTICE-AVGBLUR.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {filterIntegerOption} from '../activation/integer-option.js';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions} from './descriptor.js';
import {executableFormat} from './formats.js';
export type AvgblurStep={readonly name:'avgblur';readonly sizeX:number;readonly planes:number;readonly sizeY:number};
/** The pinned pix_fmts in declared order (native-endian names): planar YUV, YUVA, GBR(A)P and gray at every depth. A negotiated
 * format outside the executable table is refused at plan time. */
export const avgblurPixelFormats:readonly string[]=Object.freeze('yuva444p yuv444p yuv440p yuvj444p yuvj440p yuva422p yuv422p yuva420p yuv420p yuvj422p yuvj420p yuvj411p yuv411p yuv410p yuv420p9le yuv422p9le yuv444p9le yuv420p10le yuv422p10le yuv444p10le yuv420p12le yuv422p12le yuv444p12le yuv440p12le yuv420p14le yuv422p14le yuv444p14le yuv420p16le yuv422p16le yuv444p16le yuva420p9le yuva422p9le yuva444p9le yuva420p10le yuva422p10le yuva444p10le yuva422p12le yuva444p12le yuva420p16le yuva422p16le yuva444p16le gbrp gbrp9le gbrp10le gbrp12le gbrp14le gbrp16le gbrap gbrap10le gbrap12le gbrap16le gray gray9le gray10le gray12le gray14le gray16le'.split(' '));
/** The eight-bit members with frame storage here. */
const executable:readonly string[]=Object.freeze(avgblurPixelFormats.filter(executableFormat));
const ranges={sizeX:{min:1,max:1024,defaultValue:1},planes:{min:0,max:15,defaultValue:15},sizeY:{min:0,max:1024,defaultValue:0}} as const;
/** AV_OPT_TYPE_INT options applied in declaration order, which is also the shorthand order. */
export function parseAvgblurOptions(options:string|null):AvgblurStep{
 const values={sizeX:1,planes:15,sizeY:0};
 for(const option of filterOptions(options,['sizeX','planes','sizeY'])){
  if(option.key==='sizeX'||option.key==='planes'||option.key==='sizeY'){
   try{values[option.key]=filterIntegerOption(option.value,ranges[option.key]);}catch(error){throw new VideoFilterParseError(`Invalid avgblur ${option.key}: ${(error as Error).message}`);}
  }else if(option.key==='enable')throw new VideoFilterParseError('Avgblur timeline expressions are not implemented');
  else throw new VideoFilterParseError('Unsupported avgblur option');
 }
 return Object.freeze({name:'avgblur',...values});
}
/** config_input's chroma-dimension radius clamp on the negotiated shape, then filter_slow8's column-sum box blur.
 * LUT_DIV and SLOW_DIV both yield floor(sum/area), so the single path covers lut8 and slow8. Owned tight planes. */
export function avgblurVideoFrame(frame:VideoFrameData,step:AvgblurStep,options:VideoFrameOptions):VideoFrameData{
 const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
 const {sizeX,planes,sizeY}=step;
 if(!Number.isInteger(sizeX)||!Number.isInteger(planes)||!Number.isInteger(sizeY)||sizeX<1||sizeX>1024||planes<0||planes>15||sizeY<0||sizeY>1024)throw new Error('Invalid avgblur settings');
 const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height);if(!executable.includes(layout.pixelFormat))throw new Error('Avgblur pixel format is not supported');
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Avgblur frame exceeds allocation limit');
 if(frame.planes.length!==layout.planes.length||frame.linesizes.length!==layout.planes.length)throw new Error('Invalid avgblur plane count');
 let resident=0n;
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index],stride=frame.linesizes[index];
  if(!(input instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride!<plane.rowBytes||stride!>2147483647||BigInt(input.length)<BigInt(stride!)*BigInt(plane.height-1)+BigInt(plane.rowBytes))throw new Error('Invalid avgblur plane stride or storage');
  resident+=BigInt(input.length);
 }
 if(resident>BigInt(maxFrameBytes))throw new Error('Avgblur input plane storage exceeds allocation limit');
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid avgblur timestamp time base');
 // config_input: radiusV defaults to radius before both clamp to half the chroma plane (plane 1, or plane 0 for gray).
 const chroma=layout.planes.length>1?layout.planes[1]!:layout.planes[0]!;
 const radius=Math.min(Math.floor(chroma.width/2),sizeX),radiusV=Math.min(Math.floor(chroma.height/2),sizeY<=0?sizeX:sizeY);
 const area=(2*radiusV+1)*(2*radius+1),maxWidth=Math.max(...layout.planes.map(plane=>plane.width)),colSum=new Int32Array(maxWidth+2*radius+2);
 const data=new Uint8Array(layout.bytes);
 for(const [index,plane]of layout.planes.entries()){
  const input=frame.planes[index]!,stride=frame.linesizes[index]!,masked=(planes>>index&1)===1;
  const targetRow=(y:number)=>plane.offset+y*plane.rowBytes;
  if(!masked){for(let y=0;y<plane.height;y++){signal?.throwIfAborted();data.set(input.subarray(y*stride,y*stride+plane.rowBytes),targetRow(y));}continue;}
  const output=data.subarray(plane.offset,plane.offset+plane.bytes),sizeW=radius,sizeH=radiusV;
  // Initial column sums: the vertical window of row 0 is rows 0..sizeH plus sizeH replicated top-edge samples.
  for(let x=-sizeW;x<0;x++){let sum=input[0]!*sizeH;for(let y=0;y<=sizeH;y++)sum+=input[y*stride]!;colSum[x+sizeW]=sum;}
  for(let x=0;x<plane.width;x++){let sum=input[x]!*sizeH;for(let y=0;y<=sizeH;y++)sum+=input[x+y*stride]!;colSum[x+sizeW]=sum;}
  for(let x=plane.width;x<plane.width+sizeW;x++){let sum=input[plane.width-1]!*sizeH;for(let y=0;y<=sizeH;y++)sum+=input[plane.width-1+y*stride]!;colSum[x+sizeW]=sum;}
  let sum=0;for(let x=-sizeW;x<=sizeW;x++)sum+=colSum[x+sizeW]!;
  for(let x=0;x<plane.width;x++){if(x>0)sum+=colSum[x+2*sizeW]!-colSum[x-1]!;output[x]=Math.floor(sum/area);}
  for(let y=1;y<plane.height;y++){
   signal?.throwIfAborted();
   const syp=Math.min(sizeH,plane.height-y-1)*stride,syn=Math.min(y,sizeH+1)*stride,row=y*stride;
   for(let x=-sizeW;x<0;x++)colSum[x+sizeW]=colSum[x+sizeW]!+input[row+syp]!-input[row-syn]!;
   for(let x=0;x<plane.width;x++)colSum[x+sizeW]=colSum[x+sizeW]!+input[row+syp+x]!-input[row-syn+x]!;
   for(let x=plane.width;x<plane.width+sizeW;x++)colSum[x+sizeW]=colSum[x+sizeW]!+input[row+syp+plane.width-1]!-input[row-syn+plane.width-1]!;
   sum=0;for(let x=-sizeW;x<=sizeW;x++)sum+=colSum[x+sizeW]!;
   const target=y*plane.rowBytes;output[target]=Math.floor(sum/area);
   for(let x=1;x<plane.width;x++){sum+=colSum[x+2*sizeW]!-colSum[x-1]!;output[target+x]=Math.floor(sum/area);}
  }
 }
 return {width:frame.width,height:frame.height,pixelFormat:layout.pixelFormat,planes:layout.planes.map(plane=>data.subarray(plane.offset,plane.offset+plane.bytes)),linesizes:layout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},metadata:{...frame.metadata}};
}
/** enable= and runtime commands are refused: the descriptor sets neither timeline nor geometryCommands. */
export const avgblurOperator=defineVideoOperator<AvgblurStep>({name:'avgblur',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['avgblur','avgblur=sizeX=3','avgblur=5:7:2','avgblur=sizeX=2:sizeY=4,negate'],
 parse:(token:FilterToken)=>singlePad(parseAvgblurOptions(token.options)),
 formats:()=>avgblurPixelFormats,
 frame:(frame,step,options)=>avgblurVideoFrame(frame,step,options)});
