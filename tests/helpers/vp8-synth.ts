// Synthetic VP8 streams for the decoder tests. A frame is produced by "decoding" it with recording boolean decoders:
// the frame header bits are scripted from a FrameSpec (restating the vp8_decode_frame_header read order), every later
// decision is drawn at random with the probability the decoder asks for, and the recorded (bit, probability) pairs of
// each partition are then written by the libvpx boolean encoder (vp8_encode_bool / vp8_stop_encode). The resulting
// packet decodes to the same symbols, so it exercises header features (segment maps kept across frames, loop filter
// deltas, sign bias, golden/altref copies, discarded probability updates, invisible frames, profiles 1-3) and
// macroblock paths (intra in inter frames, every split, far out-of-frame vectors, huge coefficients) libvpx output
// rarely reaches.
import {Vp8Decoder,Vp8RangeCoder} from '@edge-ffmpeg/avcodec';
import type {Vp8DecodeResult} from '@edge-ffmpeg/avcodec';

export interface FrameSpec {
  readonly keyframe:boolean;readonly profile?:number;readonly show?:boolean;
  readonly width?:number;readonly height?:number;readonly hscale?:number;readonly vscale?:number;
  readonly colorspace?:number;readonly clamp?:number;
  readonly segmentation?:{readonly updateMap:boolean;readonly data?:{readonly abs:boolean;readonly quant:readonly number[];readonly lf:readonly number[]};readonly probs?:readonly (number|null)[]};
  readonly simple?:number;readonly level?:number;readonly sharpness?:number;
  readonly lfDelta?:{readonly update?:{readonly ref:readonly (number|null)[];readonly mode:readonly (number|null)[]}};
  readonly partitionsLog2?:number;
  readonly q?:{readonly yac:number;readonly ydc?:number;readonly y2dc?:number;readonly y2ac?:number;readonly uvdc?:number;readonly uvac?:number};
  readonly refreshGolden?:boolean;readonly refreshAlt?:boolean;readonly copyGolden?:number;readonly copyAlt?:number;readonly signBiasGolden?:number;readonly signBiasAlt?:number;
  readonly refreshEntropy?:boolean;readonly refreshLast?:boolean;
  /** New token probability for [type][band][ctx][token], or null to keep it. */
  readonly tokenUpdate?:(type:number,band:number,ctx:number,token:number)=>number|null;
  readonly mbskip?:number|null;
  readonly probIntra?:number;readonly probLast?:number;readonly probGolden?:number;
  readonly pred16?:readonly number[];readonly pred8?:readonly number[];
  /** New (7-bit, doubled) MV probability for [component][index], or null. */
  readonly mvUpdate?:(component:number,index:number)=>number|null;
}

/** vp8_token_update_probs and vp8_mv_update_prob are read by the decoder; the script only supplies the bits. */
function headerBits(spec:FrameSpec):number[]{
  const bits:number[]=[];
  const flag=(b:boolean|number)=>{bits.push(b?1:0);};
  const uint=(v:number,n:number)=>{for(let i=n-1;i>=0;i--)bits.push((v>>i)&1);};
  const sint=(v:number,n:number)=>{flag(v!==0);if(v!==0){uint(Math.abs(v),n);flag(v<0);}};
  if(spec.keyframe){flag(spec.colorspace??0);flag(spec.clamp??0);}
  const seg=spec.segmentation;
  flag(!!seg);
  if(seg){
    flag(seg.updateMap);flag(!!seg.data);
    if(seg.data){flag(seg.data.abs);for(let i=0;i<4;i++)sint(seg.data.quant[i]!,7);for(let i=0;i<4;i++)sint(seg.data.lf[i]!,6);}
    if(seg.updateMap)for(let i=0;i<3;i++){const p=seg.probs?.[i]??null;flag(p!==null);if(p!==null)uint(p,8);}
  }
  flag(spec.simple??0);uint(spec.level??0,6);uint(spec.sharpness??0,3);
  flag(!!spec.lfDelta);
  if(spec.lfDelta){
    const u=spec.lfDelta.update;flag(!!u);
    if(u)for(const list of [u.ref,u.mode])for(let i=0;i<4;i++){const v=list[i]??null;flag(v!==null);if(v!==null){uint(Math.abs(v),6);flag(v<0);}}
  }
  uint(spec.partitionsLog2??0,2);
  const q=spec.q??{yac:40};
  uint(q.yac,7);sint(q.ydc??0,4);sint(q.y2dc??0,4);sint(q.y2ac??0,4);sint(q.uvdc??0,4);sint(q.uvac??0,4);
  if(!spec.keyframe){
    flag(!!spec.refreshGolden);flag(!!spec.refreshAlt);
    if(!spec.refreshGolden)uint(spec.copyGolden??0,2);
    if(!spec.refreshAlt)uint(spec.copyAlt??0,2);
    flag(spec.signBiasGolden??0);flag(spec.signBiasAlt??0);
  }
  flag(spec.refreshEntropy??true);
  if(!spec.keyframe)flag(spec.refreshLast??true);
  for(let i=0;i<4;i++)for(let j=0;j<8;j++)for(let k=0;k<3;k++)for(let l=0;l<11;l++){
    const p=spec.tokenUpdate?.(i,j,k,l)??null;flag(p!==null);if(p!==null)uint(p,8);
  }
  flag(spec.mbskip!==undefined&&spec.mbskip!==null);if(spec.mbskip!==undefined&&spec.mbskip!==null)uint(spec.mbskip,8);
  if(!spec.keyframe){
    uint(spec.probIntra??160,8);uint(spec.probLast??128,8);uint(spec.probGolden??128,8);
    flag(!!spec.pred16);if(spec.pred16)for(const p of spec.pred16)uint(p,8);
    flag(!!spec.pred8);if(spec.pred8)for(const p of spec.pred8)uint(p,8);
    for(let i=0;i<2;i++)for(let j=0;j<19;j++){const p=spec.mvUpdate?.(i,j)??null;flag(p!==null);if(p!==null)uint(p>>1,7);}
  }
  return bits;
}

/** A small deterministic generator (mulberry32). */
export function rng(seed:number):()=>number{
  let a=seed>>>0;
  return ()=>{a=(a+0x6d2b79f5)>>>0;let t=a;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return ((t^(t>>>14))>>>0)/4294967296;};
}

class RecordingCoder extends Vp8RangeCoder{
  readonly decisions:number[]=[];readonly probs:number[]=[];
  constructor(buffer:Uint8Array,private readonly draw:(prob:number,coder:RecordingCoder)=>number){super(buffer);}
  override init():boolean{return true;}
  override isEnd():boolean{return false;}
  override renorm():number{return 0;}
  override getProb(prob:number):number{const bit=this.draw(prob,this);this.decisions.push(bit);this.probs.push(prob);return bit;}
}

class SynthDecoder extends Vp8Decoder{
  coders:RecordingCoder[]=[];
  forced:number[]=[];
  constructor(private readonly random:()=>number,arithmetic:'neon'|'c'){super({arithmetic});}
  protected override createCoder(buffer:Uint8Array):Vp8RangeCoder{
    const header=this.coders.length===0;
    const coder=new RecordingCoder(buffer,(prob)=>{
      if(header&&this.forced.length)return this.forced.shift()!;
      return this.random()*256<prob?0:1;
    });
    this.coders.push(coder);
    return coder;
  }
}

/** vp8_encode_bool / vp8_stop_encode (libvpx boolhuff). */
export function boolEncode(bits:readonly number[],probs:readonly number[]):Uint8Array{
  const out:number[]=[];let low=0,range=255,count=-24;
  const norm=(r:number)=>r===0?8:7-Math.floor(Math.log2(r));
  const put=(bit:number,prob:number)=>{
    const split=1+(((range-1)*prob)>>8);
    if(bit){low+=split;range-=split;}else range=split;
    let shift=norm(range);
    range<<=shift;count+=shift;
    if(count>=0){
      const offset=shift-count;
      if(((low<<(offset-1))&0x80000000)!==0){let x=out.length-1;while(x>=0&&out[x]===0xff){out[x]=0;x--;}out[x]!++;}
      out.push((low>>>(24-offset))&0xff);
      low=(low<<offset)>>>0;shift=count;low&=0xffffff;count-=8;
    }
    low=(low<<shift)>>>0;
  };
  for(let i=0;i<bits.length;i++)put(bits[i]!,probs[i]!);
  for(let i=0;i<32;i++)put(0,128);
  // Trailing zero bytes keep the decoder's refills inside the partition.
  for(let i=0;i<16;i++)out.push(0);
  return Uint8Array.from(out);
}

export interface SynthFrame {readonly packet:Uint8Array;readonly result:Vp8DecodeResult}

/** Builds packets frame by frame; the decoder state carries across frames like a real stream. */
export class Vp8Synth{
  private readonly decoder:SynthDecoder;
  private width=0;private height=0;
  constructor(seed:number,arithmetic:'neon'|'c'='c'){this.decoder=new SynthDecoder(rng(seed),arithmetic);}
  frame(spec:FrameSpec):SynthFrame{
    if(spec.keyframe){this.width=spec.width!;this.height=spec.height!;}
    const d=this.decoder;d.coders=[];d.forced=headerBits(spec);
    const profile=spec.profile??0,show=spec.show??true;
    // A stand-in packet: the tag, start code and dimensions are real; the partitions are recording coders.
    const fake=new Uint8Array(64);
    const tag=(spec.keyframe?0:1)|(profile<<1)|(show?0x10:0)|(10<<5);
    fake[0]=tag&0xff;fake[1]=(tag>>8)&0xff;fake[2]=(tag>>16)&0xff;
    if(spec.keyframe){fake.set([0x9d,0x01,0x2a],3);const w=this.width|((spec.hscale??0)<<14),h=this.height|((spec.vscale??0)<<14);fake[6]=w&0xff;fake[7]=w>>8;fake[8]=h&0xff;fake[9]=h>>8;}
    const result=d.decode(fake);
    if(d.forced.length)throw new Error(`Synthetic VP8 header script has ${d.forced.length} unread bits`);
    const [header,...parts]=d.coders;
    const first=boolEncode(header!.decisions,header!.probs);
    const encoded=parts.map(part=>boolEncode(part.decisions,part.probs));
    if(first.length>=1<<19)throw new Error('First partition too large');
    const head=spec.keyframe?10:3,sizes=3*(encoded.length-1);
    const total=head+first.length+sizes+encoded.reduce((n,p)=>n+p.length,0);
    const packet=new Uint8Array(total);
    const realTag=(spec.keyframe?0:1)|(profile<<1)|(show?0x10:0)|(first.length<<5);
    packet[0]=realTag&0xff;packet[1]=(realTag>>8)&0xff;packet[2]=(realTag>>16)&0xff;
    if(spec.keyframe)packet.set(fake.subarray(3,10),3);
    let at=head;packet.set(first,at);at+=first.length;
    for(let i=0;i<encoded.length-1;i++){const n=encoded[i]!.length;packet[at++]=n&0xff;packet[at++]=(n>>8)&0xff;packet[at++]=(n>>16)&0xff;}
    for(const part of encoded){packet.set(part,at);at+=part.length;}
    return {packet,result};
  }
}

/** A minimal IVF file (ivfenc.c layout) around packets with consecutive pts. */
export function synthIvf(packets:readonly Uint8Array[],width:number,height:number,timeBase:{num:number;den:number}={num:1,den:10},pts?:readonly number[]):Uint8Array{
  const total=32+packets.reduce((n,p)=>n+12+p.length,0),out=new Uint8Array(total),view=new DataView(out.buffer);
  out.set([0x44,0x4b,0x49,0x46]);view.setUint16(6,32,true);out.set([0x56,0x50,0x38,0x30],8);
  view.setUint16(12,width,true);view.setUint16(14,height,true);view.setUint32(16,timeBase.den,true);view.setUint32(20,timeBase.num,true);view.setUint32(24,packets.length,true);
  let at=32;
  packets.forEach((packet,index)=>{view.setUint32(at,packet.length,true);view.setBigUint64(at+4,BigInt(pts?.[index]??index),true);out.set(packet,at+12);at+=12+packet.length;});
  return out;
}
