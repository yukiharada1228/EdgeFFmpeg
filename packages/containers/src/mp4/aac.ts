import {Mp4Error} from './boxes.js';
/** AAC-LC frame length from the decoder-specific descriptor, without decoding. */
export interface AacConfiguration {readonly frameSamples:number;readonly channels:number;readonly sampleRate:number}
export function aacConfiguration(entry:Uint8Array):AacConfiguration|undefined {
 const view=new DataView(entry.buffer,entry.byteOffset,entry.byteLength);
 function descriptors(start:number,end:number,depth=0):AacConfiguration|undefined {
  if(depth>16)throw new Mp4Error('resource-budget','MP4 descriptor nesting limit');
  for(let at=start;at<end;){const tag=entry[at++]!;let size=0,done=false;for(let i=0;i<4;i++){if(at>=end)throw new Mp4Error('invalid-data','Truncated MP4 descriptor');const byte=entry[at++]!;size=size*128+(byte&127);if(!(byte&128)){done=true;break;}}if(!done||size>end-at)throw new Mp4Error('invalid-data','Invalid MP4 descriptor bounds');const finish=at+size;
   if(tag===5){if(size<2)throw new Mp4Error('invalid-data','Truncated AAC configuration');let bit=at*8;const readBits=(count:number)=>{if(bit+count>finish*8)throw new Mp4Error('invalid-data','Truncated AAC configuration bits');let value=0;for(let i=0;i<count;i++,bit++)value=value*2+((entry[Math.floor(bit/8)]!>>>(7-(bit&7)))&1);return value;};const object=readBits(5);if(object!==2)return undefined;const frequency=readBits(4);if(frequency===13||frequency===14)return undefined;const sampleRate=frequency===15?readBits(24):[96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350][frequency]!,channels=readBits(4);if(channels===0||channels>7)return undefined;return {frameSamples:readBits(1)?960:1024,channels:channels===7?8:channels,sampleRate};}
   let nested=at;if(tag===3){if(size<3)throw new Mp4Error('invalid-data','Truncated ES descriptor');const flags=entry[at+2]!;nested+=3;if(flags&128)nested+=2;if(flags&64){if(nested>=finish)throw new Mp4Error('invalid-data','Truncated ES URL');nested+=1+entry[nested]!;}if(flags&32)nested+=2;}else if(tag===4)nested+=13;else{at=finish;continue;}if(nested>finish)throw new Mp4Error('invalid-data','Truncated nested descriptor');const result=descriptors(nested,finish,depth+1);if(result)return result;at=finish;
  }return undefined;
 }
 for(let at=36;at<entry.length;){if(entry.length-at<8)throw new Mp4Error('invalid-data','Truncated audio extension');const size=view.getUint32(at);if(size<8||size>entry.length-at)throw new Mp4Error('invalid-data','Invalid audio extension');if(String.fromCharCode(...entry.subarray(at+4,at+8))==='esds'){if(size<12)throw new Mp4Error('invalid-data','Truncated esds');return descriptors(at+12,at+size);}at+=size;}return undefined;
}

export function aacFrameSamples(entry:Uint8Array):number|undefined{return aacConfiguration(entry)?.frameSamples;}

/**
 * What ff_mov_read_esds (libavformat/mov_esds.c) and ff_mp4_read_dec_config_descr (libavformat/isom.c) read from the
 * esds child of an audio sample entry. `kind` is 'none' without an esds box (codec_id stays the mp4a tag's AAC, no
 * extradata), 'no-config' when no DecoderConfigDescriptor follows the ES descriptor, or 'config'.
 * `decoderSpecificInfo` is the extradata: null when the DecoderConfigDescriptor has no DecSpecificInfo or the object
 * type is 0x69/0x6B (MPEG-1/2 audio: no extradata is read), and an empty array for a zero-length DecSpecificInfo (which
 * isom.c rejects with AVERROR_INVALIDDATA).
 */
export type Mp4AudioDecoderConfig={readonly kind:'none'}|{readonly kind:'no-config'}|{readonly kind:'config';readonly objectTypeIndication:number;readonly decoderSpecificInfo:Uint8Array|null};
/**
 * Literal esds read of a version-0 sound sample entry: children from byte 36, the last esds box wins (ff_get_extradata
 * replaces earlier extradata). A 'wave' child (QuickTime esds inside wave) and descriptors that overrun the esds box are
 * refused, because mov.c reads those through paths this reader does not model.
 */
export function mp4AudioDecoderConfig(entry:Uint8Array):Mp4AudioDecoderConfig{
 const view=new DataView(entry.buffer,entry.byteOffset,entry.byteLength);let result:Mp4AudioDecoderConfig={kind:'none'};
 for(let at=36;at<entry.length;){
  if(entry.length-at<8)throw new Mp4Error('invalid-data','Truncated audio extension');
  const size=view.getUint32(at);if(size<8||size>entry.length-at)throw new Mp4Error('invalid-data','Invalid audio extension');
  const type=String.fromCharCode(...entry.subarray(at+4,at+8));
  if(type==='wave')throw new Mp4Error('unsupported','MP4 audio wave (QuickTime) sample entry extensions are not implemented');
  if(type==='esds')result=readEsds(entry.subarray(at+8,at+size));
  at+=size;
 }
 return result;
}
function readEsds(body:Uint8Array):Mp4AudioDecoderConfig{
 let at=0;
 const overrun=()=>new Mp4Error('unsupported','MP4 esds descriptors past the esds box are not implemented');
 const r8=()=>{if(at>=body.length)throw overrun();return body[at++]!;};
 const skip=(count:number)=>{if(count>body.length-at)throw overrun();at+=count;};
 // ff_mp4_read_descr_len: at most four 7-bit groups.
 const descriptor=()=>{const tag=r8();let length=0;for(let count=4;count--;){const c=r8();length=length*128+(c&0x7f);if(!(c&0x80))break;}return {tag,length};};
 skip(4);// version + flags
 const es=descriptor();
 if(es.tag===3){skip(2);const flags=r8();if(flags&0x80)skip(2);if(flags&0x40)skip(r8());if(flags&0x20)skip(2);}
 else skip(2);
 const decoder=descriptor();
 if(decoder.tag!==4)return {kind:'no-config'};
 const objectTypeIndication=r8();skip(12);
 const specific=descriptor();
 if(specific.tag!==5||objectTypeIndication===0x69||objectTypeIndication===0x6b)return {kind:'config',objectTypeIndication,decoderSpecificInfo:null};
 if(specific.length>body.length-at)throw overrun();
 return {kind:'config',objectTypeIndication,decoderSpecificInfo:body.slice(at,at+specific.length)};
}
