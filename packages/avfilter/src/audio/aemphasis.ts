// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_aemphasis.c. See ../../NOTICE-AEMPHASIS.
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import {fma,fms} from './native-arithmetic.js';
import {parseAudioOptions} from './native-options.js';
import type {AudioOptionSpec} from './native-options.js';
import {hexDouble,referenceLibm} from './reference-libm.js';
/** Parsed aemphasis options (af_aemphasis.c AVOptions, native defaults and ranges). */
export interface AudioEmphasisStep {
  readonly name:'aemphasis';
  readonly levelIn:number;readonly levelOut:number;
  /** 0 reproduction, 1 production. */
  readonly mode:number;
  /** 0 col, 1 emi, 2 bsi, 3 riaa, 4 cd, 5 50fm, 6 75fm, 7 50kf, 8 75kf. */
  readonly type:number;
}
const specs:Readonly<Record<string,AudioOptionSpec>>={
  level_in:{kind:'double',min:0,max:64,defaultValue:1},level_out:{kind:'double',min:0,max:64,defaultValue:1},
  mode:{kind:'int',min:0,max:1,defaultValue:0,constants:{reproduction:0,production:1}},
  type:{kind:'int',min:0,max:8,defaultValue:4,constants:{col:0,emi:1,bsi:2,riaa:3,cd:4,'50fm':5,'75fm':6,'50kf':7,'75kf':8}}
};
export interface AudioEmphasisBiquad {readonly a0:number;readonly a1:number;readonly a2:number;readonly b1:number;readonly b2:number}
export interface AudioEmphasisCurve {readonly r1:AudioEmphasisBiquad;readonly brickw:AudioEmphasisBiquad;readonly useBrickw:boolean}
const M_PI=3.141592653589793,TWO_PI=6.283185307179586;
/** i, j, k after `i *= 2 * M_PI` etc.: clang folds them into constant tables per type (read from af_aemphasis.o). */
const corners:readonly (readonly [string,string,string])[]=[
  ['4083a28c59d5433b','40a88b2f704a9409','40c38321dfabee02'],['407b7d2ae42a9152','40a88b2f704a9409','40ceadfb4c5d390c'],['4073a28c59d5433b','40a153edc7990117','40d38321dfabee02'],
  ['4073a7725080ce16','40a8914ee4a1019c','40ca0aaaaaaaaaab'],['40d3880000000000','40f046aaaaaaaaab','416312d000000000'],['40d3880000000000','411869ffffffffff','412e848000000000'],
  ['40ca0aaaaaaaaaab','411046aaaaaaaaab','4124585555555557']];
/** set_highshelf_rbj with the reference contractions. */
function highshelf(freq:number,q:number,peak:number,sr:number):AudioEmphasisBiquad{
  const A=Math.sqrt(peak),w0=freq*2*M_PI/sr,[sin,cos]=referenceLibm('aemphasis','sincos',w0) as [number,number];
  const alpha=sin/(q+q),tmp=(Math.sqrt(A)+Math.sqrt(A))*alpha,p=A+1,m=A-1;
  const x=fma(m,cos,p),a0=A*(x+tmp),a1=(A*-2)*fma(p,cos,m),a2=A*(x-tmp);
  const y=fms(m,cos,p),b0=y+tmp,b1d=fms(p,cos,m),b1=b1d+b1d,b2=y-tmp,ib0=1/b0;
  return {a0:a0*ib0,a1:a1*ib0,a2:a2*ib0,b1:b1*ib0,b2:b2*ib0};
}
/** config_input: the r1 curve (RIAA-style poles/zeros normalized to 0 dB at 1 kHz, or the FM-KF high shelf) and the brickwall
 * low-pass, with every fmadd/fmsub the reference build emits, and sincos/pow/hypot from the reference libm. */
export function aemphasisCurve(step:Pick<AudioEmphasisStep,'mode'|'type'>,sampleRate:number):AudioEmphasisCurve{
  if(!Number.isSafeInteger(sampleRate)||sampleRate<=0||sampleRate>2147483647)throw new AudioFilterError('Invalid aemphasis sample rate');
  const sr=sampleRate;let r1:AudioEmphasisBiquad,useBrickw:boolean;
  if(step.type===7||step.type===8){
    const f=step.type===7?hexDouble('40a8de329e04d144'):hexDouble('40a09421beade0d8'),ff=step.type===7?hexDouble('41635352cba7cd99'):hexDouble('41512d9eedea7ddd');
    const nyq=sr*0.5,gain=Math.sqrt(nyq*nyq/ff+1),cfreq=Math.sqrt(f*(f*(gain-1)));
    const [q]=referenceLibm('aemphasis','pow',sr/(step.type===8?3269:4750)+19.5,-0.25) as [number];
    r1=highshelf(cfreq,q,step.mode===0?1/gain:gain,sr);useBrickw=false;
  }else{
    const [i,j,k]=corners[step.type===3||step.type>6?3:step.type]!.map(hexDouble) as [number,number,number],t=1/sr;
    const i2=i+i,k2=k+k,ikt=t*(i*k),jtt=t*(t*j);
    const poles=fma(ikt,t,fma(k2,t,fma(i2,t,4))),zeros=fma(t,2,jtt);
    const lin=fma(ikt,t,fms(k2,t,fms(i2,t,4))),quad=fma(t*(i2*k),t,-8),j2tt=t*(t*(j+j)),zm=fma(t,-2,jtt);
    let a0,a1,a2,b1,b2;
    if(step.mode===0){const g=1/poles;a0=zeros*g;a1=j2tt*g;a2=zm*g;b1=quad*g;b2=lin*g;}
    else{const g=1/zeros;a0=poles*g;a1=quad*g;a2=lin*g;b1=j2tt*g;b2=zm*g;}
    // freq_gain(coeffs, 1000.0, sr): |(a0 + a1 z + a2 z^2) / (1 + b1 z + b2 z^2)| with z = cos - i sin.
    const [sin,cos]=referenceLibm('aemphasis','sincos',TWO_PI/sr*1000) as [number,number];
    const zz=fma(cos,cos,-(sin*sin));
    const [num]=referenceLibm('aemphasis','hypot',fma(a2,zz,fma(a1,cos,a0)),-fma(a1,sin,cos*(a2+a2)*sin)) as [number];
    const [den]=referenceLibm('aemphasis','hypot',fma(b2,zz,fma(b1,cos,1)),-fma(b1,sin,cos*(b2+b2)*sin)) as [number];
    const gc=1/(num/den);
    r1={a0:a0*gc,a1:a1*gc,a2:a2*gc,b1,b2};useBrickw=true;
  }
  // set_lp_rbj(&brickw, FFMIN(0.45 * sr, 21000.), 0.707, sr, 1.)
  let cut=sr*0.45;if(cut>21000)cut=21000;
  const [sn,cs]=referenceLibm('aemphasis','sincos',cut*TWO_PI/sr) as [number,number];
  const alpha=sn/1.414,inv=1/(alpha+1),a0=(1-cs)*inv*0.5;
  return {r1,brickw:{a0,a1:a0+a0,a2:a0,b1:cs*-2*inv,b2:(1-alpha)*inv},useBrickw};
}
function parse(text:string):AudioEmphasisStep{
  const v=parseAudioOptions('aemphasis',text,specs,['level_in','level_out','mode','type']);
  const step:AudioEmphasisStep=Object.freeze({name:'aemphasis',levelIn:v.level_in as number,levelOut:v.level_out as number,mode:v.mode as number,type:v.type as number});
  aemphasisCurve(step,44100);
  return step;
}
/** biquad_process: tmp = n - w1*b1 - w2*b2 as two fmsub, out = fma(w2, a2, fma(tmp, a0, w1*a1)). */
function biquad(bq:AudioEmphasisBiquad,data:Float64Array,w:Float64Array,offset:number,levelIn:number|null,levelOut:number|null):void{
  const {a0,a1,a2,b1,b2}=bq;let w1=w[offset]!,w2=w[offset+1]!;
  for(let i=0;i<data.length;i++){
    const n=levelIn===null?data[i]!:levelIn*data[i]!,tmp=fms(w2,b2,fms(w1,b1,n)),out=fma(w2,a2,fma(tmp,a0,a1*w1));
    w2=w1;w1=tmp;data[i]=levelOut===null?out:levelOut*out;
  }
  w[offset]=w1;w[offset+1]=w2;
}
export class AemphasisKernel {
  readonly #curve:AudioEmphasisCurve;readonly #levelIn:number;readonly #levelOut:number;readonly #w:Float64Array[];
  constructor(step:AudioEmphasisStep,sampleRate:number,channels:number){
    this.#curve=aemphasisCurve(step,sampleRate);this.#levelIn=step.levelIn;this.#levelOut=step.levelOut;this.#w=Array.from({length:channels},()=>new Float64Array(4));
  }
  static stateBytes(channels:number):number{return channels*32;}
  process(channel:number,data:Float64Array):void{
    const w=this.#w[channel]!;
    if(this.#curve.useBrickw){biquad(this.#curve.brickw,data,w,2,this.#levelIn,null);biquad(this.#curve.r1,data,w,0,null,this.#levelOut);}
    else biquad(this.#curve.r1,data,w,0,this.#levelIn,this.#levelOut);
  }
}
/** Audio emphasis: af_aemphasis.c on planar doubles (FILTER_SINGLE_SAMPLEFMT dblp), any channel count, filter state carried across frames. */
export const aemphasis=defineAudioFilter<AudioEmphasisStep>({
  name:'aemphasis',
  examples:['aemphasis','aemphasis=level_in=0.5:level_out=2:mode=production:type=riaa'],
  parse,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['dblp'],
  // The coefficients at the stream's rate need tabulated libm results: refuse any other rate before output.
  constraint:step=>format=>{aemphasisCurve(step,format.sampleRate);},
  async *stream(step,frames,options,_configured,negotiated){
    let kernel:AemphasisKernel|null=null,rate=0,channels=0;
    for await(const frame of frames){
      options.signal?.throwIfAborted();
      if(kernel===null){kernel=new AemphasisKernel(step,frame.sampleRate,frame.channels);rate=frame.sampleRate;channels=frame.channels;}
      else if(frame.sampleRate!==rate||frame.channels!==channels)throw new AudioFilterError('aemphasis input format changed between frames');
      const output=convertAudioFrame(frame,negotiated(frame.sampleFormat as AudioSampleFormat),options);
      if(output.sampleFormat!=='dblp')throw new AudioFilterError(`aemphasis requires dblp samples, not ${output.sampleFormat}`);
      for(const [channel,plane]of output.planes.entries()){
        options.signal?.throwIfAborted();
        if(plane.byteOffset%8!==0)throw new AudioFilterError('aemphasis requires aligned dblp samples');
        kernel.process(channel,new Float64Array(plane.buffer,plane.byteOffset,plane.byteLength/8));
      }
      yield output;
    }
  },
  reserve:(_step,{channels})=>({frames:1,buffers:[],stateBytes:BigInt(AemphasisKernel.stateBytes(channels))})
});
