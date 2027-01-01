// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped port of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/mov.c metadata readers:
// mov_read_meta/mov_read_ilst/mov_read_udta_string for a moov/udta holding one iTunes meta box (hdlr "mdir" and ilst)
// whose items are the text keys of mov_read_udta_string's table (one UTF-8, UTF-8 sort or ASCII-only implicit data box
// each, with the AV_DICT_APPEND ";" joining of repeated keys) and trkn/disk (mov_metadata_track_or_disc_number); and
// mov_metadata_creation_time with ff_dict_set_timestamp. Anything else returns undefined so callers refuse it. See
// ../../NOTICE-FFMETADATA.
import {parseBoxes} from './boxes.js';
import type {Box} from './boxes.js';

/** mov_read_udta_string's text keys (no parse function, no raw/xmp/loci/HMMT/covr handling). */
const TEXT_KEYS:Readonly<Record<string,string>>={
  aART:'album_artist',apID:'account_id',catg:'category',cprt:'copyright',desc:'description',keyw:'keywords',ldes:'synopsis',manu:'make',modl:'model',name:'name',purd:'purchase_date',
  soaa:'sort_album_artist',soal:'sort_album',soar:'sort_artist',soco:'sort_composer',sonm:'sort_name',sosn:'sort_show',tven:'episode_id',tvnn:'network',tvsh:'show',
  '©ART':'artist','©PRD':'producer','©alb':'album','©aut':'artist','©chp':'chapter','©cmt':'comment','©com':'composer','©cpy':'copyright','©day':'date',
  '©dir':'director','©dis':'disclaimer','©ed1':'edit_date','©enc':'encoder','©fmt':'original_format','©gen':'genre','©grp':'grouping','©hst':'host_computer',
  '©inf':'comment','©lyr':'lyrics','©mak':'make','©mod':'model','©nam':'title','©ope':'original_artist','©prd':'producer','©prf':'performers',
  '©req':'playback_requirements','©src':'original_source','©st3':'subtitle','©swr':'encoder','©too':'encoder','©trk':'track','©url':'URL','©wrn':'warning',
  '©wrt':'composer','©xyz':'location'};
const NUMBER_KEYS:Readonly<Record<string,string>>={trkn:'track',disk:'disc'};
const byteString=(bytes:Uint8Array)=>{let out='';for(const byte of bytes)out+=String.fromCharCode(byte);return out;};
const cBytes=(bytes:Uint8Array)=>{const end=bytes.indexOf(0);return end<0?bytes:bytes.subarray(0,end);};
/** One entry of the global dictionary mov.c builds, as byte strings, with the av_dict_set flags it used. */
export interface Mp4UserDataTag {readonly key:string;readonly value:string;readonly append:boolean}

/**
 * The metadata mov_read_udta_string writes for a moov/udta box, in call order; undefined when the udta holds anything
 * outside the scoped iTunes shape (QuickTime string atoms, chpl chapters, keys/mdta, cover art, custom "----" items,
 * integer or binary data types, several data boxes in one item).
 */
export function readMp4UserDataTags(data:Uint8Array,udta:Box|undefined,maxBoxes:number,maxDepth:number):readonly Mp4UserDataTag[]|undefined{
  if(!udta)return [];
  try{
    const region=data.subarray(udta.data,udta.end),items=parseBoxes(region,maxBoxes,maxDepth);
    if(!items.length)return [];
    if(items.length!==1||items[0]!.type!=='meta')return undefined;
    const meta=items[0]!,metaBody=region.subarray(meta.data,meta.end);
    // mov_read_meta scans 32-bit words for "hdlr": the full box header (version/flags 0) then the hdlr box.
    if(metaBody.length<4||metaBody[0]!==0||metaBody[1]!==0||metaBody[2]!==0||metaBody[3]!==0)return undefined;
    const body=metaBody.subarray(4),parts=parseBoxes(body,maxBoxes,maxDepth);
    if(!parts.length||parts[0]!.type!=='hdlr')return undefined;
    const hdlr=parts[0]!;if(hdlr.end-hdlr.data<12||byteString(body.subarray(hdlr.data+8,hdlr.data+12))!=='mdir')return undefined;
    const tags:Mp4UserDataTag[]=[];
    for(const part of parts.slice(1)){
      if(part.type!=='ilst')return undefined;
      const list=body.subarray(part.data,part.end);
      for(const item of parseBoxes(list,maxBoxes,maxDepth)){
        const payload=list.subarray(item.data,item.end),view=new DataView(payload.buffer,payload.byteOffset,payload.byteLength);
        const textKey=TEXT_KEYS[item.type],numberKey=NUMBER_KEYS[item.type];
        if(!textKey&&!numberKey)return undefined;
        // One 'data' box filling the item: data_size, 'data', data_type, locale, then str_size = data_size - 16 bytes.
        if(payload.length<16||view.getUint32(0)!==payload.length||byteString(payload.subarray(4,8))!=='data')return undefined;
        const dataType=view.getUint32(8),value=payload.subarray(16);
        if(numberKey){
          // mov_metadata_track_or_disc_number: av_dict_set(&fc->metadata, key, "%d" or "%d/%d", 0) of signed shorts.
          if(value.length<6)return undefined;
          const current=new DataView(value.buffer,value.byteOffset,value.byteLength).getInt16(2),total=new DataView(value.buffer,value.byteOffset,value.byteLength).getInt16(4);
          tags.push({key:numberKey,value:total?`${current}/${total}`:String(current),append:false});
          continue;
        }
        // data_type 1 (UTF-8) and 4 (UTF-8 sort) are read raw; 0 is Mac Roman (identical only for ASCII bytes).
        if(!(dataType===1||dataType===4||dataType===0&&value.every(byte=>byte<0x80)))return undefined;
        tags.push({key:textKey!,value:byteString(cBytes(value)),append:true});
      }
    }
    return tags;
  }catch{return undefined;}
}

/**
 * mov_metadata_creation_time + ff_dict_set_timestamp for a nonzero raw creation time: "%Y-%m-%dT%H:%M:%S.000000Z".
 * Raw values before 1970 (whose handling depends on the box version) and years past 9999 return undefined.
 */
export function mp4CreationTimeString(raw:bigint):string|undefined{
  if(raw<2082844800n||raw>=(1n<<63n))return undefined;
  const seconds=raw-2082844800n;
  if(seconds>253402300799n)return undefined;
  const date=new Date(Number(seconds)*1000);
  const pad=(value:number,width=2)=>String(value).padStart(width,'0');
  return `${pad(date.getUTCFullYear(),4)}-${pad(date.getUTCMonth()+1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.000000Z`;
}
