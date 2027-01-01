// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_compand.c. See ../../NOTICE-COMPAND.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import {darwinAtan2,darwinExp,darwinExp2,darwinHypot,darwinLog,darwinSinCos,fma} from './darwin-libm.js';
import {audioDecimal,audioDoubleOption,audioOptionList} from './dynamics-options.js';
/** The transfer function after config_output: nb_segments entries of (x, y, a, b) in natural-log units, plus in/out_min_lin. */
export interface CompandTransfer {readonly x:Float64Array;readonly y:Float64Array;readonly a:Float64Array;readonly b:Float64Array;readonly inMinLin:number;readonly outMinLin:number}
export interface AudioCompandStep {
  readonly name:'compand';readonly attacks:string;readonly decays:string;readonly points:string;
  readonly softKnee:number;readonly gain:number;readonly volume:number;readonly delay:number;readonly transfer:CompandTransfer;
}
const keys=['attacks','decays','points','soft-knee','gain','volume','delay'] as const;
const ranges:Readonly<Record<string,readonly [number,number]>>={'soft-knee':[.01,900],gain:[-900,900],volume:[-900,0],delay:[0,20]};
/** Compile-time M_LN10/20, M_LN10 and M_LOG2_10 of the reference build (bit patterns from af_compand.o). */
const LN10_OVER_20=0.11512925464970229,LN10=2.302585092994046,LOG2_10=3.321928094887362;
function invalid(message:string):never{throw new AudioFilterError(message);}
/** count_items: one more item than the number of ' ' and '|' characters. */
const countItems=(text:string)=>1+[...text].filter(c=>c===' '||c==='|').length;
/** av_strtok(p, " |"): tokens between delimiter runs. */
const tokens=(text:string)=>text.split(/[ |]+/).filter(token=>token!=='');
function decimalToken(kind:string,token:string):number {
  if(!audioDecimal.test(token))invalid(`compand ${kind} value '${token}' is not implemented (plain decimal numbers only)`);
  return Number(token);
}
/** config_output's points parsing, tail-off and colinear joining, gain and dB-to-nepers scaling, and the soft-knee loop over every segment slot. */
export function compandTransfer(points:string,curveDb:number,gainDb:number):CompandTransfer {
  const nbPoints=countItems(points),nbSegments=(nbPoints+4)*2,x=new Float64Array(nbSegments),y=new Float64Array(nbSegments),a=new Float64Array(nbSegments),b=new Float64Array(nbSegments);
  const list=tokens(points);
  for(let i=0;i<nbPoints;i++){
    const token=list[i],match=token===undefined?null:/^([^/]*)\/(.*)$/.exec(token);
    if(!match)invalid('Invalid and/or missing input/output value.');
    const at=2*(i+1);x[at]=decimalToken('points',match[1]!);y[at]=decimalToken('points',match[2]!);
    if(i&&x[2*i]!>x[at]!)invalid('Transfer function input values must be increasing.');
    y[at]=y[at]!-x[at]!;
  }
  let num=nbPoints;
  // Add 0,0 if necessary: the zeroed slot after the last point.
  if(num===0||x[2*num]!)num++;
  const S=(i:number)=>2*i,radius=curveDb*LN10/20.0;
  x[S(0)]=fma(curveDb,-2,x[S(1)]!);y[S(0)]=y[S(1)]!;num++;
  for(let i=2;i<num;i++){
    const g1=(y[S(i-1)]!-y[S(i-2)]!)*(x[S(i)]!-x[S(i-1)]!),g2=(y[S(i)]!-y[S(i-1)]!)*(x[S(i-1)]!-x[S(i-2)]!);
    // C truthiness of fabs(g1 - g2): NaN (inf*0 or inf-inf products) is true, so those segments are not joined.
    if(Math.abs(g1-g2)!==0)continue;
    num--;
    for(let j=--i;j<num;j++){const from=S(j+1),to=S(j);x[to]=x[from]!;y[to]=y[from]!;a[to]=a[from]!;b[to]=b[from]!;}
  }
  for(let i=0;i<nbSegments;i+=2){y[i]=y[i]!+gainDb;x[i]=x[i]!*LN10_OVER_20;y[i]=y[i]!*LN10_OVER_20;}
  let i=4;
  for(;i<nbSegments;i+=2){
    const L=(k:number)=>i-k;
    a[L(4)]=0;b[L(4)]=(y[L(2)]!-y[L(4)]!)/(x[L(2)]!-x[L(4)]!);
    a[L(2)]=0;b[L(2)]=(y[L(0)]!-y[L(2)]!)/(x[L(0)]!-x[L(2)]!);
    let theta=darwinAtan2(y[L(2)]!-y[L(4)]!,x[L(2)]!-x[L(4)]!),len=darwinHypot(x[L(2)]!-x[L(4)]!,y[L(2)]!-y[L(4)]!),r=radius>len?len:radius;
    let [sin,cos]=darwinSinCos(theta);
    x[L(3)]=fma(-r,cos,x[L(2)]!);y[L(3)]=fma(-r,sin,y[L(2)]!);
    theta=darwinAtan2(y[L(0)]!-y[L(2)]!,x[L(0)]!-x[L(2)]!);len=darwinHypot(x[L(0)]!-x[L(2)]!,y[L(0)]!-y[L(2)]!);
    const half=len*0.5;r=radius>half?half:radius;[sin,cos]=darwinSinCos(theta);
    const px=fma(r,cos,x[L(2)]!),py=fma(r,sin,y[L(2)]!);
    const cx=(x[L(3)]!+x[L(2)]!+px)/3,cy=(y[L(3)]!+y[L(2)]!+py)/3;
    x[L(2)]=px;y[L(2)]=py;
    const in1=cx-x[L(3)]!,out1=cy-y[L(3)]!,in2=x[L(2)]!-x[L(3)]!,out2=y[L(2)]!-y[L(3)]!;
    a[L(3)]=(out2/in2-out1/in1)/(in2-in1);b[L(3)]=fma(-a[L(3)]!,in1,out1/in1);
  }
  x[i-3]=0;y[i-3]=y[i-2]!;
  return Object.freeze({x,y,a,b,inMinLin:darwinExp(x[1]!),outMinLin:darwinExp(y[1]!)});
}
/** compand_drain frames hold at most 2048 samples. */
export const compandDrainSamples=2048;
/** delay_samples = s->delay * sample_rate, converted with fcvtzs (toward zero, saturating at INT_MAX). */
export function compandDelaySamples(step:Pick<AudioCompandStep,'delay'>,sampleRate:number):number {
  const product=step.delay*sampleRate;return product>=2147483647?2147483647:Math.trunc(product);
}
/** Per-channel attack/decay coefficients and the initial volume from config_output for one stream format. */
export function compandChannels(step:AudioCompandStep,sampleRate:number,channels:number):{readonly attack:Float64Array;readonly decay:Float64Array;readonly volume:number;readonly delaySamples:number} {
  if(!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>2147483647)invalid('compand requires a valid sample rate');
  if(!Number.isSafeInteger(channels)||channels<1||channels>64)invalid(`Invalid number of channels: ${channels}`);
  const read=(kind:'attacks'|'decays',text:string,target:Float64Array)=>{
    const count=Math.min(countItems(text),channels),list=tokens(text);
    for(let i=0;i<count;i++){
      const token=list[i];if(token===undefined)invalid(`Missing compand ${kind.slice(0,-1)} value`);
      const value=decimalToken(kind,token);if(value<0)invalid(`Negative compand ${kind.slice(0,-1)} value: ${token}`);
      target[i]=value;
    }
    return count;
  };
  const attack=new Float64Array(channels),decay=new Float64Array(channels),attacks=read('attacks',step.attacks,attack),decays=read('decays',step.decays,decay);
  if(attacks!==decays)invalid(`Number of attacks ${attacks} differs from number of decays ${decays}.`);
  for(let i=decays;i<channels;i++){attack[i]=attack[decays-1]!;decay[i]=decay[decays-1]!;}
  const threshold=1.0/sampleRate;
  for(let i=0;i<channels;i++){
    attack[i]=attack[i]!>threshold?1.0-darwinExp(-1.0/(attack[i]!*sampleRate)):1.0;
    decay[i]=decay[i]!>threshold?1.0-darwinExp(-1.0/(decay[i]!*sampleRate)):1.0;
  }
  // ff_exp10(initial_volume / 20) = exp2(M_LOG2_10 * x).
  return Object.freeze({attack,decay,volume:darwinExp2(step.volume/20*LOG2_10),delaySamples:compandDelaySamples(step,sampleRate)});
}
/** Parses `compand[=attacks:decays:points:soft-knee:gain:volume:delay]` and computes the channel-independent transfer function. */
export function parseAudioCompand(text:string):AudioCompandStep {
  if(text!=='compand'&&!text.startsWith('compand='))invalid(`Unsupported audio filter: ${text}`);
  const values:Record<string,string|number>={attacks:'0',decays:'0.8',points:'-70/-70|-60/-20|1/0','soft-knee':0.01,gain:0,volume:0,delay:0};
  for(const {key,value}of audioOptionList('compand',text==='compand'?null:text.slice(8),keys)){
    if(key==='enable')invalid('Timeline (\'enable\' option) not supported with filter \'compand\'');
    if(!(keys as readonly string[]).includes(key))invalid(`Unsupported compand option: ${key}`);
    if(key==='attacks'||key==='decays'||key==='points')values[key]=value;
    else{const [min,max]=ranges[key]!;values[key]=audioDoubleOption('compand',key,value,min,max);}
  }
  const softKnee=values['soft-knee'] as number,gain=values.gain as number,points=values.points as string;
  return Object.freeze({name:'compand',attacks:values.attacks as string,decays:values.decays as string,points,softKnee,gain,volume:values.volume as number,delay:values.delay as number,transfer:compandTransfer(points,softKnee,gain)});
}
/** get_volume: out_min_lin below in_min_lin, else the first segment whose x bounds log(in_lin), evaluated with the two fused multiply-adds of the reference build. */
export function compandVolume(transfer:CompandTransfer,inLin:number):number {
  if(inLin<transfer.inMinLin)return transfer.outMinLin;
  const {x,y,a,b}=transfer,count=x.length;let inLog=darwinLog(inLin),i=1;
  for(;i<count;i++)if(inLog<=x[i]!)break;
  const at=i-1;inLog-=x[at]!;
  return darwinExp(fma(inLog,fma(a[at]!,inLog,b[at]!),y[at]!));
}
/** update_volume with the reference build's fused volume + delta * coefficient. */
const updateVolume=(volume:number,attack:number,decay:number,input:number)=>{const delta=input-volume;return fma(delta,delta>0.0?attack:decay,volume);};
const NOPTS=-(1n<<63n);
const ticks=(pts:AudioFrameData['pts'],rate:number):bigint=>{
  if(!pts)return NOPTS;
  const {num,den}=pts.timeBase;if(typeof pts.value!=='bigint'||typeof num!=='bigint'||typeof den!=='bigint'||num<=0n||den<=0n)invalid('compand requires sample-aligned timestamps');
  const value=pts.value*num*BigInt(rate);if(value%den!==0n)invalid('compand requires sample-aligned timestamps');return value/den;
};
/** compand_nodelay, compand_delay and compand_drain over planar dbl frames. */
async function* compandAudio(step:AudioCompandStep,frames:AsyncIterable<AudioFrameData>,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal|undefined},negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData> {
  const {maxFrameBytes,signal}=options;signal?.throwIfAborted();
  if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1)invalid('Invalid compand allocation limit');
  const transfer=step.transfer;
  let format:{sampleRate:number;channels:number;channelLayout:string}|null=null,plan:ReturnType<typeof compandChannels>|null=null,volumes=new Float64Array(0),rings:Float64Array[]=[];
  let delayCount=0,delayIndex=0,pts=NOPTS;
  const make=(samples:number,value:bigint|null):AudioFrameData=>{
    const current=format!,bytes=samples*8;
    if(bytes*current.channels>maxFrameBytes)invalid('compand frame exceeds allocation limit');
    const data=new Uint8Array(bytes*current.channels);
    return {sampleRate:current.sampleRate,channels:current.channels,channelLayout:current.channelLayout,sampleFormat:'dblp',samples,planes:Array.from({length:current.channels},(_,c)=>data.subarray(c*bytes,(c+1)*bytes)),pts:value===null?null:{value,timeBase:{num:1n,den:BigInt(current.sampleRate)}}};
  };
  const view=(plane:Uint8Array,samples:number)=>new Float64Array(plane.buffer,plane.byteOffset,samples);
  for await(const frame of frames){
    signal?.throwIfAborted();
    if(!Number.isSafeInteger(frame.samples)||frame.samples<1||!Number.isSafeInteger(frame.channels)||frame.channels<1)invalid('Invalid compand input frame');
    const target=negotiated(frame.sampleFormat as AudioSampleFormat);if(target!=='dblp')invalid(`compand cannot work in ${target}`);
    if(!format){
      plan=compandChannels(step,frame.sampleRate,frame.channels);
      if(plan.delaySamples>0&&plan.delaySamples*frame.channels*8>maxFrameBytes)invalid('compand delay buffer exceeds allocation limit');
      format={sampleRate:frame.sampleRate,channels:frame.channels,channelLayout:frame.channelLayout};
      volumes=new Float64Array(frame.channels).fill(plan.volume);
      if(plan.delaySamples>0)rings=Array.from({length:frame.channels},()=>new Float64Array(plan!.delaySamples));
    }else if(frame.sampleRate!==format.sampleRate||frame.channels!==format.channels||frame.channelLayout!==format.channelLayout)invalid('compand requires a stable input format');
    const input=convertAudioFrame(frame,'dblp',{maxFrameBytes,...(signal?{signal}:{})}),n=frame.samples,channels=frame.channels,{attack,decay,delaySamples}=plan!;
    const sources=input.planes.map(plane=>new Float64Array(plane.buffer.slice(plane.byteOffset,plane.byteOffset+n*8)));
    if(delaySamples<=0){
      const out=make(n,null);
      for(let c=0;c<channels;c++){
        signal?.throwIfAborted();
        const src=sources[c]!,dst=view(out.planes[c]!,n),at=attack[c]!,de=decay[c]!;let volume=volumes[c]!;
        for(let i=0;i<n;i++){volume=updateVolume(volume,at,de,Math.abs(src[i]!));dst[i]=src[i]!*compandVolume(transfer,volume);}
        volumes[c]=volume;
      }
      yield {...out,pts:frame.pts};
      continue;
    }
    if(pts===NOPTS){const first=ticks(frame.pts,frame.sampleRate);pts=first===NOPTS?0n:first;}
    let out:AudioFrameData|null=null,count=delayCount,index=delayIndex;
    for(let c=0;c<channels;c++){
      signal?.throwIfAborted();
      const src=sources[c]!,ring=rings[c]!,at=attack[c]!,de=decay[c]!;let volume=volumes[c]!,oindex=0,dst:Float64Array|null=null;
      count=delayCount;index=delayIndex;
      for(let i=0;i<n;i++){
        const value=src[i]!;volume=updateVolume(volume,at,de,Math.abs(value));
        if(count>=delaySamples){
          if(!out){out=make(n-i,pts);pts+=BigInt(n-i);}
          dst??=view(out.planes[c]!,out.samples);
          dst[oindex++]=ring[index]!*compandVolume(transfer,volume);
        }else count++;
        ring[index]=value;index=index+1>=delaySamples?index+1-delaySamples:index+1;
      }
      volumes[c]=volume;
    }
    delayCount=count;delayIndex=index;
    if(out)yield out;
  }
  if(!format||!plan||plan.delaySamples<=0)return;
  const channels=format.channels,delaySamples=plan.delaySamples;
  while(delayCount){
    signal?.throwIfAborted();
    const samples=Math.min(compandDrainSamples,delayCount),out=make(samples,pts);pts+=BigInt(samples);let index=delayIndex;
    for(let c=0;c<channels;c++){
      const ring=rings[c]!,dst=view(out.planes[c]!,samples),volume=compandVolume(transfer,volumes[c]!);index=delayIndex;
      for(let i=0;i<samples;i++){dst[i]=ring[index]!*volume;index=index+1>=delaySamples?index+1-delaySamples:index+1;}
    }
    delayCount-=samples;delayIndex=index;
    yield out;
  }
}
/** Compressor/expander (libavfilter/af_compand.c) in pinned dblp; delay > 0 holds delay*sample_rate samples and drains them at EOF in frames of at most 2048. */
export const compand=defineAudioFilter<AudioCompandStep>({
  name:'compand',
  examples:['compand','compand=.3|.3:1|1:-90/-60|-60/-40|-40/-30|-20/-20:6:0:-90:0.2','compand=attacks=0:decays=0.5:points=-80/-80|-12/-12|0/-6:soft-knee=2:gain=1'],
  parse:parseAudioCompand,
  // delay > 0 regroups its output: the first delay_samples are held back and drained at EOF in 2048-sample frames.
  capabilities:step=>({generatesOutput:step.delay>0,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  count(step,samples,rate){
    if(step.delay<=0)return {samples,buffers:[]};
    if(rate===undefined)invalid('compand delay planning requires a known sample rate');
    const delay=BigInt(compandDelaySamples(step,rate)),held=samples<delay?samples:delay,chunk=BigInt(compandDrainSamples);
    if(delay<=0n||held===0n)return {samples,buffers:[]};
    return {samples,buffers:[Number(held<chunk?held:chunk)],packets:{selection:{start:held,samples:samples-held},trailing:{samples:held,span:chunk}}};
  },
  formats:()=>['dblp'],
  constraint:step=>format=>{compandChannels(step,format.sampleRate,format.channels);},
  stream:(step,frames,options,_configured,negotiated)=>compandAudio(step,frames,options,negotiated),
  // One output frame plus the delay ring (delay_samples doubles per channel) and one volume per channel.
  reserve(step,{sampleRate,channels}){const {delaySamples}=compandChannels(step,sampleRate,channels);return {frames:1,buffers:[],stateBytes:BigInt(Math.max(0,delaySamples)+1)*BigInt(channels)*8n};}
});
