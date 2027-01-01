/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Native-order channel layout helpers after FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8)
 * libavutil/channel_layout.c: av_channel_layout_default, av_channel_layout_channel_from_index,
 * av_channel_layout_index_from_channel and the native subset of av_channel_layout_from_string.
 * See packages/avfilter/NOTICE-AUDIO-GRAPH.
 */
import {channelIdFromName,channelLayoutMaskFromName,channelLayoutName,defaultChannelLayout} from '@edge-ffmpeg/avutil';
import {AudioGraphError} from './frame.js';
/** A link layout: a native-order mask, or null for AV_CHANNEL_ORDER_UNSPEC with `channels` channels. */
export interface GraphLayout {readonly channels:number;readonly mask:bigint|null}
export function popcount(mask:bigint):number{let count=0;for(let rest=mask;rest>0n;rest>>=1n)count+=Number(rest&1n);return count;}
/** av_channel_layout_default: the default native layout, or UNSPEC when the count has none. */
export function defaultGraphLayout(channels:number):GraphLayout{const layout=defaultChannelLayout(channels);return Object.freeze({channels,mask:layout?layout.mask:null});}
export function maskLayout(mask:bigint):GraphLayout{return Object.freeze({channels:popcount(mask),mask});}
/** av_channel_layout_channel_from_index: the AVChannel id, or null (AV_CHAN_NONE) for UNSPEC or out of range. */
export function channelAt(layout:GraphLayout,index:number):number|null{
  if(layout.mask===null||index<0||index>=layout.channels)return null;
  let seen=0;for(let id=0;id<64;id++)if(layout.mask>>BigInt(id)&1n){if(seen===index)return id;seen++;}
  return null;
}
/** av_channel_layout_index_from_channel: -1 when absent. */
export function indexOfChannel(layout:GraphLayout,id:number):number{
  if(layout.mask===null||id<0||id>=64||!(layout.mask>>BigInt(id)&1n))return -1;
  return popcount(layout.mask&((1n<<BigInt(id))-1n));
}
export const sameLayout=(a:GraphLayout,b:GraphLayout)=>a.channels===b.channels&&a.mask===b.mask;
/** av_channel_layout_describe for native and UNSPEC layouts. */
export function describeLayout(layout:GraphLayout):string{return layout.mask===null?`${layout.channels} channels`:channelLayoutName(layout.mask);}
/** av_channel_from_string restricted to named channels. */
export function parseChannelName(text:string,what:string):number{
  const id=channelIdFromName(text);
  if(id===null){if(/^(?:USR|AMBI)\d|^UNK$|^UNSD$/.test(text))throw new AudioGraphError(`Custom and ambisonic channel names are not implemented: ${what}`);throw new AudioGraphError(`Invalid channel name '${text}': ${what}`);}
  return id;
}
/**
 * av_channel_layout_from_string for native results: a channel_layout_map name, a '+' list that retypes to native
 * order, a nonzero mask or '<n>c'. Custom orders, ambisonic layouts and unordered counts are refused as unimplemented.
 */
export function parseGraphLayout(text:string,what:string):GraphLayout{
  const named=channelLayoutMaskFromName(text);if(named!==null)return maskLayout(named);
  if(/^ambisonic /.test(text)||/@/.test(text))throw new AudioGraphError(`Ambisonic and labelled channel layouts are not implemented: ${what}`);
  if(/^\d+ channels \(/.test(text)||text.includes('+')||channelIdFromName(text)!==null){
    const list=/^(\d+) channels \((.*)\)$/.exec(text),names=(list?list[2]!:text).split('+'),channelIds=names.map(name=>parseChannelName(name,what));
    if(list&&Number(list[1])!==channelIds.length)throw new AudioGraphError(`Invalid channel layout '${text}': ${what}`);
    for(let index=1;index<channelIds.length;index++)if(channelIds[index]!<=channelIds[index-1]!)throw new AudioGraphError(`Custom-order channel layouts are not implemented: ${what}`);
    return maskLayout(channelIds.reduce((mask,id)=>mask|1n<<BigInt(id),0n));
  }
  if(/^(?:0[xX][0-9a-fA-F]+|[1-9]\d*)$/.test(text)){const mask=BigInt(text);if(mask>0n&&mask<1n<<64n)return maskLayout(mask);}
  const count=/^([1-9]\d{0,2})c$/.exec(text);
  if(count){const layout=defaultGraphLayout(Number(count[1]));if(layout.mask!==null)return layout;}
  if(/^[1-9]\d*(?:C| channels)$/.test(text))throw new AudioGraphError(`Unordered channel layouts are not implemented: ${what}`);
  throw new AudioGraphError(`Invalid channel layout '${text}': ${what}`);
}
