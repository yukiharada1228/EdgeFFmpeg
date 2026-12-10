// SPDX-License-Identifier: LGPL-2.1-or-later
// Option table adapted from pinned FFmpeg libavfilter/vf_pad.c (pad_options), the AV_OPT_TYPE_COLOR, INT and RATIONAL
// rules of libavutil/opt.c and libavutil/parseutils.c av_parse_color. See ../../NOTICE and ../../NOTICE-PAD.
import {parseFillbordersColor} from '../video-fillborders.js';
import {scanTrimOptions} from '../trim-options.js';
import {checkPadExpressions,configurePad,padNativePixelFormats,padPixelFormats,padVideoFrame} from '../video-pad.js';
import type {VideoPadGeometry,VideoPadSettings} from '../video-pad.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
/** Parsed options; geometry is filled in by negotiation (config_input) and is required by frame. */
export type PadStep={readonly name:'pad';readonly settings:VideoPadSettings;readonly geometry?:VideoPadGeometry};
type Field='width'|'height'|'x'|'y'|'color'|'eval'|'aspect';
/** pad_options in AVOption order; aliases share a field, so the shorthand order is width, height, x, y, color, eval, aspect. */
const options:readonly (readonly [string,Field])[]=[['width','width'],['w','width'],['height','height'],['h','height'],['x','x'],['y','y'],['color','color'],['eval','eval'],['aspect','aspect']];
const shorthand=options.filter(([,field],index)=>index===0||options[index-1]![1]!==field).map(([name])=>name);
const generic=['enable','threads','thread_type','extra_hw_frames'];
// Native statuses: EINVAL 234, ERANGE 222, AVERROR_OPTION_NOT_FOUND 8. Refusals exit 1.
const native=(message:string,exitCode:number)=>new VideoFilterParseError(message,exitCode,'invalid-arguments');
const refusal=(message:string)=>new VideoFilterParseError(message,1,'unsupported-filter');
const applying=(name:string,reason:string)=>`Error applying option '${name}' to filter 'pad': ${reason}`;
const invalid=(name:string)=>native(applying(name,'Invalid argument'),234);
const range=(name:string)=>native(applying(name,'Result too large'),222);
/** av_parse_color on the fillborders subset for an AV_OPT_TYPE_COLOR option of filter. Malformed hex strings and alpha values
 * Native rejects keep its status (EINVAL); names other than black and random are refused. */
export function filterColorOption(filter:string,name:string,text:string):readonly [number,number,number,number]{
 const invalid=(name:string)=>native(`Error applying option '${name}' to filter '${filter}': Invalid argument`,234);
 try{return parseFillbordersColor(text);}catch{/* classified below */}
 const at=text.indexOf('@'),prefix=text.startsWith('#')?1:text.startsWith('0x')?2:0,body=(at<0?text:text.slice(0,at)).slice(prefix),alpha=at<0?null:text.slice(at+1);
 if(prefix&&!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(body)&&!/^(random|bikeshed)$/i.test(body))throw invalid(name);
 if(alpha!==null&&(body==='black'||/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(body))&&/^[+-]?(\d+\.?\d*|\.\d+)$/.test(alpha)&&(Number(alpha)<0||Number(alpha)>1))throw invalid(name);
 throw refusal(`Only black, 0xRRGGBB[AA] and #RRGGBB[AA] ${filter} colors with an optional @alpha are implemented`);
}
const color=(name:string,text:string)=>filterColorOption('pad',name,text);
/** AV_OPT_TYPE_RATIONAL from integer literals: N/D through sscanf, N through the expression path; negative literals are out of range. */
function aspect(name:string,text:string):{readonly num:number;readonly den:number}{
 const fraction=/^([+-]?\d+)\/([+-]?\d+)$/.exec(text),integer=/^[+-]?\d+$/.test(text);
 if(fraction){
  const num=Number(fraction[1]),den=Number(fraction[2]);if(Math.abs(num)>2147483647||Math.abs(den)>2147483647)throw refusal('pad aspect terms beyond 32 bits are not implemented');
  if(den>0&&num>=0)return {num,den};
  // write_number refuses the sscanf pair, so the text is evaluated: 0/0 is NaN (EINVAL), x/0 is infinite and negative quotients are out of range.
  const value=num/den;if(Number.isNaN(value))throw invalid(name);if(value<0||value===Infinity)throw range(name);
  if(Number.isInteger(value))return {num:value===0?0:value,den:1};
  throw refusal('Only integer and N/D pad aspect values are implemented');
 }
 if(integer){const value=Number(text);if(value<0)throw range(name);if(value>2147483647)throw refusal('pad aspect values beyond 32 bits are not implemented');return {num:value,den:1};}
 if(/^[A-Za-z_]\w*$/.test(text)&&!['default','max','min','none','all','E','PI','PHI','QP2LAMBDA'].includes(text))throw invalid(name);
 throw refusal('Only integer and N/D pad aspect values are implemented');
}
/** ff_filter_opt_parse syntax first (syntax errors win), then each option in order, later values overriding earlier ones. */
export function parsePadOptions(args:string|null):VideoPadSettings{
 let width='iw',height='ih',x='0',y='0',fill:readonly [number,number,number,number]=[0,0,0,255],ratio={num:0,den:1};
 if(args!==null){
  // The graph parser has already removed one quoting level; a second level would need av_get_token again.
  if(/['\\]/.test(args))throw refusal('Quoted or escaped pad options are not implemented');
  for(const {name,value}of scanTrimOptions(args,shorthand,{noName:rest=>native(`No option name near '${rest}'`,234)})){
   const option=options.find(([candidate])=>candidate===name);
   if(!option){if(generic.includes(name))throw refusal(`pad generic option ${name} is not implemented`);throw native(applying(name,'Option not found'),8);}
   switch(option[1]){
    case 'width':width=value;break;
    case 'height':height=value;break;
    case 'x':x=value;break;
    case 'y':y=value;break;
    case 'color':fill=color(name,value);break;
    case 'aspect':ratio=aspect(name,value);break;
    case 'eval':
     // The INT range check compares -0.0 against min 0, so signed zeros are init.
     if(value==='init'||/^[+-]?0+$/.test(value))break;
     if(value==='frame'||/^[+]?0*1$/.test(value))throw refusal('pad eval=frame is not implemented');
     if(/^[+-]?\d+$/.test(value))throw range(name);
     throw refusal('Only init and frame pad eval values are implemented');
   }
  }
 }
 const settings=Object.freeze({width,height,x,y,color:Object.freeze([...fill]) as unknown as readonly [number,number,number,number],aspect:Object.freeze({...ratio})});
 checkPadExpressions(settings,'linux-x64');
 return settings;
}
/** Nodes that hand pad the frame they received (fps a reference to it); a frame reaching pad only through them is the decoder's own buffer, which pad copies. */
const forwarding=new Set(['null','setsar','setdar','setpts','trim','select','fps','format','#ptsfloor']);
/**
 * Actor and timed paths of single-input chains only. The frame is copied as filter_frame does when frame_needs_copy is set.
 * Native pads in place instead when the upstream filter allocated the frame; the two differ only in the last row of an
 * odd-height input under vertical subsampling, so that case is accepted only when the frame comes from the decoder.
 */
export const padOperator=defineVideoOperator<never,PadStep>({name:'pad',role:'frame',paths:['actor','timed'],chainOnly:true,
 examples:['pad=10:12:1:2','pad=w=iw+4:h=ih:x=-1:y=-1:color=0x4080c0','pad=12:8:(ow-iw)/2:(oh-ih)/2:#ff8000@0.5,hflip'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:Object.freeze({name:'pad' as const,settings:parsePadOptions(token.options)})}),
 formats:()=>padNativePixelFormats,
 validate:(pixelFormat)=>{if(!padPixelFormats.includes(pixelFormat))throw refusal(`pad pixel format ${pixelFormat} is not implemented`);},
 timedGeometry(step,{input,numericProfile,upstream}){
  const geometry=configurePad(step.settings,input,numericProfile);
  if(geometry.inHeight!==input.height&&upstream.find(name=>!forwarding.has(name))!=='source')throw refusal('pad of odd-height vertically subsampled frames from a filter is not implemented');
  return {width:geometry.width,height:geometry.height,sampleAspectRatio:input.sampleAspectRatio,step:Object.freeze({...step,geometry})};
 },
 frame(frame,step,options){if(!step.geometry)throw new Error('Pad frame needs a configured input link');return padVideoFrame(frame,step.geometry,options);}});
