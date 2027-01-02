// SPDX-License-Identifier: LGPL-2.1-or-later
// The nutenc.c AVOptions (syncpoints flags, write_index bool) and the format strict option, parsed as libavutil/opt.c
// set_string_number/set_string_bool do for the accepted forms (pinned FFmpeg 946fcce0). See ../../NOTICE-NUT.
import type {ContainerOption} from '../registry-descriptor.js';
import {containerRefusal} from '../registry-descriptor.js';
import {NUT_BROADCAST,NUT_STABLE_VERSION} from './common.js';
export interface NutOptions {readonly flags:number;readonly writeIndex:boolean;readonly strict:number}
/** The output options the nut muxer declares: its two private options and the strict_std_compliance aliases. */
export const NUT_OPTION_NAMES=Object.freeze(['-syncpoints','-write_index','-f_strict','-strict']);
const INT_MIN=-2147483648,INT_MAX=2147483647,FF_COMPLIANCE_EXPERIMENTAL=-2;
const syncpointConstants:Readonly<Record<string,number>>={default:0,none:2,timestamped:1};
// av_expr constants of set_string_number's table after the unit constants, and libavutil/eval.c's own constants.
const exprConstants:Readonly<Record<string,number>>={max:INT_MAX,min:INT_MIN,all:-1};
const exprBuiltins=new Set(['E','PI','PHI','QP2LAMBDA']);
const parseFailure=(name:string,value:string)=>containerRefusal(`Unable to parse "${name}" option value "${value}"`,234);
/** AV_OPT_TYPE_FLAGS parsing: [+-]token runs where a token is a unit constant, an av_expr constant or a decimal integer. */
export function parseSyncpoints(value:string):number{
  let result=0,rest=value;
  for(;;){
    let cmd='';
    if(rest.startsWith('+')||rest.startsWith('-')){cmd=rest[0]!;rest=rest.slice(1);}
    const length=rest.search(/[+-]/),token=length<0?rest:rest.slice(0,length);
    if(!token)throw containerRefusal(`NUT syncpoints value "${value}" is not implemented`);
    let number:number;
    if(Object.hasOwn(syncpointConstants,token))number=syncpointConstants[token]!;
    else if(Object.hasOwn(exprConstants,token))number=exprConstants[token]!;
    else if(/^\d+$/.test(token)){
      // Native converts through a double and write_number; values past INT_MAX are not mirrored.
      if(BigInt(token)>BigInt(INT_MAX))throw containerRefusal(`NUT syncpoints value "${value}" beyond INT_MAX is not implemented`);
      number=Number(token);
    }else if(/^[A-Za-z_][A-Za-z0-9_]*$/.test(token)&&!exprBuiltins.has(token))throw parseFailure('syncpoints',value);
    else throw containerRefusal(`NUT syncpoints expression "${value}" is not implemented`);
    result=cmd==='+'?(result|number):cmd==='-'?(result&~number):number;
    rest=rest.slice(token.length);
    if(!rest)return result;
  }
}
/** set_string_bool: the true/false names (case-insensitive), else a whole decimal integer in [0, 1]. */
export function parseWriteIndex(value:string):boolean{
  const lower=value.toLowerCase();
  if(['true','y','yes','enable','enabled','on'].includes(lower))return true;
  if(['false','n','no','disable','disabled','off'].includes(lower))return false;
  if(/^\s*[+-]?\d+$/.test(value)){const number=BigInt(value.trim());if(number===0n||number===1n)return number===1n;}
  throw containerRefusal(`Unable to parse "write_index" option value "${value}" as boolean`,234);
}
const strictConstants:Readonly<Record<string,number>>={very:2,strict:1,normal:0,unofficial:-1,experimental:-2};
function parseStrict(name:string,value:string):number{
  if(Object.hasOwn(strictConstants,value))return strictConstants[value]!;
  if(/^-?\d+$/.test(value)&&BigInt(value)>=BigInt(INT_MIN)&&BigInt(value)<=BigInt(INT_MAX))return Number(value);
  throw containerRefusal(`NUT ${name} value "${value}" is not implemented`);
}
/** Parses the nut output options in command order (the last of each wins) and applies nut_write_header's version check. */
export function parseNutOptions(options:readonly ContainerOption[]):NutOptions{
  let flags=0,writeIndex=true,strict=0;
  for(const {name,value} of options){
    if(value===null)throw containerRefusal(`Missing argument for option ${name}`);
    if(name==='-syncpoints')flags=parseSyncpoints(value);
    else if(name==='-write_index')writeIndex=parseWriteIndex(value);
    else if(name==='-f_strict'||name==='-strict')strict=parseStrict(name.slice(1),value);
    else throw containerRefusal(`Unsupported output option: ${name}`);
  }
  const version=Math.max(NUT_STABLE_VERSION,3+(flags?1:0));
  if(version>3&&strict>FF_COMPLIANCE_EXPERIMENTAL)throw containerRefusal(`The additional syncpoint modes require version ${version}, that is currently not finalized, please set -f_strict experimental in order to enable it.`,88);
  if(flags<0)throw containerRefusal('Negative NUT syncpoints flags are not implemented');
  if(flags&NUT_BROADCAST)throw containerRefusal('NUT timestamped (broadcast) syncpoints are not implemented: they record the wallclock');
  return Object.freeze({flags,writeIndex,strict});
}
