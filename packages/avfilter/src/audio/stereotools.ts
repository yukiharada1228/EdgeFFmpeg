// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_stereotools.c. See ../../NOTICE-STEREOTOOLS.
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import {fma} from './native-arithmetic.js';
import {parseAudioOptions} from './native-options.js';
import type {AudioOptionSpec} from './native-options.js';
import {referenceLibm} from './reference-libm.js';
/** Parsed stereotools options (af_stereotools.c AVOptions, native defaults and ranges). */
export interface AudioStereotoolsStep {
  readonly name:'stereotools';
  readonly levelIn:number;readonly levelOut:number;readonly balanceIn:number;readonly balanceOut:number;
  readonly softclip:boolean;readonly muteL:boolean;readonly muteR:boolean;readonly phaseL:boolean;readonly phaseR:boolean;
  /** 0 lr>lr, 1 lr>ms, 2 ms>lr, 3 lr>ll, 4 lr>rr, 5 lr>l+r, 6 lr>rl, 7 ms>ll, 8 ms>rr, 9 ms>rl, 10 lr>l-r. */
  readonly mode:number;
  readonly slev:number;readonly sbal:number;readonly mlev:number;readonly mpan:number;readonly base:number;readonly delay:number;readonly scLevel:number;readonly phase:number;
  /** 0 balance, 1 amplitude, 2 power. */
  readonly bmodeIn:number;readonly bmodeOut:number;
}
const level={kind:'double',min:0.015625,max:64,defaultValue:1} as const,unit={kind:'double',min:-1,max:1,defaultValue:0} as const,bool={kind:'bool',defaultValue:false} as const;
const modes:Readonly<Record<string,number>>={'lr>lr':0,'lr>ms':1,'ms>lr':2,'lr>ll':3,'lr>rr':4,'lr>l+r':5,'lr>rl':6,'ms>ll':7,'ms>rr':8,'ms>rl':9,'lr>l-r':10};
const bmodes:Readonly<Record<string,number>>={balance:0,amplitude:1,power:2};
/** AVOption declaration order, which is also the shorthand order. */
const specs:Readonly<Record<string,AudioOptionSpec>>={
  level_in:level,level_out:level,balance_in:unit,balance_out:unit,softclip:bool,mutel:bool,muter:bool,phasel:bool,phaser:bool,
  mode:{kind:'int',min:0,max:10,defaultValue:0,constants:modes},slev:level,sbal:unit,mlev:level,mpan:unit,base:unit,
  delay:{kind:'double',min:-20,max:20,defaultValue:0},sclevel:{kind:'double',min:1,max:100,defaultValue:1},phase:{kind:'double',min:0,max:360,defaultValue:0},
  bmode_in:{kind:'int',min:0,max:2,defaultValue:0,constants:bmodes},bmode_out:{kind:'int',min:0,max:2,defaultValue:0,constants:bmodes}
};
const M_PI=3.141592653589793;
/** config_input's phase coefficients: __sincos_stret(phase / 180 * M_PI) (atan(sclevel) only feeds softclip, which is refused). */
export function stereotoolsPhase(step:Pick<AudioStereotoolsStep,'phase'>):{readonly sin:number;readonly cos:number}{
  const [sin,cos]=referenceLibm('stereotools','sincos',step.phase/180*M_PI) as [number,number];
  return {sin,cos};
}
/** config_input's delay line: FFALIGN((sample_rate + 9) / 10, 2) doubles, and filter_frame's even delay in samples. */
export function stereotoolsDelay(step:Pick<AudioStereotoolsStep,'delay'>,sampleRate:number):{readonly length:number;readonly nbuf:number}{
  if(!Number.isSafeInteger(sampleRate)||sampleRate<=0||sampleRate>2147483647)throw new AudioFilterError('Invalid stereotools sample rate');
  const length=(Math.trunc((sampleRate+9)/10)+1)&~1;
  // int nbuf = sample_rate * (fabs(delay) / 1000.); nbuf -= nbuf % 2;
  let nbuf=Math.trunc(sampleRate*(Math.abs(step.delay)/1000));nbuf-=nbuf%2;
  return {length,nbuf};
}
/** The gains a balance mode applies (gl, gr), as filter_frame derives them per sample from constant options. */
export function stereotoolsBalance(balance:number,mode:number):readonly [number,number]{
  let gl=1-Math.max(0,balance),gr=1+Math.min(0,balance);
  if(mode===1){const gd=gl-gr;gl=1+gd;gr=1-gd;}
  else if(mode===2){if(balance<0){gr=Math.max(0.5,gr);gl=1/gr;}else if(balance>0){gl=Math.max(0.5,gl);gr=1/gl;}}
  return [gl,gr];
}
function parse(text:string):AudioStereotoolsStep{
  const v=parseAudioOptions('stereotools',text,specs,Object.keys(specs));
  const step:AudioStereotoolsStep=Object.freeze({name:'stereotools',levelIn:v.level_in as number,levelOut:v.level_out as number,balanceIn:v.balance_in as number,balanceOut:v.balance_out as number,
    softclip:v.softclip as boolean,muteL:v.mutel as boolean,muteR:v.muter as boolean,phaseL:v.phasel as boolean,phaseR:v.phaser as boolean,mode:v.mode as number,
    slev:v.slev as number,sbal:v.sbal as number,mlev:v.mlev as number,mpan:v.mpan as number,base:v.base as number,delay:v.delay as number,scLevel:v.sclevel as number,phase:v.phase as number,
    bmodeIn:v.bmode_in as number,bmodeOut:v.bmode_out as number});
  // softclip runs libm atan() on every sample, which has no reproducible JavaScript counterpart.
  if(step.softclip)throw new AudioFilterError('stereotools softclip requires per-sample libm atan, which is not implemented');
  stereotoolsPhase(step);
  return step;
}
/** The per-sample kernel of filter_frame, with the multiply-adds the reference build fuses (af_stereotools.o fmadd sites):
 * the l/r mixes of modes 0, 2, 6, 7, 8 and 9 fuse their first product into the sum, the stereo base l = L + sb*L - sb*R fuses
 * both products, and the phase rotation fuses its first product. */
export class StereotoolsKernel {
  readonly #step:AudioStereotoolsStep;readonly #buffer:Float64Array;readonly #length:number;readonly #nbuf:number;
  readonly #sin:number;readonly #cos:number;readonly #in:readonly [number,number];readonly #out:readonly [number,number];
  #pos=0;
  constructor(step:AudioStereotoolsStep,sampleRate:number){
    this.#step=step;const {length,nbuf}=stereotoolsDelay(step,sampleRate);this.#length=length;this.#nbuf=nbuf;this.#buffer=new Float64Array(length);
    ({sin:this.#sin,cos:this.#cos}=stereotoolsPhase(step));this.#in=stereotoolsBalance(step.balanceIn,step.bmodeIn);this.#out=stereotoolsBalance(step.balanceOut,step.bmodeOut);
  }
  static stateBytes(step:AudioStereotoolsStep,sampleRate:number):number{return stereotoolsDelay(step,sampleRate).length*8;}
  /** Processes interleaved stereo doubles in place. */
  process(data:Float64Array,signal?:AbortSignal):void{
    const s=this.#step,buffer=this.#buffer,length=this.#length,nbuf=this.#nbuf,delay=s.delay;
    const sb=s.base<0?s.base*0.5:s.base,nsb=-sb,sbal=1+s.sbal,mpan=1+s.mpan,slev=s.slev,mlev=s.mlev;
    const minMpan2=Math.min(2-mpan,1),minMpan=Math.min(mpan,1),minSbal2=Math.min(2-sbal,1),minSbal=Math.min(sbal,1),negMinSbal=-minSbal;
    const muteL=1-Number(s.muteL),muteR=1-Number(s.muteR),phaseL=(1-Number(s.phaseL))*2-1,phaseR=(1-Number(s.phaseR))*2-1;
    const [glIn,grIn]=this.#in,[glOut,grOut]=this.#out,levelIn=s.levelIn,levelOut=s.levelOut,sin=this.#sin,cos=this.#cos,mode=s.mode;
    let pos=this.#pos;
    for(let n=0;n<data.length;n+=2){
      if((n&8191)===0)signal?.throwIfAborted();
      let L=levelIn*data[n]!*glIn,R=levelIn*data[n+1]!*grIn;
      switch(mode){
        case 0:case 6:{
          if(mode===6){const t=L;L=R;R=t;}
          const m=(L+R)*0.5,S=(L-R)*0.5,a=mlev*m,b=slev*S;
          L=fma(a,minMpan2,minSbal2*b);R=fma(a,minMpan,negMinSbal*b);break;
        }
        case 1:{const l=minSbal2*L,r=minSbal*R;L=mlev*((l+r)*0.5);R=slev*((l-r)*0.5);break;}
        case 2:case 9:{
          const a=mlev*L,b=slev*R,l=fma(a,minMpan2,minSbal2*b),r=fma(a,minMpan,negMinSbal*b);
          if(mode===2){L=l;R=r;}else{L=r;R=l;}break;
        }
        case 3:R=L;break;
        case 4:L=R;break;
        case 5:L=(L+R)*0.5;R=L;break;
        case 7:L=fma(mlev*L,minMpan2,minSbal2*(slev*R));R=L;break;
        case 8:L=fma(mlev*L,minMpan,negMinSbal*(slev*R));R=L;break;
        case 10:L=(L-R)*0.5;R=L;break;
      }
      L=phaseL*(muteL*L);R=phaseR*(muteR*R);
      buffer[pos]=L;buffer[pos+1]=R;
      if(delay>0)R=buffer[(pos-nbuf+1+length)%length]!;
      else if(delay<0)L=buffer[(pos-nbuf+length)%length]!;
      const l=fma(nsb,R,fma(sb,L,L)),r=fma(nsb,L,fma(sb,R,R));
      const rl=fma(l,cos,-(sin*r)),rr=fma(l,sin,cos*r);
      pos=(pos+2)%length;
      data[n]=levelOut*(rl*glOut);data[n+1]=levelOut*(rr*grOut);
    }
    this.#pos=pos;
  }
}
/** Stereo tools: af_stereotools.c filter_frame on packed stereo doubles, with its delay line carried across frames. */
export const stereotools=defineAudioFilter<AudioStereotoolsStep>({
  name:'stereotools',
  examples:['stereotools','stereotools=mode=ms>lr:slev=0.5:sbal=0.25:mlev=2:mpan=-0.5:base=0.3:delay=-7.5:phase=90:bmode_in=power:balance_in=0.4:mutel=1:phaser=1'],
  parse,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['dbl'],
  constraint:()=>format=>{if(format.channels!==2||format.channelLayout!=='stereo')throw new AudioFilterError('stereotools requires a stereo layout');},
  async *stream(step,frames,options,_configured,negotiated){
    let kernel:StereotoolsKernel|null=null,rate=0;
    for await(const frame of frames){
      options.signal?.throwIfAborted();
      if(frame.channels!==2||frame.channelLayout!=='stereo')throw new AudioFilterError('stereotools requires a stereo layout');
      if(kernel===null){
        if(StereotoolsKernel.stateBytes(step,frame.sampleRate)>options.maxFrameBytes)throw new AudioFilterError('stereotools delay buffer exceeds allocation limit');
        kernel=new StereotoolsKernel(step,frame.sampleRate);rate=frame.sampleRate;
      }else if(frame.sampleRate!==rate)throw new AudioFilterError('stereotools sample rate changed between frames');
      const output=convertAudioFrame(frame,negotiated(frame.sampleFormat as AudioSampleFormat),options);
      if(output.sampleFormat!=='dbl')throw new AudioFilterError(`stereotools requires dbl samples, not ${output.sampleFormat}`);
      const plane=output.planes[0]!;
      if(plane.byteOffset%8!==0)throw new AudioFilterError('stereotools requires aligned dbl samples');
      kernel.process(new Float64Array(plane.buffer,plane.byteOffset,plane.byteLength/8),options.signal);
      yield output;
    }
  },
  reserve:(step,{sampleRate})=>({frames:1,buffers:[],stateBytes:BigInt(StereotoolsKernel.stateBytes(step,sampleRate))})
});
