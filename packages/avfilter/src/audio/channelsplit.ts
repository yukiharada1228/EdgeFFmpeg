/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_channelsplit.c
 * (channelsplit_options, init, query_formats, filter_frame and activate). See packages/avfilter/NOTICE-CHANNELSPLIT.
 */
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioConversionOptions,AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {channelLayoutName,channelNameOf,parseChannelLayout,ChannelLayoutUnsupportedError} from '@edge-ffmpeg/avutil';
import type {AudioFrameData,ParsedChannelLayout} from '@edge-ffmpeg/avutil';
import {filterOptions} from '../video-syntax.js';
import {AudioFilterError} from './descriptor.js';
/** A channelsplit refusal. `status` is native's exit status where native fails too (234 for init and parse errors, 8 for an unknown option);
 * null where native accepts the graph but this port does not implement it (implicit remixing, s64p, unmodelled layouts).
 */
export class ChannelSplitError extends AudioFilterError {
 constructor(message:string,readonly status:number|null=null){super(message);}
}
/** The channel_layout option: a native-order mask (the only order an input stream carries here). */
export interface ChannelSplitLayout {readonly channels:number;readonly mask:bigint;readonly name:string}
/** One output pad: its native pad name (av_channel_name), the channel id, the input plane it carries, and its mono output layout. */
export interface ChannelSplitOutput {readonly pad:string;readonly channel:number;readonly source:number;readonly mask:bigint;readonly layout:string}
export interface ChannelSplitStep {readonly name:'channelsplit';readonly layout:ChannelSplitLayout;readonly outputs:readonly ChannelSplitOutput[]}
/** The input stream facts query_formats constrains: channel count, native mask (null for an unknown layout) and sample format. */
export interface ChannelSplitInput {readonly channels:number;readonly mask:bigint|null;readonly sampleFormat:string}
const popcount=(mask:bigint)=>{let count=0;for(let rest=mask;rest>0n;rest>>=1n)count+=Number(rest&1n);return count;};
/** Channel ids of a native mask in index order (av_channel_layout_channel_from_index). */
const maskChannels=(mask:bigint)=>{const ids:number[]=[];for(let id=0;id<64;id++)if(mask>>BigInt(id)&1n)ids.push(id);return ids;};
/** av_channel_layout_describe. */
const describe=(layout:ParsedChannelLayout)=>layout.order==='native'?channelLayoutName(layout.mask):layout.order==='unspec'?`${layout.channels} channels`:`${layout.channels} channels (${layout.ids.map(id=>channelNameOf(id)).join('+')})`;
function parseLayout(value:string,what:'channel_layout'|'channels'):ParsedChannelLayout|null{
 try{return parseChannelLayout(value);}
 catch(error){if(error instanceof ChannelLayoutUnsupportedError)throw new ChannelSplitError(`Unsupported channelsplit ${what}: ${value}`);throw error;}
}
/** Every channel id must have a native name: USR ids would name pads USR<n>, which is not modelled. */
function named(ids:readonly number[],what:string,value:string):void{if(ids.some(id=>channelNameOf(id)===undefined))throw new ChannelSplitError(`Unsupported channelsplit ${what}: ${value}`);}
/**
 * channelsplit options (channel_layout, default stereo; channels, default all) and init. `options` is the text after '=' (null without it).
 * Options apply in order as av_opt_set does, so an unknown option or an unparsable channel_layout fails before init checks the channels.
 */
export function parseChannelSplit(options:string|null):ChannelSplitStep{
 let layoutText='stereo',channelsText='all';
 let layout:ParsedChannelLayout=parseChannelLayout('stereo')!;
 let entries:ReturnType<typeof filterOptions>;
 try{entries=filterOptions(options,['channel_layout','channels'],rest=>new ChannelSplitError(`No option name near '${rest}'`,234));}
 catch(error){if(error instanceof ChannelSplitError)throw error;throw new ChannelSplitError(error instanceof Error?error.message:String(error),234);}
 for(const {key,value} of entries){
  if(key==='channel_layout'){
   const parsed=parseLayout(value,'channel_layout');
   if(parsed===null)throw new ChannelSplitError(`Unable to parse "channel_layout" option value "${value}" as channel layout`,234);
   layout=parsed;layoutText=value;
  }else if(key==='channels')channelsText=value;
  else throw new ChannelSplitError(`Error applying option '${key}' to filter 'channelsplit': Option not found`,8);
 }
 // init: 'all' copies channel_layout, anything else is av_channel_layout_from_string.
 const all=channelsText==='all';
 const channels=all?layout:parseLayout(channelsText,'channels');
 if(channels===null)throw new ChannelSplitError(`Error initializing filters: channelsplit channels "${channelsText}" is not a channel layout`,234);
 // An unordered channels value names AV_CHAN_NONE; no channel has an index in an unordered channel_layout.
 if(channels.order==='unspec'&&!all)throw new ChannelSplitError(`Channel name 'NONE' not present in channel layout '${describe(layout)}'.`,234);
 const ids=channels.order==='native'?maskChannels(channels.mask):channels.order==='custom'?channels.ids:[];
 if(!all)named(ids,'channels',channelsText);
 if(!all&&layout.order==='unspec')throw new ChannelSplitError(`Channel name '${channelNameOf(ids[0]!)}' not present in channel layout '${describe(layout)}'.`,234);
 if(layout.order!=='native')throw new ChannelSplitError(`Unsupported channelsplit channel_layout: ${layoutText}`);
 named(maskChannels(layout.mask),'channel_layout',layoutText);
 const present=maskChannels(layout.mask);
 const outputs=ids.map((channel,index)=>{
  const pad=channelNameOf(channel)!,source=all?index:present.indexOf(channel);
  if(source<0)throw new ChannelSplitError(`Channel name '${pad}' not present in channel layout '${describe(layout)}'.`,234);
  const mask=1n<<BigInt(channel);
  return Object.freeze({pad,channel,source,mask,layout:channelLayoutName(mask)});
 });
 if(outputs.length>32)throw new ChannelSplitError('channelsplit supports at most 32 outputs');
 return Object.freeze({name:'channelsplit',layout:Object.freeze({channels:popcount(layout.mask),mask:layout.mask,name:channelLayoutName(layout.mask)}),outputs:Object.freeze(outputs)});
}
const planar:Readonly<Record<string,AudioSampleFormat>>={u8:'u8p',s16:'s16p',s32:'s32p',flt:'fltp',u8p:'u8p',s16p:'s16p',s32p:'s32p',fltp:'fltp',dblp:'dblp'};
/**
 * query_formats: the input link carries exactly channel_layout and a format from ff_planar_sample_fmts(). Returns the working planar format.
 * Native would convert any other input layout implicitly (remix), so a different known layout is refused; an unknown layout of the same
 * channel count is accepted unconverted, as native merges it. Packed double negotiates s64p natively, which is refused.
 */
export function channelSplitFormat(step:ChannelSplitStep,input:ChannelSplitInput):AudioSampleFormat{
 if(input.mask===null?input.channels!==step.layout.channels:input.mask!==step.layout.mask){
  const name=input.mask===null?`${input.channels} channels`:channelLayoutName(input.mask);
  throw new ChannelSplitError(`channelsplit channel_layout ${step.layout.name} differs from input layout ${name}, which is not implemented`);
 }
 if(input.sampleFormat==='dbl')throw new ChannelSplitError('channelsplit with dbl input negotiates s64p, which is not implemented');
 const format=planar[input.sampleFormat];
 if(format===undefined)throw new ChannelSplitError(`Unsupported channelsplit input sample format: ${input.sampleFormat}`);
 return format;
}
/**
 * filter_frame for every output: each output frame carries one input plane in the working planar format, the output's mono layout and the
 * input timestamp. Native aliases the input buffer; a plane selected twice is copied here so no two output frames share storage.
 */
export function splitAudioFrame(step:ChannelSplitStep,frame:AudioFrameData,options:AudioConversionOptions):AudioFrameData[]{
 options.signal?.throwIfAborted();
 if(frame.channels!==step.layout.channels)throw new ChannelSplitError(`channelsplit expects ${step.layout.channels} channels, got ${frame.channels}`);
 const format=planar[frame.sampleFormat];
 if(format===undefined)throw new ChannelSplitError(frame.sampleFormat==='dbl'?'channelsplit with dbl input negotiates s64p, which is not implemented':`Unsupported channelsplit input sample format: ${frame.sampleFormat}`);
 const working=convertAudioFrame(frame,format,options),taken=new Set<number>();
 return step.outputs.map(output=>{
  const plane=working.planes[output.source]!,owned=taken.has(output.source)?plane.slice():plane;taken.add(output.source);
  return {sampleRate:working.sampleRate,channels:1,channelLayout:output.layout,sampleFormat:format,samples:working.samples,planes:[owned],pts:frame.pts===null?null:{...frame.pts}};
 });
}
/** activate as a stream: one array of output frames per input frame, in pad order; the iteration ends (EOF on every output) with the input. */
export async function* channelSplitFrames(step:ChannelSplitStep,frames:AsyncIterable<AudioFrameData>,options:AudioConversionOptions):AsyncIterable<readonly AudioFrameData[]>{
 for await(const frame of frames)yield Object.freeze(splitAudioFrame(step,frame,options));
}
