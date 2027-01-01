// SPDX-License-Identifier: LGPL-2.1-or-later
// libavutil/dict.c (av_dict_get, av_dict_set, av_packet_pack_dictionary's layout), libavformat/metadata.c
// (ff_metadata_conv) and libavformat/vorbiscomment.c (ff_vorbiscomment_metadata_conv) of pinned FFmpeg 9.0.2
// (946fcce07b6dcd0331c8cc609192aeff5e1924f8). Keys and values are byte strings: one UTF-16 code unit per byte, the
// exact C strings the reference stores. See ../../NOTICE-OGG.

export const DICT_DONT_OVERWRITE=16,DICT_APPEND=32,DICT_MULTIKEY=64,DICT_DEDUP=128;
export interface OggDictEntry {readonly key:string;readonly value:string}
const upper=(code:number)=>code>=0x61&&code<=0x7a?code-0x20:code;
/** av_strcasecmp over byte strings. */
export function byteStrcasecmp(a:string,b:string):number{
  for(let i=0;;i++){const x=i<a.length?upper(a.charCodeAt(i)):0,y=i<b.length?upper(b.charCodeAt(i)):0;if(x!==y||x===0)return x-y;}
}
/** An AVDictionary: ordered entries with the swap-with-last replacement of av_dict_set. */
export class OggDict {
  entries:OggDictEntry[]=[];
  find(key:string,previous=-1):number{
    for(let i=previous+1;i<this.entries.length;i++)if(byteStrcasecmp(this.entries[i]!.key,key)===0)return i;
    return -1;
  }
  get(key:string):string|null{const index=this.find(key);return index<0?null:this.entries[index]!.value;}
  set(key:string,value:string|null,flags=0):void{
    let index=-1;
    if(!(flags&DICT_MULTIKEY))index=this.find(key);
    else if(flags&DICT_DEDUP){for(let at=this.find(key);at>=0;at=this.find(key,at))if(value!==null&&this.entries[at]!.value===value)return;}
    let copy=value;
    if(index>=0){
      if(flags&DICT_DONT_OVERWRITE)return;
      if(copy!==null&&flags&DICT_APPEND)copy=this.entries[index]!.value+copy;
      const last=this.entries.pop()!;
      if(index<this.entries.length)this.entries[index]=last;
    }
    if(copy!==null)this.entries.push({key,value:copy});
  }
  clone():OggDict{const copy=new OggDict();copy.entries=this.entries.map(entry=>({...entry}));return copy;}
}
/** ff_vorbiscomment_metadata_conv: {native Vorbis key, generic key}. */
export const VORBIS_COMMENT_CONV:readonly (readonly [string,string])[]=[['ALBUMARTIST','album_artist'],['TRACKNUMBER','track'],['DISCNUMBER','disc'],['DISCSUBTITLE','disc_subtitle'],['DESCRIPTION','comment']];
/** ff_metadata_conv(pm, d_conv, s_conv) with the Vorbis table as the source (demuxing) or destination (muxing). */
export function vorbisMetadataConv(source:OggDict,direction:'demux'|'mux'):OggDict{
  const out=new OggDict();
  for(const entry of source.entries){
    let key=entry.key;
    if(direction==='demux'){for(const [native,generic] of VORBIS_COMMENT_CONV)if(byteStrcasecmp(key,native)===0){key=generic;break;}}
    else for(const [native,generic] of VORBIS_COMMENT_CONV)if(byteStrcasecmp(key,generic)===0){key=native;break;}
    out.set(key,entry.value,DICT_MULTIKEY|DICT_DEDUP);
  }
  return out;
}
/** av_packet_pack_dictionary: key NUL value NUL for every entry. */
export function packDictionary(dict:OggDict):Uint8Array{
  const bytes:number[]=[];
  for(const entry of dict.entries){for(const text of [entry.key,entry.value]){for(let i=0;i<text.length;i++)bytes.push(text.charCodeAt(i)&255);bytes.push(0);}}
  return Uint8Array.from(bytes);
}
/** Byte string of raw bytes (one code unit per byte). */
export function byteString(bytes:Uint8Array):string{let out='';for(let i=0;i<bytes.length;i+=8192)out+=String.fromCharCode(...bytes.subarray(i,i+8192));return out;}
/** Raw bytes of a byte string. */
export function byteStringBytes(text:string):Uint8Array{const out=new Uint8Array(text.length);for(let i=0;i<text.length;i++)out[i]=text.charCodeAt(i)&255;return out;}
