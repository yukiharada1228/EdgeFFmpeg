// SPDX-License-Identifier: LGPL-2.1-or-later
// libavcodec/vorbis_parser.c (parse_id_header, parse_setup_header, av_vorbis_parse_frame_flags, av_vorbis_parse_reset)
// of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8): the packet durations the Ogg demuxer derives from
// the Vorbis mode block flags. See ../../NOTICE-OGG.
import {splitXiphHeaders} from './xiph.js';

export const VORBIS_FLAG_HEADER=1,VORBIS_FLAG_COMMENT=2,VORBIS_FLAG_SETUP=4;

/** MSB-first bit reader over a byte array (get_bits.h semantics for the reads the parser makes). */
class Bits {
  position=0;
  constructor(readonly data:Uint8Array){}
  get left():number{return this.data.length*8-this.position;}
  bit():number{const byte=this.data[this.position>>3]??0,value=(byte>>(7-(this.position&7)))&1;this.position++;return value;}
  bits(count:number):number{let value=0;for(let i=0;i<count;i++)value=value*2+this.bit();return value;}
  skip(count:number):void{this.position+=count;}
}

export interface VorbisParser {
  readonly blocksize:readonly [number,number];
  readonly modeCount:number;
  readonly modeMask:number;
  readonly prevMask:number;
  readonly modeBlocksize:readonly number[];
  previousBlocksize:number;
}

const log2=(value:number)=>31-Math.clz32(value|1);

/** parse_setup_header: the mode block flags found by scanning the reversed setup header. Null where FFmpeg fails. */
function parseSetup(buf:Uint8Array):{modeCount:number;modeBlocksize:number[]}|null{
  if(buf.length<7||buf[0]!==5||String.fromCharCode(...buf.subarray(1,7))!=='vorbis')return null;
  const reversed=Uint8Array.from(buf).reverse();
  let gb=new Bits(reversed),gotFramingBit=0;
  while(gb.left>97){if(gb.bit()){gotFramingBit=gb.position;break;}}
  if(!gotFramingBit)return null;
  let modeCount=0,gotModeHeader=false,lastModeCount=0;
  while(gb.left>=97){
    if(gb.bits(8)>63||gb.bits(16)||gb.bits(16))break;
    gb.skip(1);modeCount++;
    if(modeCount>64)break;
    const gb0=new Bits(reversed);gb0.position=gb.position;
    if(gb0.bits(6)+1===modeCount){gotModeHeader=true;lastModeCount=modeCount;}
  }
  if(!gotModeHeader||lastModeCount>63)return null;
  modeCount=lastModeCount;
  const modeBlocksize=new Array<number>(modeCount).fill(0);
  gb=new Bits(reversed);gb.skip(gotFramingBit);
  for(let i=modeCount-1;i>=0;i--){gb.skip(40);modeBlocksize[i]=gb.bit();}
  return {modeCount,modeBlocksize};
}

/** av_vorbis_parse_init over xiph extradata (the split headers); null where FFmpeg returns NULL. */
export function createVorbisParser(extradata:Uint8Array):VorbisParser|null{
  const headers=splitXiphHeaders(extradata,30);
  if(!headers)return null;
  const id=headers[0];
  if(id.length<30||id[0]!==1||String.fromCharCode(...id.subarray(1,7))!=='vorbis'||!(id[29]!&1))return null;
  const blocksize:[number,number]=[1<<(id[28]!&15),1<<(id[28]!>>4)];
  const setup=parseSetup(headers[2]);
  if(!setup)return null;
  const modeMask=((1<<(log2(setup.modeCount-1)+1))-1)<<1;
  return {blocksize,modeCount:setup.modeCount,modeMask,prevMask:(modeMask|1)+1,modeBlocksize:setup.modeBlocksize,previousBlocksize:blocksize[setup.modeBlocksize[0]!]!};
}

/** av_vorbis_parse_reset. */
export function resetVorbisParser(parser:VorbisParser):void{parser.previousBlocksize=parser.blocksize[0];}

/**
 * av_vorbis_parse_frame_flags with a flags pointer: the duration of one packet from its first byte (buf_size 1 as the
 * Ogg demuxer calls it), or -1 (AVERROR_INVALIDDATA) for a packet whose mode is out of range.
 */
export function vorbisPacketDuration(parser:VorbisParser,first:number,flags:{value:number}):number{
  if(first&1){
    if(first===1)flags.value|=VORBIS_FLAG_HEADER;
    else if(first===3)flags.value|=VORBIS_FLAG_COMMENT;
    else if(first===5)flags.value|=VORBIS_FLAG_SETUP;
    return 0;
  }
  const mode=parser.modeCount===1?0:(first&parser.modeMask)>>1;
  if(mode>=parser.modeCount)return -1;
  let previous=parser.previousBlocksize;
  if(parser.modeBlocksize[mode])previous=parser.blocksize[(first&parser.prevMask)?1:0];
  const current=parser.blocksize[parser.modeBlocksize[mode]!]!;
  parser.previousBlocksize=current;
  return (previous+current)>>2;
}
