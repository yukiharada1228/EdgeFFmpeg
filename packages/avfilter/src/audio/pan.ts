/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/af_pan.c
 * (Copyright (c) 2002 Anders Johansson, (c) 2011 Clément Bœsch, (c) 2011 Nicolas George): parse_channel_name, are_gains_pure,
 * init, config_props and filter_frame; the output layout follows ff_parse_channel_layout (libavfilter/audio.c) and
 * av_channel_layout_from_string (libavutil/channel_layout.c). See packages/avfilter/NOTICE-PAN.
 */
import {channelIdByName,channelLayoutMaskByName,channelLayoutName,defaultChannelLayout} from '@edge-ffmpeg/avutil';
import {convertAudioFrame,mapAudioChannels,rematrixAudioFrame} from '@edge-ffmpeg/swresample';
import {AudioFilterError,defineAudioFilter,frameReservation,nativeSampleFormats} from './descriptor.js';
import type {AudioChannelLayout} from './descriptor.js';
/** MAX_CHANNELS of af_pan.c. */
const maxChannels=64;
/** The output layout: a native-order mask, or null for an unspecified order ('2C', '3 channels'). */
export interface AudioPanLayout {readonly channels:number;readonly mask:bigint|null}
export interface AudioPanStep {
  readonly name:'pan';
  readonly layout:AudioPanLayout;
  /** gain[out][in] for the 64 input columns, as init leaves them (in channel ids when needRenumber). */
  readonly gains:readonly (readonly number[])[];
  /** Output channels marked with '<'. */
  readonly renormalize:readonly boolean[];
  /** Input channels were named: config_props renumbers them against the input layout. */
  readonly needRenumber:boolean;
  /** Every output takes 0% or 100% of at most one input: a channel map instead of a matrix. */
  readonly pureGains:boolean;
}
/** `fail` carries a native init error (native exits with EINVAL, or AVERROR_PATCHWELCOME for the channel limits); `unsupported` a form native accepts but this port does not implement. */
const fail=(message:string):never=>{throw new AudioFilterError(message);};
const unsupported=(message:string):never=>{throw new AudioFilterError(message);};
const isSpace=(char:string|undefined)=>char!==undefined&&' \t\n\v\f\r'.includes(char);
const quote=(text:string)=>`"${text.slice(0,8)}"`;
const popcount=(mask:bigint)=>{let count=0;for(let rest=mask;rest>0n;rest>>=1n)count+=Number(rest&1n);return count;};
/** av_channel_from_string for the upper-case run pan's "%7[A-Z]" reads: channel_names, AMBI<n>, UNK, UNSD and USR<n> (a bare USR is id 0). */
function channelFromString(name:string):number {
  if(name.startsWith('AMBI'))return 1024;
  const id=channelIdByName(name);if(id!==null)return id;
  if(name==='UNK')return 0x300;
  if(name==='UNSD')return 0x200;
  if(name==='USR')return 0;
  return -1;
}
/** parse_channel_name: skip spaces, then up to seven upper-case letters as a channel name, or 'c' and a decimal index below 64. */
function channelName(text:string,at:number):{readonly id:number;readonly named:boolean;readonly end:number}|{readonly at:number} {
  while(isSpace(text[at]))at++;
  const letters=/^[A-Z]{1,7}/.exec(text.slice(at));
  if(letters){const id=channelFromString(letters[0]);return id<0?{at}:{id,named:true,end:at+letters[0].length};}
  const index=/^c([\t\n\v\f\r ]*)([+-]?)(\d+)/.exec(text.slice(at));
  if(index){
    if(index[3]!.length>9)unsupported(`Unsupported pan channel index: ${index[0]}`);
    const id=Number(index[3])*(index[2]==='-'?-1:1);
    if(id>=0&&id<maxChannels)return {id,named:false,end:at+index[0].length};
  }
  return {at};
}
/** sscanf "%lf" on finite decimal numbers. Hexadecimal and non-finite forms, and an exponent without digits (consumed differently by each libc), are refused. */
function gainPrefix(text:string,at:number):{readonly value:number;readonly end:number}|null {
  const rest=text.slice(at),match=/^[\t\n\v\f\r ]*([+-]?)(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(rest);
  if(/^[\t\n\v\f\r ]*[+-]?(?:inf|nan)/i.test(rest))unsupported('Non-finite pan gains are not implemented');
  if(!match)return null;
  const end=at+match[0].length;
  if(/^0[xX]/.test(match[2]!+(text[end]??''))||!match[3]&&/^[eE]/.test(text[end]??''))unsupported(`Unsupported pan gain syntax: ${text.slice(at)}`);
  const value=Number(match[1]!+match[2]!+(match[3]??''));
  if(!Number.isFinite(value))unsupported('Non-finite pan gains are not implemented');
  return {value,end};
}
/** av_get_token for one '+'-separated list entry (quotes and escapes are refused before): leading and trailing whitespace removed. */
const trimmed=(text:string)=>text.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g,'');
/** parse_channel_list: '+'-separated av_channel_from_string entries (a trailing '+' ends the list). Returns the ids and names, 'custom'
 * for valid entries this port does not write (USR, AMBI, UNK, UNSD, '@' names), or null where native fails with EINVAL.
 */
function channelList(list:string):{readonly ids:number[];readonly names:string[]}|'custom'|null {
  if(!list)return null;
  const ids:number[]=[],names:string[]=[];let rest=list,custom=false;
  while(rest.length){
    const plus=rest.indexOf('+'),raw=plus<0?rest:rest.slice(0,plus);rest=plus<0?'':rest.slice(plus+1);
    if(/^[\t\n\v\f\r ]*[A-Za-z0-9_/.-]*[\t\n\v\f\r ]*@/.test(raw)){custom=true;continue;}
    const entry=trimmed(raw),id=channelIdByName(entry);
    if(id!==null){ids.push(id);names.push(entry);continue;}
    if(entry.startsWith('AMBI')||entry==='UNK'||entry==='UNSD'||/^USR(?:[+-]?(?:0[xX][0-9a-fA-F]+|\d+))?$/.test(entry)){custom=true;continue;}
    return null;
  }
  return custom?'custom':{ids,names};
}
/** ff_parse_channel_layout (av_channel_layout_from_string) for the native-order and unspecified layouts this port writes. */
function parseLayout(text:string):AudioPanLayout {
  const invalid=():never=>fail(`Invalid channel layout '${text}'`),notImplemented=():never=>unsupported(`Unsupported pan output layout: ${text}`);
  const named=channelLayoutMaskByName(text);
  if(named!==null)return {channels:popcount(named),mask:named};
  if(text.startsWith('ambisonic '))notImplemented();
  // sscanf "%d channels (%[^)]": spaces in the format match any whitespace, so only the canonical spelling is accepted here.
  const loose=/^[\t\n\v\f\r ]*[+-]?\d+[\t\n\v\f\r ]*channels[\t\n\v\f\r ]*\([^)]/.test(text),described=/^(\d{1,9}) channels \(([^)]+)/.exec(text);
  if(loose&&!described)notImplemented();
  const list=channelList(described?described[2]!:text);
  if(list==='custom')return notImplemented();
  if(list!==null){
    const {ids,names}=list;
    if(described&&(Number(described[1])!==ids.length||text.indexOf(')')!==text.length-1))invalid();
    // A repeated channel stays a custom order, which swr refuses when pan configures it.
    if(new Set(ids).size!==ids.length)fail(`Output channel layout '${ids.length} channels (${names.join('+')})' is not supported`);
    if(ids.some((id,index)=>index>0&&id<ids[index-1]!))notImplemented();
    return {channels:ids.length,mask:ids.reduce((value,id)=>value|1n<<BigInt(id),0n)};
  }
  // A channel mask (strtoull, base 0), then a channel count with a 'c', 'C' or ' channels' suffix (strtol, base 10).
  if(!text.includes('-')){
    const mask=/^[\t\n\v\f\r ]*\+?(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9]\d*)$/.exec(text);
    if(mask){
      const numeral=mask[1]!,value=BigInt(/^0[0-7]+$/.test(numeral)?`0o${numeral.slice(1)}`:numeral);
      if(value>0n&&value<1n<<64n)return {channels:popcount(value),mask:value};
    }
  }
  const count=/^[\t\n\v\f\r ]*([+-]?)(\d+)(c|C| channels)$/.exec(text);
  if(count){
    if(count[2]!.length>9)notImplemented();
    const channels=Number(count[2])*(count[1]==='-'?-1:1);
    if(channels>0){
      if(count[3]==='c'){const layout=defaultChannelLayout(channels);if(layout)return {channels,mask:layout.mask};}
      else return {channels,mask:null};
    }
  }
  return invalid();
}
const indexIn=(mask:bigint|null,channel:number)=>mask===null||channel<0||channel>63||!(mask>>BigInt(channel)&1n)?-1:popcount(mask&((1n<<BigInt(channel))-1n));
/** pan's init: the output layout, then one '|'-separated definition per output channel (av_strtok skips empty tokens). */
function parseArgs(args:string):AudioPanStep {
  const tokens=args.split('|').filter(token=>token.length>0);
  if(tokens.length===0)fail('Channel layout not specified');
  const layout=parseLayout(tokens[0]!);
  if(layout.channels>maxChannels)fail(`af_pan supports a maximum of ${maxChannels} channels. Feel free to ask for a higher limit.`);
  if(layout.mask!==null&&layout.mask>=1n<<32n)unsupported(`pan output layouts with channels above bit 31 are not implemented: ${tokens[0]}`);
  const gains=Array.from({length:layout.channels},()=>new Array<number>(maxChannels).fill(0)),renormalize=new Array<boolean>(layout.channels).fill(false);
  const usedOut=new Set<number>(),inputs=[0,0];
  for(const token of tokens.slice(1)){
    const output=channelName(token,0);
    if(!('id' in output))return fail(`Expected out channel name, got ${quote(token.slice(output.at))}`);
    let out=output.id;
    if(output.named){out=indexIn(layout.mask,out);if(out<0)fail(`Channel ${quote(token)} does not exist in the chosen layout`);}
    if(out<0||out>=layout.channels)fail(`Invalid out channel name ${quote(token)}`);
    if(usedOut.has(out))fail(`Can not reference out channel ${out} twice`);
    usedOut.add(out);
    let at=output.end;
    while(isSpace(token[at]))at++;
    if(token[at]==='<')renormalize[out]=true;
    else if(token[at]!=='=')fail(`Syntax error after channel name in ${quote(token)}`);
    at++;
    const usedIn=new Set<number>();let sign=1;
    for(;;){
      let gain=1;
      const prefix=gainPrefix(token,at);
      if(prefix){gain=prefix.value;at=prefix.end;const star=/^[\t\n\v\f\r ]*\*/.exec(token.slice(at));if(star)at+=star[0].length;}
      const input=channelName(token,at);
      if(!('id' in input))return fail(`Expected in channel name, got ${quote(token.slice(input.at))}`);
      inputs[input.named?1:0]!++;
      if(inputs[input.named?0:1])fail('Can not mix named and numbered channels');
      if(input.id>=maxChannels)fail(`Input channel id ${input.id} is not supported`);
      if(usedIn.has(input.id))fail(`Can not reference in channel ${input.id} twice`);
      usedIn.add(input.id);
      const value=sign*gain;
      if(Math.abs(value)>32768)unsupported('pan gains above 32768 in magnitude are not implemented');
      gains[out]![input.id]=value;
      at=input.end;
      while(isSpace(token[at]))at++;
      if(at>=token.length)break;
      if(token[at]==='-')sign=-1;
      else if(token[at]==='+')sign=1;
      else fail(`Syntax error near ${quote(token.slice(at))}`);
      at++;
    }
  }
  // are_gains_pure: every gain is 0 or 1, and each output has at most one nonzero gain.
  const pureGains=gains.every(row=>row.every(gain=>gain===0||gain===1)&&row.filter(gain=>gain!==0).length<=1);
  return Object.freeze({name:'pan',layout:Object.freeze(layout),gains:Object.freeze(gains.map(row=>Object.freeze(row))),renormalize:Object.freeze(renormalize),needRenumber:inputs[1]!>0,pureGains});
}
/** The chain's layout name (AudioFormatCheck) for a pan output layout. */
function layoutName(layout:AudioPanLayout):string {
  if(layout.mask===null)return `${layout.channels} channels`;
  if(layout.mask===defaultChannelLayout(layout.channels)?.mask)return layout.channels===1?'mono':layout.channels===2?'stereo':'unspecified';
  return channelLayoutName(layout.mask);
}
/** The input's native-order mask from its chain layout name; null for an unspecified order. */
function inputMask(channels:number,channelLayout:string):bigint|null {
  if(channelLayout==='mono'&&channels===1)return 4n;
  if(channelLayout==='stereo'&&channels===2)return 3n;
  if(channelLayout==='unspecified')return defaultChannelLayout(channels)?.mask??null;
  if(channelLayout===`${channels} channels`)return null;
  const named=channelLayoutMaskByName(channelLayout);
  if(named!==null&&popcount(named)===channels)return named;
  const listed=/^(\d+) channels \(([^)]*)\)$/.exec(channelLayout);
  if(listed&&Number(listed[1])===channels){
    const ids=listed[2]!.split('+').map(name=>/^USR(\d+)$/.exec(name)?Number(name.slice(3)):channelIdByName(name));
    if(ids.length===channels&&ids.every((id,index)=>id!==null&&id<64&&(index===0||id>ids[index-1]!)))return ids.reduce((mask:bigint,id)=>mask|1n<<BigInt(id!),0n);
  }
  return unsupported(`pan input layout ${channelLayout} is not implemented`);
}
function checkInput(channels:number):void {
  if(channels>maxChannels)fail(`af_pan supports a maximum of ${maxChannels} channels. Feel free to ask for a higher limit.`);
}
/** config_props: renumber named inputs against the input layout, then the channel map (pure gains) or the renormalized matrix. */
export function panConfiguration(step:AudioPanStep,channels:number,channelLayout:string):{readonly map:readonly number[]}|{readonly matrix:readonly (readonly number[])[];readonly inputMask:bigint|null;readonly outputMask:bigint|null} {
  checkInput(channels);
  const mask=inputMask(channels,channelLayout),gains=step.gains.map(row=>[...row]);
  if(step.needRenumber)for(let id=0,index=0;id<maxChannels;id++)if(indexIn(mask,id)>=0){for(const row of gains)row[index]=row[id]!;index++;}
  // swr keeps the input layout when the map does not change the count, so a different output layout adds swr's automatic matrix after the map
  // (or fails for layouts it cannot remix).
  const outputMask=step.layout.mask??defaultChannelLayout(step.layout.channels)?.mask??null;
  if(step.pureGains&&channels===step.layout.channels&&mask!==null&&mask!==outputMask)unsupported(`pan channel mapping from ${channelLayout} to ${layoutName(step.layout)} adds swresample's automatic matrix, which is not implemented`);
  if(step.pureGains)return {map:gains.map(row=>{const index=row.slice(0,channels).findIndex(gain=>gain!==0);return index;})};
  for(const [out,row]of gains.entries()){
    if(!step.renormalize[out])continue;
    let total=0;for(let input=0;input<channels;input++)total+=Math.abs(row[input]!);
    // A sum within 1e-5 of zero is left as is (native warns when it is not exactly zero).
    if(total>-1e-5&&total<1e-5)continue;
    for(let input=0;input<channels;input++)row[input]=row[input]!/total;
  }
  // swr_init: an unspecified order compares as the default layout of its count.
  return {matrix:gains.map(row=>row.slice(0,channels)),inputMask:mask??defaultChannelLayout(channels)?.mask??null,outputMask:step.layout.mask??defaultChannelLayout(step.layout.channels)?.mask??null};
}
export const pan=defineAudioFilter<AudioPanStep>({
  name:'pan',
  examples:['pan=mono|c0=0.5*c0+0.5*c1','pan=stereo|c0=c1|c1=c0','pan=stereo|FL<FL+0.5*FC+0.6*BL|FR<FR+0.5*FC+0.6*BR','pan=1c|c0=c0'],
  parse(text){
    if(text!=='pan'&&!text.startsWith('pan='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
    if(text==='pan'||text==='pan=')fail('pan filter needs a channel layout and a set of channel definitions as parameter');
    let args=text.slice(4);
    if(/['"\\[\];,]/.test(args))unsupported('Quoted or escaped pan options are not implemented');
    if(/[^\x20-\x7e\t\n\v\f\r]/.test(args))unsupported('Non-ASCII pan options are not implemented');
    // ff_filter_opt_parse: the shorthand 'args', or 'args=' as a key; ':' separates options and pan has no other.
    const key=/^[\t\n\v\f\r ]*([A-Za-z0-9_/.-]*)[\t\n\v\f\r ]*=/.exec(args);
    if(key){if(key[1]!=='args')unsupported(`Unsupported pan option: ${key[1]}`);args=args.slice(key[0].length);}
    const colon=args.indexOf(':');
    if(colon>=0){const rest=args.slice(colon+1);if(!/^[\t\n\v\f\r ]*[A-Za-z0-9_/.-]*[\t\n\v\f\r ]*=/.test(rest))fail(`No option name near '${rest}'`);unsupported(`Unsupported pan option: ${rest}`);}
    return parseArgs(trimmed(args));
  },
  capabilities:()=>({generatesOutput:false,reframes:false,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  // pan's query_formats leaves the sample formats unset: every native format, linked across the filter (swr converts the format to itself).
  formats:()=>nativeSampleFormats,
  outputLayout:(step):AudioChannelLayout=>Object.freeze({channels:step.layout.channels,channelLayout:layoutName(step.layout),mask:step.layout.mask}),
  constraint:step=>format=>{panConfiguration(step,format.channels,format.channelLayout);},
  apply(step,frame,target,options){
    const input=frame.sampleFormat===target?frame:convertAudioFrame(frame,target,options);
    const configuration=panConfiguration(step,input.channels,input.channelLayout),channelLayout=layoutName(step.layout);
    if('map' in configuration)return mapAudioChannels(input,configuration.map,{maxFrameBytes:options.maxFrameBytes,...(options.signal?{signal:options.signal}:{}),channelLayout});
    return rematrixAudioFrame(input,configuration,{maxFrameBytes:options.maxFrameBytes,...(options.signal?{signal:options.signal}:{}),...(options.arithmetic?{arithmetic:options.arithmetic}:{}),channelLayout});
  },
  reserve:()=>frameReservation
});
