// SPDX-License-Identifier: LGPL-2.1-or-later
// Bounded sequential reader with the AVIOContext primitives nutdec.c uses: avio_r8/rb32/rb64, ffio_read_varlen and the running
// ffio_init_checksum/ffio_get_checksum CRC (pinned FFmpeg 946fcce0). See ../../NOTICE-NUT.
import type {ReadHandle} from '@edge-ffmpeg/core';
import {NutError,nutCrc} from './common.js';
export class NutReader {
  private buffer:Uint8Array=new Uint8Array(0);private bufferStart=0n;private checksum:number|null=null;
  position:bigint;
  constructor(private readonly input:ReadHandle,private readonly maxReadBytes:number,private readonly signal?:AbortSignal,start=0n){this.position=start;}
  get size():bigint{return this.input.size;}
  get eof():boolean{return this.position>=this.input.size;}
  seek(position:bigint):void{if(position<0n||position>this.input.size)throw new NutError('invalid-data','NUT seek outside input');this.position=position;}
  private async fill():Promise<void>{
    this.signal?.throwIfAborted();
    const remaining=this.input.size-this.position,length=Number(remaining<BigInt(this.maxReadBytes)?remaining:BigInt(this.maxReadBytes));
    if(length<=0)throw new NutError('invalid-data','Truncated NUT input');
    const chunk=await this.input.readAt(this.position,length,this.signal);this.signal?.throwIfAborted();
    if(!chunk.length||chunk.length>length)throw new NutError('invalid-data','Unexpected NUT read length');
    this.buffer=chunk;this.bufferStart=this.position;
  }
  /** Reads length bytes into a new array (the checksum covers them). */
  async bytes(length:number):Promise<Uint8Array>{
    const out=new Uint8Array(length);let filled=0;
    while(filled<length){
      const offset=this.position-this.bufferStart;
      if(offset<0n||offset>=BigInt(this.buffer.length)){await this.fill();continue;}
      const start=Number(offset),take=Math.min(length-filled,this.buffer.length-start);
      out.set(this.buffer.subarray(start,start+take),filled);filled+=take;this.position+=BigInt(take);
    }
    if(this.checksum!==null)this.checksum=nutCrc(this.checksum,out);
    return out;
  }
  async r8():Promise<number>{return (await this.bytes(1))[0]!;}
  async rb32():Promise<number>{const b=await this.bytes(4);return (b[0]!<<24|b[1]!<<16|b[2]!<<8|b[3]!)>>>0;}
  async rb64():Promise<bigint>{const b=await this.bytes(8);let v=0n;for(const byte of b)v=v<<8n|BigInt(byte);return v;}
  async rl16():Promise<number>{const b=await this.bytes(2);return b[0]!|b[1]!<<8;}
  async rl32():Promise<number>{const b=await this.bytes(4);return (b[0]!|b[1]!<<8|b[2]!<<16|b[3]!<<24)>>>0;}
  /** ffio_read_varlen: seven bits per byte while the top bit is set, wrapping as a uint64. */
  async varlen():Promise<bigint>{let value=0n,byte:number;do{byte=await this.r8();value=BigInt.asUintN(64,(value<<7n)+BigInt(byte&127));}while(byte&128);return value;}
  /** get_s. */
  async signed():Promise<bigint>{const v=BigInt.asIntN(64,await this.varlen()+1n);return v&1n?-(v>>1n):v>>1n;}
  /** Skips without reading (payloads), so the checksum must not be active. */
  skip(length:bigint):void{if(this.checksum!==null)throw new Error('NUT skip under an active checksum');this.seek(this.position+length);}
  startChecksum(seed:number|null):void{this.checksum=seed;}
  get currentChecksum():number{return this.checksum??0;}
}
