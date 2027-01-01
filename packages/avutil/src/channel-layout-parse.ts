/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8:
 * libavutil/channel_layout.c (Copyright (c) 2006 Michael Niedermayer), av_channel_layout_from_string, parse_channel_list,
 * av_channel_from_string and the canonical retype of a parsed channel list; libavutil/opt.c av_opt_get_key_value and
 * libavutil/avstring.c av_get_token for the channel-list tokens. See packages/avutil/NOTICE-CHANNEL-LAYOUT-NAME.
 */
import {channelIdOf,namedChannelLayoutMask} from './channel-layout-name.js';
import {defaultChannelLayout} from './channel-layout.js';
/** A parsed AVChannelLayout: a native-order mask, a custom channel order (ids in order), or an unordered count. */
export type ParsedChannelLayout =
 | {readonly order:'native';readonly channels:number;readonly mask:bigint}
 | {readonly order:'custom';readonly channels:number;readonly ids:readonly number[]}
 | {readonly order:'unspec';readonly channels:number};
/** A string native accepts but whose layout this port does not model (ambisonic orders, USR/AMBI/UNK/UNSD ids, named custom channels). */
export class ChannelLayoutUnsupportedError extends Error {}
const space=' \t\n\v\f\r';
const whitespace=(character:string|undefined)=>character!==undefined&&space.includes(character);
/** av_get_token: skips leading whitespace, removes one backslash/single-quote layer, trims unprotected trailing whitespace. */
function token(text:string,start:number,terminators:string):{readonly value:string;readonly next:number}{
 let position=start,protectedEnd=0;const output:string[]=[];
 while(position<text.length&&' \n\t\r'.includes(text[position]!))position++;
 while(position<text.length&&!terminators.includes(text[position]!)){
  const character=text[position++]!;
  if(character==='\\'&&position<text.length){output.push(text[position++]!);protectedEnd=output.length;}
  else if(character==="'"){while(position<text.length&&text[position]!=="'")output.push(text[position++]!);if(position<text.length){position++;protectedEnd=output.length;}}
  else output.push(character);
 }
 while(output.length>protectedEnd&&' \n\t\r'.includes(output.at(-1)!))output.pop();
 return {value:output.join(''),next:position};
}
const keyCharacter=(character:string|undefined)=>character!==undefined&&/^[A-Za-z0-9\-_/.]$/.test(character);
/** av_channel_from_string for the named ids; null is AV_CHAN_NONE. */
function channelId(name:string):number|null{
 if(name.startsWith('AMBI')||name==='UNK'||name==='UNSD'||name.startsWith('USR'))throw new ChannelLayoutUnsupportedError(`Unsupported channel id: ${name}`);
 return channelIdOf(name)??null;
}
/** parse_channel_list: '+'-separated channels with optional '@name'; null is AVERROR(EINVAL). */
function channelList(text:string):readonly number[]|null{
 const ids:number[]=[];let position=0;
 while(position<text.length){
  // av_opt_get_key_value(&str,"@","+",AV_OPT_FLAG_IMPLICIT_KEY): a key only when key characters are followed by '@'.
  let scan=position;while(whitespace(text[scan]))scan++;const keyStart=scan;while(keyCharacter(text[scan]))scan++;const keyEnd=scan;while(whitespace(text[scan]))scan++;
  if(text[scan]==='@'){
   // An empty key names channel '' (AV_CHAN_NONE); a named channel sets AVChannelCustom.name, which is not modelled.
   if(keyEnd===keyStart)return null;
   throw new ChannelLayoutUnsupportedError(`Named custom channels are not implemented: ${text}`);
  }
  const value=token(text,position,'+');position=value.next;if(position<text.length)position++;
  const id=channelId(value.value);if(id===null)return null;ids.push(id);
 }
 return ids.length?ids:null;
}
/** av_channel_layout_retype(CANONICAL) of an unnamed custom list: strictly ascending ids below 64 become a native mask. */
function canonical(ids:readonly number[]):ParsedChannelLayout{
 let mask=0n,previous=-1;
 for(const id of ids){if(id<=previous||id>=64)return Object.freeze({order:'custom',channels:ids.length,ids:Object.freeze([...ids])});mask|=1n<<BigInt(id);previous=id;}
 return Object.freeze({order:'native',channels:ids.length,mask});
}
const popcount=(mask:bigint)=>{let count=0;for(let rest=mask;rest>0n;rest>>=1n)count+=Number(rest&1n);return count;};
/** strtoull(str,&end,0) or strtol(str,&end,10): the value, the unparsed rest, and whether errno is ERANGE. */
function strto(text:string,base:0|10,max:bigint,min:bigint):{readonly value:bigint;readonly end:string;readonly range:boolean}{
 let position=0;while(whitespace(text[position]))position++;
 let negative=false;if(text[position]==='+'||text[position]==='-'){negative=text[position]==='-';position++;}
 let radix=10;
 if(base===0&&text[position]==='0'&&(text[position+1]==='x'||text[position+1]==='X')&&/[0-9a-fA-F]/.test(text[position+2]??'')){radix=16;position+=2;}
 else if(base===0&&text[position]==='0')radix=8;
 const digit=radix===16?/[0-9a-fA-F]/:radix===8?/[0-7]/:/[0-9]/,start=position;
 while(position<text.length&&digit.test(text[position]!))position++;
 if(position===start)return {value:0n,end:text,range:false};
 let value=0n;for(const character of text.slice(start,position))value=value*BigInt(radix)+BigInt(parseInt(character,16));
 const range=value>(negative?-min:max);
 return {value:negative?-value:value,end:text.slice(position),range};
}
/**
 * av_channel_layout_from_string. Returns null where native returns AVERROR(EINVAL); throws ChannelLayoutUnsupportedError for
 * accepted strings whose layout is not modelled. Masks keep every bit, including unnamed USR ids, for the caller to check.
 */
export function parseChannelLayout(text:string):ParsedChannelLayout|null{
 const named=namedChannelLayoutMask(text);
 if(named!==undefined)return Object.freeze({order:'native',channels:popcount(named),mask:named});
 if(text.startsWith('ambisonic '))throw new ChannelLayoutUnsupportedError(`Ambisonic channel layouts are not implemented: ${text}`);
 // av_sscanf(str,"%d channels (%[^)]",...): format whitespace matches any run, %[^)] needs one character.
 const scanned=/^[ \t\n\v\f\r]*([+-]?\d+)[ \t\n\v\f\r]*channels[ \t\n\v\f\r]*\(([^)]+)/.exec(text);
 let unsupported:ChannelLayoutUnsupportedError|null=null,list:readonly number[]|null=null;
 try{list=channelList(scanned?scanned[2]!:text);}catch(error){if(!(error instanceof ChannelLayoutUnsupportedError))throw error;unsupported=error;}
 if(list!==null){
  const close=text.indexOf(')');
  if(scanned&&(Number(scanned[1])!==list.length||close<0||close+1!==text.length))return null;
  return canonical(list);
 }
 if(unsupported&&scanned)throw unsupported;
 const mask=strto(text,0,0xffffffffffffffffn,-0xffffffffffffffffn);
 // A negative strtoull result wraps, but native refuses any '-' first.
 if(!mask.range&&mask.end===''&&!text.includes('-')&&mask.value!==0n)return Object.freeze({order:'native',channels:popcount(mask.value),mask:mask.value});
 const count=strto(text,10,0x7fffffffffffffffn,-0x8000000000000000n),channels=Number(BigInt.asIntN(32,count.value));
 if(!count.range&&count.end==='c'&&channels>0){const layout=defaultChannelLayout(channels);if(layout)return Object.freeze({order:'native',channels,mask:layout.mask});}
 if(!count.range&&(count.end==='C'||count.end===' channels')&&channels>0)return Object.freeze({order:'unspec',channels});
 if(unsupported)throw unsupported;
 return null;
}
