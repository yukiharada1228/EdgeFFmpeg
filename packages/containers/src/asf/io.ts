// SPDX-License-Identifier: LGPL-2.1-or-later
// AVIOContext read semantics used by the scoped port of libavformat/asfdec_f.c (pinned FFmpeg 946fcce0). See NOTICE-ASF.
import type {ReadHandle} from '@edge-ffmpeg/core';
export type AsfErrorCode='invalid-data'|'unsupported'|'resource-limit';
/** `native` carries the exit status the reference ffmpeg returns for the same input, when it refuses it too. */
export class AsfError extends Error {constructor(readonly code:AsfErrorCode,message:string,readonly native?:number){super(message);}}
/**
 * Sequential reader with the AVIOContext behaviour asfdec_f.c relies on: avio_r8/avio_rlN return 0 at end of file and
 * set eof_reached, avio_read returns a short count, a successful avio_seek clears eof_reached and may land beyond the end.
 * Reads go through a bounded window refilled with readAt requests of at most maxReadBytes.
 */
export class AsfIo {
  readonly size:bigint;
  pos=0n;
  eof=false;
  private window=new Uint8Array(0);
  private windowStart=0n;
  private readonly windowBytes:number;
  constructor(private readonly source:ReadHandle,private readonly maxReadBytes:number,private readonly signal?:AbortSignal,windowBytes=65536){
    if(!Number.isSafeInteger(maxReadBytes)||maxReadBytes<1)throw new AsfError('resource-limit','Invalid ASF read budget');
    if(typeof source.size!=='bigint'||source.size<0n)throw new AsfError('invalid-data','Invalid ASF input size');
    this.size=source.size;this.windowBytes=Math.max(1,windowBytes);
  }
  private async fill(position:bigint):Promise<boolean>{
    if(position>=this.size)return false;
    if(position>=this.windowStart&&position<this.windowStart+BigInt(this.window.length))return true;
    const remaining=this.size-position,length=Number(remaining<BigInt(this.windowBytes)?remaining:BigInt(this.windowBytes)),bytes=new Uint8Array(length);
    let filled=0;
    while(filled<length){
      this.signal?.throwIfAborted();
      const requested=Math.min(length-filled,this.maxReadBytes),chunk=await this.source.readAt(position+BigInt(filled),requested,this.signal);
      this.signal?.throwIfAborted();
      if(!chunk.length||chunk.length>requested)throw new AsfError('invalid-data','Unexpected ASF read length');
      bytes.set(chunk,filled);filled+=chunk.length;
    }
    this.window=bytes;this.windowStart=position;return true;
  }
  /** avio_r8 */
  async r8():Promise<number>{
    if(!await this.fill(this.pos)){this.eof=true;return 0;}
    const value=this.window[Number(this.pos-this.windowStart)]!;this.pos++;return value;
  }
  async rl16():Promise<number>{const a=await this.r8();return a|(await this.r8())<<8;}
  async rl32():Promise<number>{const a=await this.rl16();return (a|(await this.rl16())<<16)>>>0;}
  async rl64():Promise<bigint>{const a=await this.rl32();return BigInt(a)|BigInt(await this.rl32())<<32n;}
  /** avio_read: the bytes actually read (short at end of file, which also sets eof). */
  async read(length:number):Promise<Uint8Array>{
    const out=new Uint8Array(length);let filled=0;
    while(filled<length){
      if(!await this.fill(this.pos)){this.eof=true;break;}
      const offset=Number(this.pos-this.windowStart),count=Math.min(length-filled,this.window.length-offset);
      out.set(this.window.subarray(offset,offset+count),filled);filled+=count;this.pos+=BigInt(count);
    }
    return filled===length?out:out.slice(0,filled);
  }
  /** avio_seek(SEEK_SET) on a seekable file: always succeeds for non-negative targets and clears eof_reached. */
  seek(position:bigint):void{if(position<0n)throw new AsfError('invalid-data','Negative ASF seek');this.pos=position;this.eof=false;}
  /** avio_skip; a zero skip leaves eof_reached untouched, as avio_seek(SEEK_CUR, 0) returns early. */
  skip(count:bigint|number):void{const delta=BigInt(count);if(delta!==0n)this.seek(this.pos+delta);}
  /** ff_get_guid: 16 bytes, or all zeros when fewer remain. */
  async guid():Promise<Uint8Array>{const bytes=await this.read(16);return bytes.length===16?bytes:new Uint8Array(16);}
  /** avio_get_str16le: UTF-16LE to UTF-8 bytes, stopping at NUL; returns the byte count consumed. */
  async str16le(maxlen:number,buflen:number):Promise<{readonly bytes:Uint8Array;readonly consumed:number}>{
    const out:number[]=[];let ret=0;
    const unit=async()=>(ret+=2)<=maxlen?await this.rl16():0;
    while(ret+1<maxlen){
      let ch=await unit();
      const hi=ch-0xd800;
      if(hi>=0&&hi<0x800){const low=(await unit())-0xdc00;if(low<0||low>0x3ff||hi>0x3ff)break;ch=low+(hi<<10)+0x10000;}
      if(!ch)break;
      for(const byte of utf8(ch))if(out.length<buflen-1)out.push(byte);
    }
    return {bytes:Uint8Array.from(out),consumed:ret};
  }
}
/** PUT_UTF8 for one code point (no validation, as libavutil). */
export function utf8(ch:number):number[]{
  if(ch<0x80)return [ch];
  if(ch<0x800)return [0xc0|ch>>6,0x80|ch&0x3f];
  if(ch<0x10000)return [0xe0|ch>>12,0x80|ch>>6&0x3f,0x80|ch&0x3f];
  return [0xf0|ch>>18,0x80|ch>>12&0x3f,0x80|ch>>6&0x3f,0x80|ch&0x3f];
}
