// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table and format query adapted from pinned FFmpeg libavfilter/vf_tile.c (tile_options, query_formats) and
// libavfilter/drawutils.c ff_draw_supported_pixel_formats. See ../../NOTICE and ../../NOTICE-TILE.
import {padNativePixelFormats} from '../video-pad.js';
import {createTileConverter,initTile,tileClock,tileGeometry,tilePixelFormats} from '../video-tile.js';
import type {TileSettings} from '../video-tile.js';
import {defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions} from './descriptor.js';
import {finishNativeOptions,nativeColorOption,nativeImageSizeOption,nativeIntOption,optionRefusal,scanNativeOptions} from './native-option-values.js';
export type TileStep={readonly name:'tile';readonly settings:TileSettings};
const shorthand=['layout','nb_frames','margin','padding','color','overlap','init_padding'];
/**
 * tile_options in AVOption order (also the positional order): layout AV_OPT_TYPE_IMAGE_SIZE (default 6x5), nb_frames,
 * overlap and init_padding AV_OPT_TYPE_INT (0 to INT_MAX), margin and padding AV_OPT_TYPE_INT (0 to 1024), color
 * AV_OPT_TYPE_COLOR (default black); then init. tile has no timeline: enable= fails with 176.
 */
export function parseTileOptions(args:string|null):TileSettings{
 let columns=6,rows=5,nbFrames=0,margin=0,padding=0,overlap=0,initPadding=0;
 let color:readonly [number,number,number,number]=[0,0,0,255];
 const scan=scanNativeOptions('tile',args,shorthand);
 for(const {name,value}of scan.options){
  switch(name){
   case 'layout':({width:columns,height:rows}=nativeImageSizeOption('tile',name,value));break;
   case 'nb_frames':nbFrames=nativeIntOption('tile',name,value,0,2147483647,0);break;
   case 'margin':margin=nativeIntOption('tile',name,value,0,1024,0);break;
   case 'padding':padding=nativeIntOption('tile',name,value,0,1024,0);break;
   case 'color':color=nativeColorOption('tile',name,value);break;
   case 'overlap':overlap=nativeIntOption('tile',name,value,0,2147483647,0);break;
   default:initPadding=nativeIntOption('tile',name,value,0,2147483647,0);
  }
 }
 finishNativeOptions('tile',scan,false);
 return initTile({columns,rows,nbFrames,margin,padding,color,overlap,initPadding});
}
/**
 * Actor and timed paths of single-input chains only. query_formats negotiates ff_draw_supported_pixel_formats(0); tiles
 * are drawn with pad's ff_draw code, so gray, yuv420p, yuv422p, yuv444p, yuva420p, nv12, rgb24, bgr24, rgba, bgra, argb,
 * abgr and gbrp run and other negotiated formats are refused before output. The output is w*iw plus margins by h*ih plus margins.
 */
export const tileOperator=defineVideoOperator<never,TileStep>({name:'tile',role:'rate',paths:['actor','timed'],chainOnly:true,refusesCommands:true,
 examples:['tile=2x2','tile=layout=3x1:margin=1:padding=1:color=red','tile=2x1:overlap=1:init_padding=1'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:Object.freeze({name:'tile' as const,settings:parseTileOptions(token.options)})}),
 formats:()=>padNativePixelFormats,
 validate:pixelFormat=>{if(!tilePixelFormats.includes(pixelFormat))throw optionRefusal(`tile in pixel format ${pixelFormat} is not implemented`);},
 geometry:(step,[input])=>tileGeometry(step.settings,input!.width,input!.height),
 rateClock:(step,input)=>tileClock(step.settings,input),
 rateConverter<F>(step:TileStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
  const outputClock=tileClock(step.settings,input);
  return Object.assign(createTileConverter<F>(step.settings,options),{outputClock});
 },
 stateful:()=>true});
