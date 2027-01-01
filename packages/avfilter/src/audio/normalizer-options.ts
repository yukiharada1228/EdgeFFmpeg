/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: the option-string rules of
 * libavfilter/avfilter.c (ff_filter_opt_parse) and libavutil/opt.c (write_number, set_string_bool) as used by
 * af_dynaudnorm.c and af_speechnorm.c, and the channel selection of their `channels` option
 * (av_channel_layout_from_string, av_channel_layout_channel_from_index, av_channel_layout_index_from_channel,
 * libavutil/channel_layout.c). See packages/avfilter/NOTICE-DYNAUDNORM and NOTICE-SPEECHNORM.
 */
import {channelIdFromName,defaultChannelLayout,describedChannelLayoutMask,channelLayoutMask} from '@edge-ffmpeg/avutil';
import {AudioFilterError} from './descriptor.js';
import {lrint} from './normalizer-math.js';
export type NormalizerOptionKind = 'int'|'double'|'bool'|'string';
/** One AVOption: its aliases share a field; `names[0]` is the shorthand position holder. */
export interface NormalizerOption {readonly field:string;readonly names:readonly string[];readonly kind:NormalizerOptionKind;readonly min:number;readonly max:number}
/** Plain decimals only: av_strtod would also take expressions, exponents, hex, SI suffixes and named constants. */
const decimal=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
/** ff_filter_opt_parse shorthand (one position per field, in table order, until the first key) and av_opt_set value rules. Later keys win. */
export function parseNormalizerOptions(filter:string,text:string,table:readonly NormalizerOption[]):Record<string,number|string> {
  const values:Record<string,number|string>={};
  if(text===filter)return values;
  if(!text.startsWith(`${filter}=`))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const body=text.slice(filter.length+1);let named=false;
  // An empty argument string sets nothing (`name=` keeps every default).
  if(body==='')return values;
  for(const [index,option]of body.split(':').entries()){
    // av_opt_get_key_value drops one trailing ':' only through the loop condition: an empty last token after ':' is not parsed.
    if(option===''&&index>0&&index===body.split(':').length-1)break;
    const at=option.indexOf('=');
    let key:string;let value:string;
    if(at>=0){key=option.slice(0,at);value=option.slice(at+1);named=true;}
    else{
      if(named||index>=table.length)throw new AudioFilterError(`Unsupported ${filter} option: ${option}`);
      key=table[index]!.names[0]!;value=option;
    }
    if(key==='enable')throw new AudioFilterError(`${filter} timeline enable is not implemented`);
    const entry=table.find(candidate=>candidate.names.includes(key));
    if(!entry)throw new AudioFilterError(`Unsupported ${filter} option: ${key}`);
    values[entry.field]=parseValue(filter,entry,key,value);
  }
  return values;
}
function parseValue(filter:string,entry:NormalizerOption,key:string,value:string):number|string {
  if(entry.kind==='string')return value;
  if(entry.kind==='bool'){
    if(['1','true','y','yes','enable','enabled','on'].includes(value))return 1;
    if(['0','false','n','no','disable','disabled','off'].includes(value))return 0;
    throw new AudioFilterError(`Unsupported ${filter} ${key} value: ${value}`);
  }
  if(!decimal.test(value))throw new AudioFilterError(`Unsupported ${filter} ${key} value: ${value}`);
  const number=Number(value);
  // write_number: the double is range-checked first; an int option then takes llrint of it.
  if(!(number>=entry.min&&number<=entry.max))throw new AudioFilterError(`${filter} ${key} ${value} is out of range [${entry.min} - ${entry.max}]`);
  return entry.kind==='int'?lrint(number):number===0?0:number;
}
/** The `channels` option: 'all', a channel_layout_map name, or '+'-separated standard channel names (membership is all that matters). */
export type NormalizerChannels = 'all'|ReadonlySet<number>;
export function parseNormalizerChannels(filter:string,text:string):NormalizerChannels {
  if(text==='all')return 'all';
  const mask=channelLayoutMask(text);
  if(mask!==null){const set=new Set<number>();for(let id=0;id<64;id++)if(mask>>BigInt(id)&1n)set.add(id);return set;}
  const names=text.split('+'),set=new Set<number>();
  for(const name of names){
    const id=channelIdFromName(name);
    // Native parses masks, '<n>c', '<n>C', ambisonic, USR/AMBI/UNK/UNSD ids and name@label forms too, and silently bypasses every channel for an unparsable string.
    if(id===null)throw new AudioFilterError(`Unsupported ${filter} channels value: ${text}`);
    set.add(id);
  }
  return set;
}
/** AVChannel id at each input index, or null for an unspecified-order layout (av_channel_layout_channel_from_index returns AV_CHAN_NONE). */
export function inputChannelIds(layout:string,channels:number):readonly number[]|null {
  // 'mono'/'stereo'/'unspecified' are the guessed default layouts; '<n> channels' alone is an unguessed (unspecified-order) layout.
  const mask=layout==='unspecified'?defaultChannelLayout(channels)?.mask:layout===`${channels} channels`?undefined:describedChannelLayoutMask(layout)??undefined;
  if(mask===undefined){
    if(layout==='unspecified'||layout===`${channels} channels`)return null;
    throw new AudioFilterError(`Unsupported channel layout: ${layout}`);
  }
  const ids:number[]=[];for(let id=0;id<64;id++)if(mask>>BigInt(id)&1n)ids.push(id);
  if(ids.length!==channels)throw new AudioFilterError(`Channel layout ${layout} does not have ${channels} channels`);
  return ids;
}
/** bypass_channel: the input channel is absent from the selected layout (AV_CHAN_NONE is absent from every layout). */
export function bypassedChannels(selection:NormalizerChannels,layout:string,channels:number):readonly boolean[] {
  const ids=inputChannelIds(layout,channels);
  return Array.from({length:channels},(_,index)=>ids===null||selection!=='all'&&!selection.has(ids[index]!));
}
