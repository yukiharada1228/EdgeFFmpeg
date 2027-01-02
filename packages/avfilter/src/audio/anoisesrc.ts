// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/asrc_anoisesrc.c, libavutil/lfg.c and libavutil/md5.c. See ../../NOTICE-ANOISESRC.
import {parseTimeDuration} from '@edge-ffmpeg/avutil';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {AudioFilterError} from './descriptor.js';
import {fma} from './native-arithmetic.js';
import {audioOptionValue} from './native-options.js';
import type {AudioOptionSpec} from './native-options.js';
import {filterOptions,VideoFilterSyntaxError} from '../video-syntax.js';
/** Parsed anoisesrc options (asrc_anoisesrc.c AVOptions, native defaults and ranges). */
export interface AudioNoiseSourceStep {
  readonly name:'anoisesrc';
  readonly sampleRate:number;readonly amplitude:number;
  /** Microseconds; 0 is infinite. */
  readonly duration:bigint;
  /** 0 white, 1 pink, 2 brown, 3 blue, 4 violet, 5 velvet. */
  readonly color:number;
  /** -1 draws av_get_random_seed() at configuration. */
  readonly seed:number;
  readonly samples:number;readonly density:number;
}
const INT_MAX=2147483647,UINT_MAX=4294967295;
const specs:Readonly<Record<string,AudioOptionSpec>>={
  sample_rate:{kind:'int',min:15,max:INT_MAX,defaultValue:48000},amplitude:{kind:'double',min:0,max:1,defaultValue:1},
  color:{kind:'int',min:0,max:5,defaultValue:0,constants:{white:0,pink:1,brown:2,blue:3,violet:4,velvet:5}},
  seed:{kind:'int',min:-1,max:UINT_MAX,defaultValue:-1},nb_samples:{kind:'int',min:1,max:INT_MAX,defaultValue:1024},density:{kind:'double',min:0,max:1,defaultValue:0.05}
};
const aliases:Readonly<Record<string,string>>={r:'sample_rate',a:'amplitude',d:'duration',colour:'color',c:'color',s:'seed',n:'nb_samples'};
/** Shorthand order: AVOption declaration order without the aliases that follow their option. */
const shorthand=['sample_rate','amplitude','duration','color','seed','nb_samples','density'];
/** Parses `anoisesrc` or `anoisesrc=<options>` as libavfilter does for the source filter's options. */
export function parseAnoisesrc(text:string):AudioNoiseSourceStep{
  if(text!=='anoisesrc'&&!text.startsWith('anoisesrc='))throw new AudioFilterError(`Unsupported audio source: ${text}`);
  const values:Record<string,number|bigint>={sample_rate:48000,amplitude:1,duration:0n,color:0,seed:-1,nb_samples:1024,density:0.05};
  if(text!=='anoisesrc'){
    let options;
    try{options=filterOptions(text.slice(10),shorthand,rest=>new AudioFilterError(`No anoisesrc option name near ${rest}`));}
    catch(error){if(error instanceof VideoFilterSyntaxError)throw new AudioFilterError(`Invalid anoisesrc options: ${error.message}`);throw error;}
    for(const option of options){
      const key=aliases[option.key]??option.key;
      if(key==='duration'){
        // AV_OPT_TYPE_DURATION: av_parse_time(duration=1) in microseconds, range [0, INT64_MAX].
        let micros:bigint;
        try{micros=parseTimeDuration(option.value);}catch{throw new AudioFilterError(`Unable to parse anoisesrc option ${option.key} value ${option.value} as a duration`);}
        if(micros<0n)throw new AudioFilterError(`Value ${option.value} for anoisesrc option ${option.key} out of range [0 - 9223372036854775807]`);
        values.duration=micros;continue;
      }
      if(['enable','threads','thread_type','extra_hw_frames'].includes(key))throw new AudioFilterError(`anoisesrc option ${option.key} is not implemented`);
      const spec=Object.hasOwn(specs,key)?specs[key]:undefined;
      if(!spec)throw new AudioFilterError(`Unsupported anoisesrc option: ${option.key}`);
      values[key]=audioOptionValue('anoisesrc',option.key,spec,option.value) as number;
    }
  }
  return Object.freeze({name:'anoisesrc',sampleRate:values.sample_rate as number,amplitude:values.amplitude as number,duration:values.duration as bigint,color:values.color as number,
    seed:values.seed as number,samples:values.nb_samples as number,density:values.density as number});
}
/** RFC 1321 sine table. */
const K=Uint32Array.of(0xd76aa478,0xe8c7b756,0x242070db,0xc1bdceee,0xf57c0faf,0x4787c62a,0xa8304613,0xfd469501,0x698098d8,0x8b44f7af,0xffff5bb1,0x895cd7be,0x6b901122,0xfd987193,0xa679438e,0x49b40821,0xf61e2562,0xc040b340,0x265e5a51,0xe9b6c7aa,0xd62f105d,0x02441453,0xd8a1e681,0xe7d3fbc8,0x21e1cde6,0xc33707d6,0xf4d50d87,0x455a14ed,0xa9e3e905,0xfcefa3f8,0x676f02d9,0x8d2a4c8a,0xfffa3942,0x8771f681,0x6d9d6122,0xfde5380c,0xa4beea44,0x4bdecfa9,0xf6bb4b60,0xbebfbc70,0x289b7ec6,0xeaa127fa,0xd4ef3085,0x04881d05,0xd9d4d039,0xe6db99e5,0x1fa27cf8,0xc4ac5665,0xf4292244,0x432aff97,0xab9423a7,0xfc93a039,0x655b59c3,0x8f0ccc92,0xffeff47d,0x85845dd1,0x6fa87e4f,0xfe2ce6e0,0xa3014314,0x4e0811a1,0xf7537e82,0xbd3af235,0x2ad7d2bb,0xeb86d391);
/** MD5 of one 16-byte block (av_md5_sum of the 16-byte lfg seed buffer). */
function md5Block16(input:Uint8Array):Uint8Array{
  const S=[7,12,17,22,5,9,14,20,4,11,16,23,6,10,15,21];
  const message=new Uint8Array(64);message.set(input);message[16]=0x80;message[56]=128;// 16 bytes = 128 bits, little-endian length
  const view=new DataView(message.buffer),words=Array.from({length:16},(_,i)=>view.getUint32(i*4,true));
  let a=0x67452301,b=0xefcdab89,c=0x98badcfe,d=0x10325476;
  for(let i=0;i<64;i++){
    const round=i>>4;let f:number,g:number;
    if(round===0){f=(b&c)|(~b&d);g=i;}else if(round===1){f=(d&b)|(~d&c);g=(5*i+1)&15;}else if(round===2){f=b^c^d;g=(3*i+5)&15;}else{f=c^(b|~d);g=(7*i)&15;}
    const shift=S[round*4+(i&3)]!,sum=(a+f+K[i]!+words[g]!)>>>0;
    a=d;d=c;c=b;b=(b+((sum<<shift)|(sum>>>(32-shift))))>>>0;
  }
  const out=new Uint8Array(16),o=new DataView(out.buffer);
  o.setUint32(0,(a+0x67452301)>>>0,true);o.setUint32(4,(b+0xefcdab89)>>>0,true);o.setUint32(8,(c+0x98badcfe)>>>0,true);o.setUint32(12,(d+0x10325476)>>>0,true);
  return out;
}
/** libavutil AVLFG: av_lfg_init (MD5-expanded seed, state[0..7] left zero as in the zeroed filter context) and av_lfg_get. */
export class LaggedFibonacci {
  readonly #state=new Uint32Array(64);#index=0;
  constructor(seed:number){
    if(!Number.isInteger(seed)||seed<0||seed>UINT_MAX)throw new AudioFilterError('Invalid lfg seed');
    let tmp:Uint8Array=new Uint8Array(16);
    for(let i=8;i<64;i+=4){
      const view=new DataView(tmp.buffer,tmp.byteOffset,16);view.setUint32(0,seed,true);tmp[4]=i;
      tmp=md5Block16(tmp);const out=new DataView(tmp.buffer,tmp.byteOffset,16);
      for(let k=0;k<4;k++)this.#state[i+k]=out.getUint32(k*4,true);
    }
  }
  next():number{
    const value=(this.#state[(this.#index-24)&63]!+this.#state[(this.#index-55)&63]!)>>>0;
    this.#state[this.#index&63]=value;this.#index=(this.#index+1)>>>0;
    return value;
  }
}
/** config_props: av_rescale(duration, sample_rate, AV_TIME_BASE), rounding to nearest with halves away from zero. */
export function anoisesrcTotalSamples(step:Pick<AudioNoiseSourceStep,'duration'|'sampleRate'>):bigint|null{
  if(step.duration===0n)return null;
  const product=step.duration*BigInt(step.sampleRate);
  return (product+500000n)/1000000n;
}
/** Colour filters with the reference build's contractions (asrc_anoisesrc.o): each pink/blue pole is one fmla of the state
 * product into the white product (pink: fma(decay, buf, white*c); blue: fma(c, white, buf*-decay)), the sum adds buf[0..6] in
 * order and fuses white * 0.5362, brown/violet fuse 0.02 * white into the state. */
export class NoiseGenerator {
  readonly #step:AudioNoiseSourceStep;readonly #lfg:LaggedFibonacci;readonly #buf=new Float64Array(7);
  #remaining:bigint|null;#pts=0n;
  constructor(step:AudioNoiseSourceStep,seed:number){
    this.#step=step;this.#lfg=new LaggedFibonacci(seed);this.#remaining=anoisesrcTotalSamples(step);
    if(step.color===5){this.#buf[0]=step.amplitude*step.density;this.#buf[1]=step.amplitude;}
  }
  /** The next frame's sample count, or 0 at EOF (activate: min(duration left, nb_samples)). */
  get nextSamples():number{return this.#remaining===null?this.#step.samples:this.#remaining<=0n?0:this.#remaining<BigInt(this.#step.samples)?Number(this.#remaining):this.#step.samples;}
  /** Fills the next frame of mono doubles; returns its pts in 1/sample_rate. */
  fill(dst:Float64Array):bigint{
    const buf=this.#buf,amplitude=this.#step.amplitude,color=this.#step.color,lfg=this.#lfg;
    for(let i=0;i<dst.length;i++){
      const white=amplitude*fma(lfg.next()/4294967295,2,-1);let value:number;
      switch(color){
        case 1:{
          buf[0]=fma(0.99886,buf[0]!,white*0.0555179);buf[1]=fma(0.99332,buf[1]!,white*0.0750759);buf[2]=fma(0.969,buf[2]!,white*0.153852);
          buf[3]=fma(0.8665,buf[3]!,white*0.3104856);buf[4]=fma(0.55,buf[4]!,white*0.5329522);buf[5]=fma(-0.7616,buf[5]!,white*-0.016898);
          const sum=fma(white,0.5362,buf[0]!+buf[1]!+buf[2]!+buf[3]!+buf[4]!+buf[5]!+buf[6]!);buf[6]=white*0.115926;value=sum*0.11;break;
        }
        case 3:{
          buf[0]=fma(0.0555179,white,buf[0]!*-0.99886);buf[1]=fma(0.0750759,white,buf[1]!*-0.99332);buf[2]=fma(0.153852,white,buf[2]!*-0.969);
          buf[3]=fma(0.3104856,white,buf[3]!*-0.8665);buf[4]=fma(0.5329522,white,buf[4]!*-0.55);buf[5]=fma(-0.016898,white,buf[5]!*0.7616);
          const sum=fma(white,0.5362,buf[6]!+(buf[0]!+buf[1]!+buf[2]!+buf[3]!+buf[4]!+buf[5]!));buf[6]=white*0.115926;value=sum*0.11;break;
        }
        case 2:buf[0]=fma(white,0.02,buf[0]!)/1.02;value=buf[0]*3.5;break;
        case 4:buf[0]=fma(white,-0.02,buf[0]!)/-1.02;value=buf[0]*3.5;break;
        case 5:value=buf[1]!*((white>0?1:0)-(white<0?1:0))*(Math.abs(white)<buf[0]!?1:0);break;
        default:value=white;
      }
      dst[i]=value;
    }
    if(this.#remaining!==null)this.#remaining-=BigInt(dst.length);
    const pts=this.#pts;this.#pts+=BigInt(dst.length);return pts;
  }
}
/** Draws av_get_random_seed() for seed=-1 (a 32-bit value from the platform's cryptographic source). */
export function randomNoiseSeed():number{const value=new Uint32Array(1);(globalThis as unknown as {readonly crypto:{getRandomValues(array:Uint32Array):Uint32Array}}).crypto.getRandomValues(value);return value[0]!;}
/** The anoisesrc frame sequence: mono packed doubles of nb_samples (the last one shorter), pts in 1/sample_rate. An infinite
 * source (duration 0) ends only when the consumer stops. */
export async function* anoisesrcFrames(step:AudioNoiseSourceStep,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal;readonly seed?:number}):AsyncIterable<AudioFrameData>{
  if(step.samples*8>options.maxFrameBytes)throw new AudioFilterError('anoisesrc frame exceeds allocation limit');
  const generator=new NoiseGenerator(step,step.seed===-1?options.seed??randomNoiseSeed():step.seed);
  for(;;){
    options.signal?.throwIfAborted();
    const count=generator.nextSamples;if(count===0)return;
    const data=new Float64Array(count),pts=generator.fill(data);
    yield {sampleRate:step.sampleRate,channels:1,channelLayout:'mono',sampleFormat:'dbl',samples:count,planes:[new Uint8Array(data.buffer)],pts:{value:pts,timeBase:{num:1n,den:BigInt(step.sampleRate)}}};
  }
}
