// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table, init and format query adapted from pinned FFmpeg libavfilter/vf_stack.c (xstack_options, init,
// query_formats) and libavutil/parseutils.c av_parse_color. See ../../NOTICE, ../../NOTICE-VIDEO-OPS and ../../NOTICE-XSTACK.
import {padNativePixelFormats} from '../video-pad.js';
import {tilePixelFormats} from '../video-tile.js';
import {checkXstackLayout,xstackLayout,xstackVideoFrames} from '../video-xstack.js';
import type {XstackSettings} from '../video-xstack.js';
import {defineVideoOperator} from './descriptor.js';
import {negotiableDescriptors} from './formats.js';
import {finishNativeOptions,nativeBoolOption,nativeColorOption,nativeImageSizeOption,nativeIntOption,nativeOptionError,optionRefusal,scanNativeOptions} from './native-option-values.js';
import {VideoFilterParseError} from './descriptor.js';
export type XstackStep={readonly name:'xstack';readonly shortest:boolean;readonly settings:XstackSettings};
/** The largest input count run here, as for hstack and vstack. */
export const xstackMaxInputs=32;
/**
 * xstack_options in AVOption order (also the positional order): inputs AV_OPT_TYPE_INT (2 to INT_MAX), layout
 * AV_OPT_TYPE_STRING, grid AV_OPT_TYPE_IMAGE_SIZE (columns x rows, 'none' unset), shortest AV_OPT_TYPE_BOOL and fill
 * AV_OPT_TYPE_STRING; then init: fill is enabled when it is not 'none' and av_parse_color accepts it (an invalid colour
 * only disables it), layout and grid exclude each other, two inputs without either are a 2x1 grid, and a grid sets the
 * input count. xstack has no timeline: enable= fails with 176.
 */
export function parseXstackOptions(args:string|null):XstackSettings{
 let inputs=2,layout:string|null=null,grid:{columns:number;rows:number}|null=null,shortest=false,fillText='none';
 const scan=scanNativeOptions('xstack',args,['inputs','layout','grid','shortest','fill']);
 for(const {name,value}of scan.options){
  switch(name){
   case 'inputs':inputs=nativeIntOption('xstack',name,value,2,2147483647,2);break;
   case 'layout':layout=value;break;
   case 'grid':if(value==='none'){grid=null;break;}{const size=nativeImageSizeOption('xstack',name,value);grid={columns:size.width,rows:size.height};}break;
   case 'shortest':shortest=nativeBoolOption('xstack',name,value);break;
   default:fillText=value;
  }
 }
 finishNativeOptions('xstack',scan,false);
 let fill:readonly [number,number,number,number]|null=null;
 if(fillText!=='none'){
  try{fill=nativeColorOption('xstack','fill',fillText);}
  catch(error){if(!(error instanceof VideoFilterParseError)||error.exitCode!==234)throw error;fill=null;}
 }
 if(layout!==null&&grid)throw nativeOptionError('Both layout and grid were specified. Only one is allowed.',234);
 if(layout===null&&!grid){if(inputs===2)grid={columns:2,rows:1};else throw nativeOptionError('No layout or grid specified.',234);}
 if(grid){
  if(grid.columns*grid.rows>xstackMaxInputs)throw optionRefusal(`xstack grids of more than ${xstackMaxInputs} inputs are not implemented`);
  inputs=grid.columns*grid.rows;
  if(inputs<2)throw optionRefusal('xstack grids of one input are not implemented');
 }
 if(inputs>xstackMaxInputs)throw optionRefusal(`xstack with more than ${xstackMaxInputs} inputs is not implemented`);
 return Object.freeze({inputs,layout,grid:grid&&Object.freeze({...grid}),shortest,fill});
}
const PAL=2,BITSTREAM=4;
/** query_formats without fill: ff_formats_pixdesc_filter(0, BITSTREAM | HWACCEL | PAL), in AVPixelFormat order. */
export const xstackPixelFormats:readonly string[]=Object.freeze(negotiableDescriptors.filter(d=>!(d.flags&(PAL|BITSTREAM))).map(d=>d.name));
/**
 * Graph, stream, actor and timed paths, with vf_stack's framesync (every input sync 1, stop before the first frame,
 * repeat or, with shortest, stop after the last) shared with hstack and vstack. With fill, query_formats negotiates
 * ff_draw_supported_pixel_formats(0); with a custom layout the fill is drawn with pad's and tile's ff_draw code and other
 * formats are refused when the output is planned, while a grid (whose draw context config_output never initialises)
 * draws nothing in any format. Layouts with overflowing subsampled rows, overlapping inputs, or uncovered output pixels
 * without fill, are refused.
 */
export const xstackOperator=defineVideoOperator<XstackStep>({name:'xstack',role:'join',paths:['graph','stream','actor','timed'],refusesCommands:true,
 examples:['split,xstack','split,xstack=grid=1x2','split,xstack=inputs=2:layout=0_0|0_h0:fill=red'],
 parse:token=>{const settings=parseXstackOptions(token.options);return {inputs:settings.inputs,outputs:1,configuration:Object.freeze({name:'xstack' as const,shortest:settings.shortest,settings})};},
 formats:step=>step.settings.fill?padNativePixelFormats:xstackPixelFormats,
 geometry:(step,inputs)=>{
  if(step.settings.fill&&!step.settings.grid&&!tilePixelFormats.includes(inputs[0]!.format))throw optionRefusal(`xstack fill in pixel format ${inputs[0]!.format} is not implemented`);
  const layout=xstackLayout(step.settings,inputs);checkXstackLayout(step.settings,layout);return {width:layout.width,height:layout.height};
 },
 combine:(frames,step,options)=>xstackVideoFrames(frames.map(frame=>{if(!frame)throw new Error('xstack inputs are never absent');return frame;}),step.settings,options),
 stateful:()=>true});
