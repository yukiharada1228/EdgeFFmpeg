// Synthesized WavPack streams for the decoder paths the Native wavpack encoder never writes: hybrid (lossy) blocks with
// and without hybrid bitrate/balance, hybrid 32-bit INT32INFO clipping, float extra bits with every FLOATINFO flag,
// odd/long sub-block sizes, unknown and ignorable sub-blocks, custom sample rates, zero-sample blocks and multi-block
// frames. The metadata is well formed; the bitstream payloads are seeded pseudo-random bits (biased toward short unary
// codes), which the decoder reads deterministically: Native does not check the block CRCs by default.
export interface WavpackSynthOptions {
  readonly seed:number;
  readonly blocks:number;
  readonly samples:number;
  /** Channels coded per frame: 'mono', 'stereo', 'false-stereo' (mono data in a stereo block) or an array of blocks. */
  readonly layout:'mono'|'stereo'|'false-stereo'|{readonly blocks:readonly ('mono'|'stereo')[];readonly mask:number};
  /** 8/16/24/32-bit integers or binary32 floats. */
  readonly bits:8|16|24|32|'float';
  readonly hybrid?:boolean;readonly hybridBitrate?:boolean;readonly hybridBalance?:boolean;
  readonly joint?:boolean;
  /** Header shift field (flags bits 13-17) added to post_shift. */
  readonly shift?:number;
  /** INT32INFO [sent bits, zeros shift, ones shift, dups shift] for 32-bit streams. */
  readonly int32?:readonly [number,number,number,number];
  /** FLOATINFO flags (WV_FLT_*), shift and max exponent. */
  readonly float?:{readonly flags:number;readonly shift:number;readonly maxExp:number};
  /** Append an EXTRABITS sub-block of random bits. */
  readonly extraBits?:boolean;
  /** Probability of a one bit in the payloads. */
  readonly oneProbability?:number;
  /** Header sample rate index, or a custom rate written as ID_SAMPLE_RATE (index 15). */
  readonly sampleRate?:number;
  /** Pad the sub-blocks with an odd-sized unknown sub-block, an ignorable one and a long-size DATA header. */
  readonly oddities?:boolean;
  /** Insert a zero-sample block before the first and after the second frame. */
  readonly zeroBlocks?:boolean;
  readonly version?:number;
}
const RATES=[6000,8000,9600,11025,12000,16000,22050,24000,32000,44100,48000,64000,88200,96000,192000];
function rng(seed:number){let s=(seed*2654435761+0x9e3779b9)>>>0;return ()=>{s^=s<<13;s>>>=0;s^=s>>>17;s^=s<<5;s>>>=0;return s/4294967296;};}
class Writer {
  bytes:number[]=[];
  u8(v:number){this.bytes.push(v&255);}
  le16(v:number){this.u8(v);this.u8(v>>8);}
  le24(v:number){this.le16(v);this.u8(v>>16);}
  le32(v:number){this.le16(v);this.le16(v>>>16);}
  /** A metadata sub-block: id, size in words (long form above 255 words or when forced), payload, odd pad. */
  sub(id:number,payload:number[],forceLong=false){
    const odd=payload.length&1,words=(payload.length+odd)>>1,long=forceLong||words>255;
    this.u8(id|(odd?0x40:0)|(long?0x80:0));
    if(long)this.le24(words);else this.u8(words);
    for(const b of payload)this.u8(b);
    if(odd)this.u8(0);
  }
}
const le16=(v:number)=>[v&255,v>>8&255];
export function synthesizeWavpack(options:WavpackSynthOptions):Uint8Array{
  const random=rng(options.seed),p1=options.oneProbability??0.25,out:number[]=[];
  const int=(lo:number,hi:number)=>lo+Math.floor(random()*(hi-lo+1));
  const bitsBytes=(count:number)=>{const bytes:number[]=[];for(let i=0;i<count;i++){let b=0;for(let k=0;k<8;k++)if(random()<p1)b|=1<<k;bytes.push(b);}return bytes;};
  const layoutBlocks=typeof options.layout==='string'?[options.layout]:options.layout.blocks;
  const rate=options.sampleRate??44100,rateIndex=RATES.indexOf(rate),custom=rateIndex<0;
  let blockIdx=0;
  const totalSamples=options.blocks*options.samples;
  const header=(body:number[],samples:number,flags:number,idx:number)=>{
    const w=new Writer();
    w.u8(0x77);w.u8(0x76);w.u8(0x70);w.u8(0x6b);w.le32(body.length+24);w.le16(options.version??0x410);w.u8(0);w.u8(0);w.le32(totalSamples);w.le32(idx);w.le32(samples);w.le32(flags);w.le32(int(0,0xffffffff));
    return [...w.bytes,...body];
  };
  const zeroBlock=()=>{out.push(...header([2,1,0,0],0,0x1800,blockIdx));};
  for(let frame=0;frame<options.blocks;frame++){
    if(options.zeroBlocks&&(frame===0||frame===2))zeroBlock();
    for(let b=0;b<layoutBlocks.length;b++){
      const kind=layoutBlocks[b],mono=kind==='mono'||options.layout==='false-stereo',stereoIn=kind==='stereo'&&options.layout!=='false-stereo';
      let flags=(options.bits==='float'?3:options.bits/8-1)|(options.bits==='float'?0x80:0)|(options.bits===32&&options.int32?0x100:0);
      if(mono&&options.layout!=='false-stereo')flags|=0x4;
      if(options.layout==='false-stereo')flags|=0x40000000;
      if(options.hybrid)flags|=0x8;
      if(options.hybridBitrate)flags|=0x200;
      if(options.hybridBalance)flags|=0x400;
      if(options.joint&&stereoIn)flags|=0x10;
      if(b===0)flags|=0x800;
      if(b===layoutBlocks.length-1)flags|=0x1000;
      flags|=(options.shift??0)<<13;
      flags|=(custom?15:rateIndex)<<23;
      flags>>>=0;
      const w=new Writer(),channels=stereoIn?2:1;
      if(options.oddities){w.sub(0x11,[int(0,255),int(0,255),int(0,255)]);w.sub(0x3f,[1,2]);}
      const terms=int(1,8),values=[18,17,1,2,3,4,5,6,7,8,-1,-2,-3,-5];
      const termBytes:number[]=[];const chosen:number[]=[];
      for(let t=0;t<terms;t++){let v=values[int(0,values.length-1)]!;if(!stereoIn&&v<0)v=int(1,8);chosen.push(v);termBytes.push(((v+5)&0x1f)|(int(0,7)<<5));}
      w.sub(2,termBytes);
      const weights:number[]=[];for(let t=0;t<terms;t++)for(let c=0;c<channels;c++)weights.push(int(-32,32)&255);
      w.sub(3,weights);
      // DECSAMPLES in the decoder's order: terms from last to first.
      const samples:number[]=[];
      for(let t=terms-1;t>=0;t--){
        const v=chosen[t]!,count=v>8?2*channels:v<0?2:v*channels;
        for(let k=0;k<count;k++)samples.push(...le16(int(-0x500,0x500)&0xffff));
      }
      w.sub(4,samples);
      const entropy:number[]=[];for(let c=0;c<channels;c++)for(let k=0;k<3;k++)entropy.push(...le16(int(0x300,0x800)));
      w.sub(5,entropy);
      if(options.hybrid){
        const hybrid:number[]=[];
        if(options.hybridBitrate)for(let c=0;c<channels;c++)hybrid.push(...le16(int(0x200,0x900)));
        for(let c=0;c<channels;c++)hybrid.push(...le16(int(0x200,0xa00)));
        for(let c=0;c<channels;c++)hybrid.push(...le16(int(-0x200,0x200)&0xffff));
        w.sub(6,hybrid);
      }
      if(options.bits===32&&options.int32)w.sub(9,[...options.int32]);
      if(options.float)w.sub(8,[options.float.flags,options.float.shift,options.float.maxExp,0]);
      if(custom&&b===0)w.sub(0x27,[rate&255,rate>>8&255,rate>>16&255]);
      if(b===0&&typeof options.layout!=='string'){const count=layoutBlocks.reduce((n,k)=>n+(k==='stereo'?2:1),0);w.sub(0xd,[count,options.layout.mask&255,options.layout.mask>>8&255,options.layout.mask>>16&255]);}
      if(options.extraBits)w.sub(0xc,bitsBytes(4+Math.ceil(options.samples*channels*40/8)));
      w.sub(0xa,bitsBytes(options.samples*channels*3+int(0,5)),options.oddities);
      out.push(...header(w.bytes,options.samples,flags,blockIdx));
    }
    blockIdx+=options.samples;
  }
  return Uint8Array.from(out);
}
