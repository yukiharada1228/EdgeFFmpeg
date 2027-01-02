// SPDX-License-Identifier: LGPL-2.1-or-later
// The MPEG program stream demuxer of pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/mpeg.c,
// scoped to DVD LPCM audio: mpegps_probe, mpegps_read_header (the IMKH/Sofdec signatures), find_next_start_code,
// mpegps_psm_parse, mpegps_read_pes_header (pack, system, padding and private stream 2 packets with the Sofdec/DVD
// navigation detection, MPEG-1 and MPEG-2 PES headers, the private stream 1 substream id) and mpegps_read_packet (the
// three private stream 1 sub-header bytes, the pcm_dvd/MLP test on the LPCM header, the stream table). It does I/O
// through a ReadHandle window. The CLI route (./mpegps-pcm-dvd.ts) decodes its pcm_dvd packets. See ../NOTICE-MPEGPS.
import type {ReadHandle} from '@edge-ffmpeg/core';

export class MpegPsInputError extends Error {constructor(readonly code:'unsupported'|'invalid-data'|'resource-limit',message:string){super(message);this.name='MpegPsInputError';}}
const PACK_START_CODE=0x1ba,SYSTEM_HEADER_START_CODE=0x1bb,PROGRAM_STREAM_MAP=0x1bc,PRIVATE_STREAM_1=0x1bd,PADDING_STREAM=0x1be,PRIVATE_STREAM_2=0x1bf,AUDIO_ID=0x1c0,VIDEO_ID=0x1e0;
const MAX_SYNC_SIZE=100000;
/** AV_NOPTS_VALUE. */
export const MPEG_PS_INPUT_NOPTS=null;

/** check_pes on a probe buffer (bytes past the end read as zero, as the padded AVProbeData does). */
function checkPes(buf:Uint8Array,p:number,end:number):boolean{
 const at=(i:number)=>i<buf.length?buf[i]!:0;
 const pes2=(at(p+3)&0xc0)===0x80&&(at(p+4)&0xc0)!==0x40&&((at(p+4)&0xc0)===0x00||(at(p+4)&0xc0)>>2===(at(p+6)&0xf0));
 for(p+=3;p<end&&at(p)===0xff;p++);
 if((at(p)&0xc0)===0x40)p+=2;
 let pes1:boolean;
 if((at(p)&0xf0)===0x20)pes1=(at(p)&at(p+2)&at(p+4)&1)===1;
 else if((at(p)&0xf0)===0x30)pes1=(at(p)&at(p+2)&at(p+4)&at(p+5)&at(p+7)&at(p+9)&1)===1;
 else pes1=at(p)===0x0f;
 return pes1||pes2;
}
const checkPackHeader=(buf:Uint8Array,p:number)=>{const b=p+1<buf.length?buf[p+1]!:0;return (b&0xc0)===0x40||(b&0xf0)===0x20;};
/** mpegps_probe (AVPROBE_SCORE_EXTENSION 50). */
export function mpegPsProbe(buf:Uint8Array):number{
 let code=0xffffffff,sys=0,pspack=0,priv1=0,vid=0,audio=0,invalid=0,score=0,endpes=0;
 const size=buf.length,at=(i:number)=>i<buf.length?buf[i]!:0;
 for(let i=0;i<size;i++){
  code=((code<<8)+buf[i]!)>>>0;
  if((code&0xffffff00)>>>0===0x100){
   const len=at(i+1)<<8|at(i+2),pes=endpes<=i&&checkPes(buf,i,size),pack=checkPackHeader(buf,i);
   if(len>2147483647-i)break;
   if(code===SYSTEM_HEADER_START_CODE)sys++;
   else if(code===PACK_START_CODE&&pack)pspack++;
   else if((code&0xf0)===VIDEO_ID&&pes){endpes=i+len;vid++;}
   else if((code&0xe0)===AUDIO_ID&&pes){audio++;i+=len;}
   else if(code===PRIVATE_STREAM_1&&pes){priv1++;i+=len;}
   else if(code===0x1fd&&pes)vid++;
   else if((code&0xf0)===VIDEO_ID&&!pes)invalid++;
   else if((code&0xe0)===AUDIO_ID&&!pes)invalid++;
   else if(code===PRIVATE_STREAM_1&&!pes)invalid++;
  }
 }
 if(vid+audio>invalid+1)score=25;
 if(sys>invalid&&sys*9<=pspack*10)return audio>12||vid>3||pspack>2?52:25+(audio+vid+pspack>1?1:0);
 if(pspack>invalid&&(priv1+vid+audio)*10>=pspack*9)return pspack>2?52:25;
 if((vid?1:0)^(audio?1:0)&&(audio>4||vid>1)&&!sys&&!pspack&&size>2048&&vid+audio>invalid)return audio>12||vid>6+2*invalid?51:25;
 return score;
}

/** A windowed AVIOContext over a ReadHandle: avio_r8 returns 0 past the end and sets eof, as avio does. */
class PsByteReader {
 private cache:Uint8Array=new Uint8Array(0);private cacheStart=0n;position=0n;eof=false;
 constructor(private readonly source:ReadHandle,private readonly window:number,private readonly signal:AbortSignal){}
 get size(){return this.source.size;}
 private async fill():Promise<boolean>{
  if(this.position>=this.source.size){this.eof=true;return false;}
  const want=this.source.size-this.position<BigInt(this.window)?Number(this.source.size-this.position):this.window;
  const bytes=await this.source.readAt(this.position,want,this.signal);this.signal.throwIfAborted();
  if(!(bytes instanceof Uint8Array)||bytes.length<1||bytes.length>want)throw new MpegPsInputError('invalid-data','Unexpected MPEG program stream read length');
  this.cache=bytes;this.cacheStart=this.position;return true;
 }
 async r8():Promise<number>{
  const offset=this.position-this.cacheStart;
  if(offset<0n||offset>=BigInt(this.cache.length)){if(!await this.fill())return 0;}
  const value=this.cache[Number(this.position-this.cacheStart)]!;this.position++;return value;
 }
 async rb16():Promise<number>{const a=await this.r8();return a<<8|await this.r8();}
 async rb24():Promise<number>{const a=await this.rb16();return a<<8|await this.r8();}
 async read(length:number):Promise<Uint8Array>{
  const out=new Uint8Array(length);let filled=0;
  while(filled<length){
   const offset=this.position-this.cacheStart;
   if(offset<0n||offset>=BigInt(this.cache.length)){if(!await this.fill())break;continue;}
   const at=Number(offset),take=Math.min(length-filled,this.cache.length-at);out.set(this.cache.subarray(at,at+take),filled);filled+=take;this.position+=BigInt(take);
  }
  return filled===length?out:out.subarray(0,filled);
 }
 skip(count:number):void{this.position+=BigInt(count);if(this.position<0n)this.position=0n;}
 seek(position:bigint):void{this.position=position;this.eof=false;}
 /** avio_feof: set once a read ran past the end. */
 feof():boolean{return this.eof;}
}
/** ff_parse_pes_pts. */
const parsePts=(b:Uint8Array)=>BigInt(b[0]!&0x0e)<<29n|BigInt(((b[1]!<<8|b[2]!)>>1))<<15n|BigInt((b[3]!<<8|b[4]!)>>1);
/** The codec mpegps_read_packet assigns to a new stream (the scoped names; others carry the FFmpeg codec name). */
export type MpegPsInputCodec='pcm_dvd'|'mlp'|'truehd'|'ac3'|'dts'|'mp2'|'mpeg2video'|'dvd_nav_packet'|'dvd_subtitle'|'other';
export interface MpegPsInputPacket {
 /** st->id: the start code, the private stream 1 substream id, or the extended id. */
 readonly id:number;readonly codec:MpegPsInputCodec;readonly kind:'audio'|'video'|'subtitle'|'data';
 readonly data:Uint8Array;readonly pts:bigint|null;readonly dts:bigint|null;readonly pos:bigint;
}
/**
 * One program stream input read the way mpegps_read_header/mpegps_read_packet deliver it. Streams are created as their
 * first packet appears (AVFMTCTX_NOHEADER). A program stream map is parsed but its stream types are refused when they
 * would change a stream's codec.
 */
export class MpegPsInput {
 private readonly reader:PsByteReader;private headerState=0xff;private sofdec=0;private dvd=false;private imkhCctv=false;private rawAc3=false;
 private readonly psmEsType=new Uint8Array(256);private readonly streams=new Map<number,{codec:MpegPsInputCodec;kind:MpegPsInputPacket['kind']}>();
 private constructor(source:ReadHandle,private readonly options:{readonly maxReadBytes:number;readonly maxPacketBytes:number;readonly signal:AbortSignal}){this.reader=new PsByteReader(source,Math.max(4096,options.maxReadBytes),options.signal);}
 /** mpegps_read_header. */
 static async open(source:ReadHandle,options:{readonly maxReadBytes:number;readonly maxPacketBytes:number;readonly signal:AbortSignal}):Promise<MpegPsInput>{
  const input=new MpegPsInput(source,options);
  // avio_get_str(pb, 6, ...): up to 6 bytes, stopping after a NUL.
  let text='';for(let i=0;i<6;i++){const c=await input.reader.r8();if(!c)break;text+=String.fromCharCode(c);}
  if(text.startsWith('IMKH'))input.imkhCctv=true;
  else if(text==='Sofdec')input.sofdec=1;
  else input.reader.seek(0n);
  if(input.imkhCctv||input.sofdec>0)throw new MpegPsInputError('unsupported','IMKH CCTV and Sofdec program streams are not supported');
  return input;
 }
 private async findNextStartCode(size:{n:number}):Promise<number>{
  let state=this.headerState;
  while(size.n>0){
   if(this.reader.feof())break;
   const v=await this.reader.r8();size.n--;
   if(state===0x000001){state=((state<<8)|v)&0xffffff;this.headerState=state;return state;}
   state=((state<<8)|v)&0xffffff;
  }
  this.headerState=state;return -1;
 }
 private async psmParse():Promise<void>{
  const psmLength=await this.reader.rb16();await this.reader.r8();await this.reader.r8();
  const psInfoLength=await this.reader.rb16();this.reader.skip(psInfoLength);await this.reader.rb16();
  let esMapLength=psmLength-psInfoLength-10;
  while(esMapLength>=4){
   const type=await this.reader.r8(),esId=await this.reader.r8(),esInfoLength=await this.reader.rb16();
   this.psmEsType[esId]=type;this.reader.skip(esInfoLength);esMapLength-=4+esInfoLength;
  }
  await this.reader.rb16();await this.reader.rb16();
 }
 /** mpegps_read_pes_header: null at EOF. */
 private async readPesHeader():Promise<{len:number;startcode:number;pts:bigint|null;dts:bigint|null;pos:bigint}|null>{
  let lastSync=this.reader.position;
  errorRedo:for(;;){
   this.reader.seek(lastSync);
   redo:for(;;){
    this.options.signal.throwIfAborted();
    this.headerState=0xff;
    const size={n:MAX_SYNC_SIZE};
    let startcode=await this.findNextStartCode(size);
    lastSync=this.reader.position;
    if(startcode<0){if(this.reader.feof())return null;continue redo;}
    if(startcode===PACK_START_CODE||startcode===SYSTEM_HEADER_START_CODE)continue redo;
    if(startcode===PADDING_STREAM){this.reader.skip(await this.reader.rb16());continue redo;}
    if(startcode===PRIVATE_STREAM_2){
     if(!this.sofdec){
      const len=await this.reader.rb16(),buf=await this.reader.read(len);
      if(buf.length!==len)this.reader.skip(len-buf.length);
      else{
       let p=-1;if(len>=6)for(let i=0;i<len-5;i++)if(buf[i]===0x53){p=i;break;}
       if(p>=0)this.sofdec=String.fromCharCode(...buf.subarray(p+1,p+6))==='ofdec'?1:0;
       this.sofdec-=this.sofdec?0:1;
       if(this.sofdec<0){
        const bcd=(b:number)=>(b>>4)*10+(b&0x0f);
        if(len===980&&buf[0]===0){
         const startPts=(buf[0x0d]!<<24|buf[0x0e]!<<16|buf[0x0f]!<<8|buf[0x10]!)>>>0,endPts=(buf[0x11]!<<24|buf[0x12]!<<16|buf[0x13]!<<8|buf[0x14]!)>>>0;
         this.dvd=bcd(buf[0x19]!)<=23&&bcd(buf[0x1a]!)<=59&&bcd(buf[0x1b]!)<=59&&(buf[0x19]!&0x0f)<10&&(buf[0x1a]!&0x0f)<10&&(buf[0x1b]!&0x0f)<10&&endPts>=startPts;
        }else if(len===1018&&buf[0]===1){
         this.dvd=bcd(buf[0x1d]!)<=23&&bcd(buf[0x1e]!)<=59&&bcd(buf[0x1f]!)<=59&&(buf[0x1d]!&0x0f)<10&&(buf[0x1e]!&0x0f)<10&&(buf[0x1f]!&0x0f)<10;
        }
       }
      }
      if(this.sofdec>0)throw new MpegPsInputError('unsupported','Sofdec program streams are not supported');
      if(!this.dvd)continue redo;
      this.reader.skip(-(len+2));
     }else if(!this.dvd){this.reader.skip(await this.reader.rb16());continue redo;}
    }
    if(startcode===PROGRAM_STREAM_MAP){await this.psmParse();continue redo;}
    if(!(startcode>=0x1c0&&startcode<=0x1df||startcode>=0x1e0&&startcode<=0x1ef||startcode===0x1bd||startcode===PRIVATE_STREAM_2||startcode===0x1fd))continue redo;
    const pos=this.reader.position-4n;
    let len=await this.reader.rb16(),pts:bigint|null=null,dts:bigint|null=null;
    if(startcode!==PRIVATE_STREAM_2){
     let c:number;
     for(;;){if(len<1)continue errorRedo;c=await this.reader.r8();len--;if(c!==0xff)break;}
     if((c&0xc0)===0x40){await this.reader.r8();c=await this.reader.r8();len-=2;}
     if((c&0xe0)===0x20){
      const b=await this.reader.read(4);if(b.length<4)pts=null;else pts=parsePts(Uint8Array.of(c,...b));
      dts=pts;len-=4;
      if(c&0x10){const d=await this.reader.read(5);dts=d.length<5?null:parsePts(d);len-=5;}
     }else if((c&0xc0)===0x80){
      let flags=await this.reader.r8(),headerLen=await this.reader.r8();len-=2;
      if(headerLen>len)continue errorRedo;
      len-=headerLen;
      if(flags&0x80){
       const b=await this.reader.read(5);dts=pts=b.length<5?null:parsePts(b);headerLen-=5;
       if(flags&0x40){const d=await this.reader.read(5);dts=d.length<5?null:parsePts(d);headerLen-=5;}
      }
      if(flags&0x3f&&headerLen===0)flags&=0xc0;
      if(flags&0x01){
       let pesExt=await this.reader.r8();headerLen--;
       let skip=(pesExt>>4)&0xb;skip+=skip&0x9;
       if(pesExt&0x40||skip>headerLen){pesExt=0;skip=0;}
       this.reader.skip(skip);headerLen-=skip;
       if(pesExt&0x01){
        const ext2=await this.reader.r8();headerLen--;
        if((ext2&0x7f)>0){const idExt=await this.reader.r8();if((idExt&0x80)===0)startcode=((startcode&0xff)<<8)|idExt;headerLen--;}
       }
      }
      if(headerLen<0)continue errorRedo;
      this.reader.skip(headerLen);
     }else if(c!==0xf)continue redo;
    }
    if(startcode===PRIVATE_STREAM_1){
     startcode=await this.reader.r8();this.rawAc3=false;
     if(startcode===0x0b){if(await this.reader.r8()===0x77){startcode=0x80;this.rawAc3=true;this.reader.skip(-2);}else this.reader.skip(-1);}
     else len--;
    }
    if(len<0)continue errorRedo;
    return {len,startcode,pts,dts,pos};
   }
  }
 }
 /** mpegps_read_packet: the next packet of any stream, null at EOF. */
 async readPacket():Promise<MpegPsInputPacket|null>{
  for(;;){
   const header=await this.readPesHeader();if(!header)return null;
   let {len}=header;const {startcode,pts,dts,pos}=header;let pcmDvd=false;
   if(startcode>=0x80&&startcode<=0xcf){
    if(len<4){this.reader.skip(len);continue;}
    if(!this.rawAc3){
     this.reader.skip(3);len-=3;
     if(startcode>=0xb0&&startcode<=0xbf){await this.reader.r8();len--;}
     else if(startcode>=0xa0&&startcode<=0xaf){pcmDvd=((await this.reader.rb24())&0xff)===0x80;this.reader.skip(-3);}
    }
   }
   let stream=this.streams.get(startcode);
   if(!stream){
    const esType=this.psmEsType[startcode&0xff]!;
    if(esType)throw new MpegPsInputError('unsupported','MPEG program streams with a program stream map are not supported');
    let codec:MpegPsInputCodec|null=null,kind:MpegPsInputPacket['kind']='audio';
    if(startcode>=0x1e0&&startcode<=0x1ef){codec='mpeg2video';kind='video';}
    else if(startcode===PRIVATE_STREAM_2){codec='dvd_nav_packet';kind='data';}
    else if(startcode>=0x1c0&&startcode<=0x1df)codec='mp2';
    else if(startcode>=0x80&&startcode<=0x87)codec='ac3';
    else if(startcode>=0x88&&startcode<=0x8f||startcode>=0x98&&startcode<=0x9f)codec='dts';
    else if(startcode>=0xa0&&startcode<=0xaf)codec=pcmDvd?'pcm_dvd':'mlp';
    else if(startcode>=0xb0&&startcode<=0xbf)codec='truehd';
    else if(startcode>=0xc0&&startcode<=0xcf)codec='ac3';
    else if(startcode>=0x20&&startcode<=0x3f){codec='dvd_subtitle';kind='subtitle';}
    else if(startcode>=0xfd55&&startcode<=0xfd5f||startcode===0x69||startcode===0x49){codec='other';kind=startcode>=0xfd55?'video':'subtitle';}
    if(codec===null){this.reader.skip(len);continue;}
    stream={codec,kind};this.streams.set(startcode,stream);
   }
   if(len>this.options.maxPacketBytes)throw new MpegPsInputError('resource-limit','MPEG program stream packet exceeds the buffer budget');
   if(startcode>=0xa0&&startcode<=0xaf&&stream.codec==='mlp'){if(len<6){this.reader.skip(len);continue;}this.reader.skip(6);len-=6;}
   const data=await this.reader.read(len);
   return {id:startcode,codec:stream.codec,kind:stream.kind,data,pts,dts,pos};
  }
 }
}
