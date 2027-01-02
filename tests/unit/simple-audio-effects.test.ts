import {expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {AudioFilterError,audioFilterCapabilities,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {darwinExp,darwinExp2,darwinLog,darwinSinCos} from '../../packages/avfilter/src/audio/darwin-libm.js';
import {darwinSinLarge,hostSinAll} from '../../packages/avfilter/src/audio/darwin-sin-large.js';
import {darwinSinf} from '../../packages/avfilter/src/showspectrum-libm.js';
import {crusherPlan} from '../../packages/avfilter/src/audio/acrusher.js';
import type {AudioCrusherStep} from '../../packages/avfilter/src/audio/acrusher.js';
import {contrastFactor} from '../../packages/avfilter/src/audio/acontrast.js';
import type {AudioContrastStep} from '../../packages/avfilter/src/audio/acontrast.js';
import {crossfeedCoefficients} from '../../packages/avfilter/src/audio/crossfeed.js';
import type {AudioCrossfeedStep} from '../../packages/avfilter/src/audio/crossfeed.js';
import {subBoostBypass,subBoostPlan} from '../../packages/avfilter/src/audio/asubboost.js';
import type {AudioSubBoostStep} from '../../packages/avfilter/src/audio/asubboost.js';
import {exciterParams} from '../../packages/avfilter/src/audio/aexciter.js';
import type {AudioExciterStep} from '../../packages/avfilter/src/audio/aexciter.js';
const step=<T>(text:string)=>compileAudioFilterChain(text).steps[0] as unknown as T;
const refuse=(text:string,message:string|RegExp)=>{expect(()=>compileAudioFilterChain(text),text).toThrow(AudioFilterError);expect(()=>compileAudioFilterChain(text),text).toThrow(message);};
const view=new DataView(new ArrayBuffer(8));
const fromHex=(hex:string)=>{view.setBigUint64(0,BigInt(`0x${hex}`));return view.getFloat64(0);};
const toHex=(value:number)=>{view.setFloat64(0,value);return view.getBigUint64(0).toString(16).padStart(16,'0');};
/** Exact fused multiply-adds (the BigInt reference, independent of darwin-libm's fast path). */
const fma=(a:number,b:number,c:number)=>Number.isFinite(a)&&Number.isFinite(b)&&Number.isFinite(c)?fusedMultiplyAdd(a,b,c,53):a*b+c,fmaf=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,24),f=Math.fround;
let seed=0x13579b;const random=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed/2**32;};
const M_PI=3.141592653589793,M_PI_2=1.5707963267948966;
it('parses every option table: defaults, shorthand order, names, unit constants, bools and expressions',()=>{
 expect(step('acrusher')).toEqual({name:'acrusher',levelIn:1,levelOut:1,bits:8,mix:0.5,mode:'lin',dc:1,aa:0.5,samples:1,lfo:false,lforange:20,lforate:0.3});
 expect(step('acrusher=0.5:2:6:1:log:1.5:0.7:10:1:30:2')).toEqual({name:'acrusher',levelIn:0.5,levelOut:2,bits:6,mix:1,mode:'log',dc:1.5,aa:0.7,samples:10,lfo:true,lforange:30,lforate:2});
 for(const [value,lfo]of [['YES',true],['On',true],['enabled',true],['1',true],['+1',true],['n',false],['Disable',false],['00',false],['',false],['4294967296',false],['4294967297',true],['-4294967295',true]] as const)expect(step<AudioCrusherStep>(`acrusher=lfo=${value}`).lfo,value).toBe(lfo);
 expect(step('acrusher=mode=1:bits=max:mix=min:dc=default:lforate=2*3')).toMatchObject({mode:'log',bits:64,mix:0,dc:1,lforate:6});
 expect(step('acontrast')).toEqual({name:'acontrast',contrast:33});
 expect(step<AudioContrastStep>('acontrast=12.34').contrast).toBe(f(12.34));expect(step<AudioContrastStep>('acontrast=contrast=max/3').contrast).toBe(f(100/3));
 expect(contrastFactor(step('acontrast'))).toBe(f(33/750));
 expect(step('crossfeed')).toEqual({name:'crossfeed',strength:0.2,range:0.5,slope:0.5,levelIn:0.9,levelOut:1});
 expect(step('crossfeed=1:1:0.01:1:1:0')).toEqual({name:'crossfeed',strength:1,range:1,slope:0.01,levelIn:1,levelOut:1});
 expect(step('asubboost')).toEqual({name:'asubboost',dry:1,wet:1,boost:2,decay:0,feedback:0.9,cutoff:100,slope:0.5,delay:20,channels:null,channelsText:'all'});
 expect(step('asubboost=0.5:0.6:3:0.2:0.1:200:0.3:40:FL+LFE')).toMatchObject({dry:0.5,wet:0.6,boost:3,decay:0.2,feedback:0.1,cutoff:200,slope:0.3,delay:40,channels:[0,3],channelsText:'FL+LFE'});
 expect(step<AudioSubBoostStep>('asubboost=channels=5.1').channels).toEqual([0,1,2,3,4,5]);expect(step<AudioSubBoostStep>('asubboost=channels=FR+FL').channels).toEqual([1,0]);
 expect(step('aexciter')).toEqual({name:'aexciter',levelIn:1,levelOut:1,amount:1,drive:8.5,blend:0,freq:7500,ceil:9999,listen:false});
 expect(step('aexciter=1:2:3:4:5:6000:12000:true')).toEqual({name:'aexciter',levelIn:1,levelOut:2,amount:3,drive:4,blend:5,freq:6000,ceil:12000,listen:true});
 for(const text of ['acrusher','acontrast','crossfeed','asubboost','aexciter'])expect(Object.isFrozen(step(text)),text).toBe(true);
});
it('refuses native range and parse failures and the accepted forms this port does not implement, with exact messages',()=>{
 refuse('acrusher=bits=0.5','Value 0.5 for acrusher bits is out of range [1 - 64]');refuse('acrusher=level_in=65',/level_in is out of range \[0.015625 - 64\]/);
 refuse('acrusher=mode=cubic',"Only constants and decimal integers are implemented for acrusher mode: 'cubic'");refuse('acrusher=mode=2','Value 2 for acrusher mode is out of range [0 - 1]');
 refuse('acrusher=lfo=2','Unable to parse "lfo" option value "2" as boolean in acrusher');refuse('acrusher=lfo=auto','Unable to parse "lfo" option value "auto" as boolean in acrusher');
 refuse('acrusher=lfo=0.5','Unable to parse "lfo" option value "0.5" as boolean in acrusher');refuse('acrusher=lfo=+','Unable to parse "lfo" option value "+" as boolean in acrusher');
 refuse('acrusher=lfo=99999999999999999999','Unable to parse "lfo" option value "99999999999999999999" as boolean in acrusher');
 refuse('acrusher=enable=1','acrusher timeline enable is not implemented');refuse('acrusher=threads=2','acrusher option threads is not implemented');refuse('acrusher=foo=1','Unsupported acrusher option: foo');
 refuse('acrusher=1:1:1:1:1:1:1:1:1:1:1:1',/No option name near '1' in acrusher/);refuse("acrusher=bits='4'",'Quoted or escaped acrusher options are not implemented');refuse('acrusher=bits=0/0',/nan result/);
 refuse('acontrast=101','Value 101 for acontrast contrast is out of range [0 - 100]');refuse('acontrast=enable=1',"Timeline ('enable' option) is not supported with filter acontrast");
 refuse('crossfeed=slope=0',/crossfeed slope is out of range \[0.01 - 1\]/);refuse('crossfeed=block_size=40000',/crossfeed block_size is out of range \[0 - 32768\]/);
 refuse('crossfeed=block_size=256','crossfeed block_size 256 (the reversed block filter with its one-block delay) is not implemented');refuse('crossfeed=enable=1','crossfeed timeline enable is not implemented');
 refuse('asubboost=cutoff=49',/asubboost cutoff is out of range \[50 - 900\]/);refuse('asubboost=enable=1','asubboost timeline enable is not implemented');
 refuse('asubboost=channels=nonsense',"asubboost channels 'nonsense' (which native ignores, bypassing every channel) is not implemented");
 refuse('asubboost=channels=3C',"asubboost channels '3C' (which native ignores, bypassing every channel) is not implemented");refuse('asubboost=channels=ambisonic 1',"asubboost channels 'ambisonic 1' is not implemented");
 refuse('aexciter=ceil=9998',/aexciter ceil is out of range \[9999 - 20000\]/);refuse('aexciter=listen=maybe','Unable to parse "listen" option value "maybe" as boolean in aexciter');refuse('aexciter=enable=1','aexciter timeline enable is not implemented');
});
const large=JSON.parse(readFileSync(new URL('../fixtures/darwin-libm/sin-large.json',import.meta.url),'utf8')) as {sin:[string,string][]};
it('reproduces libsystem_m sin() beyond 2^19 (its Payne-Hanek path) bit for bit on recorded reference-host values',()=>{
 expect(large.sin.length).toBe(1606);let math=0;
 for(const [input,result]of large.sin){const x=fromHex(input);expect(toHex(hostSinAll(x)),input).toBe(result);if(Math.abs(x)>=fromHex('412000013be57a40'))expect(toHex(darwinSinLarge(x)),input).toBe(result);if(toHex(Math.sin(x))!==result)math++;}
 // V8's Math.sin differs from the host on dozens of these arguments.
 expect(math).toBeGreaterThan(50);
 expect(hostSinAll(Infinity)).toBeNaN();expect(hostSinAll(-Infinity)).toBeNaN();expect(hostSinAll(NaN)).toBeNaN();expect(hostSinAll(-0)).toBe(-0);
 expect(()=>darwinSinLarge(1)).toThrow(RangeError);
});
const frame=(format:AudioSampleFormat,channels:number,values:readonly number[],pts:bigint,rate:number,layout?:string):AudioFrameData=>{
 const width=format.startsWith('dbl')?8:format.startsWith('s16')?2:4,samples=values.length/channels,data=new Uint8Array(values.length*width),dataView=new DataView(data.buffer),planar=format.endsWith('p');
 values.forEach((value,index)=>{const channel=index%channels,sample=Math.floor(index/channels),at=(planar?channel*samples+sample:index)*width;
  if(format.startsWith('dbl'))dataView.setFloat64(at,value,true);else if(format.startsWith('flt'))dataView.setFloat32(at,value,true);else dataView.setInt16(at,value,true);});
 return {sampleRate:rate,channels,channelLayout:layout??(channels===1?'mono':channels===2?'stereo':`${channels} channels`),sampleFormat:format,samples,planes:planar?Array.from({length:channels},(_,c)=>data.subarray(c*samples*width,(c+1)*samples*width)):[data],pts:{value:pts,timeBase:{num:1n,den:BigInt(rate)}}};
};
const values=(output:AudioFrameData):number[]=>{
 const format=output.sampleFormat,width=format.startsWith('dbl')?8:4,planar=format.endsWith('p'),result:number[]=[];
 for(let n=0;n<output.samples;n++)for(let c=0;c<output.channels;c++){const plane=output.planes[planar?c:0]!,planeView=new DataView(plane.buffer,plane.byteOffset,plane.byteLength),at=(planar?n:n*output.channels+c)*width;
  result.push(format.startsWith('dbl')?planeView.getFloat64(at,true):planeView.getFloat32(at,true));}
 return result;
};
async function run(chain:string,format:AudioSampleFormat,channels:number,rate:number,input:readonly number[],splits:readonly number[],output:AudioSampleFormat,layout?:string):Promise<{out:number[];frames:AudioFrameData[]}>{
 const frames:AudioFrameData[]=[];let at=0,pts=0n;
 for(let k=0;at<input.length/channels;k++){const count=Math.min(splits[k%splits.length]!,input.length/channels-at);frames.push(frame(format,channels,input.slice(at*channels,(at+count)*channels),pts,rate,layout));at+=count;pts+=BigInt(count);}
 const result:AudioFrameData[]=[];
 for await(const out of compileAudioFilterChain(chain,{outputSampleFormat:output}).process((async function*(){yield* frames;})(),{maxFrameBytes:1<<24}))result.push(out);
 return {out:result.flatMap(values),frames:result};
}
/** af_acrusher.c restated function by function (samplereduction, add_dc, factor, bitreduction, lfo_get, lfo_advance, filter_frame), with an exact fma at
 * every fmadd/fnmadd site of af_acrusher.o and the reference-host sin/exp/log/exp2. */
function naiveCrusher(s:AudioCrusherStep,rate:number,channels:number,input:readonly number[]):number[]{
 // roundf of a double: rounded to float first, then half away from zero, keeping the sign of zero.
 const roundf=(y:number)=>{const r=f(y);if(!Number.isFinite(r))return r;const a=Math.floor(Math.abs(r)+0.5);return r<0||Object.is(r,-0)?-a:a;};
 const round=(y:number)=>Math.sign(y)*Math.floor(Math.abs(y)+0.5);
 const idc=1/s.dc,coeff=darwinExp2(s.bits)-1,sqr=Math.sqrt(coeff/2),aa1=(1-s.aa)/2,rad=s.lforange/2;
 let smin=Math.max(s.samples-rad,1);const sunder=s.samples-rad-smin;let smax=Math.min(s.samples+rad,250);const sover=s.samples+rad-smax;smax-=sunder;smin-=sover;const sdiff=smax-smin;
 let samples=s.samples,rnd=round(s.samples),phase=0;
 const sr=Array.from({length:channels},()=>({target:0,real:0,samples:0,last:0}));
 const samplereduction=(c:{target:number;real:number;samples:number;last:number},x:number)=>{c.samples++;if(c.samples>=rnd){c.target+=samples;c.real+=rnd;if(c.target+samples>=c.real+1){c.last=x;c.target=0;c.real=0;}c.samples=0;}return c.last;};
 const factor=(y:number,k:number)=>0.5*(hostSinAll(M_PI*(Math.abs(y-k)-aa1)/s.aa-M_PI_2)+1);
 const bitreduction=(x:number)=>{
  x=x>0?x*s.dc:x*idc;let k:number;
  if(s.mode==='lin'){
   const y=x*coeff;k=roundf(y);
   if(k-aa1<=y&&y<=k+aa1)k/=coeff;
   else if(y>k+aa1)k=fma((k+1)/coeff-k/coeff,factor(y,k),k/coeff);
   else k=fma(-(k/coeff-(k-1)/coeff),factor(y,k),k/coeff);
  }else{
   const y=fma(sqr,darwinLog(Math.abs(x)),sqr*sqr);k=roundf(y);
   if(!x)k=0;
   else if(k-aa1<=y&&y<=k+aa1)k=x/Math.abs(x)*darwinExp(k/sqr-sqr);
   else if(y>k+aa1){const e=darwinExp(k/sqr-sqr);k=(x>0?1:-1)*fma(darwinExp((k+1)/sqr-sqr)-e,factor(y,k),e);}
   else{const e=darwinExp(k/sqr-sqr);k=x/Math.abs(x)*fma(-(e-darwinExp((k-1)/sqr-sqr)),factor(y,k),e);}
  }
  k=fma(x-k,s.mix,k);
  return k>0?k*idc:k*s.dc;
 };
 const out:number[]=[];
 for(let n=0;n<input.length/channels;n++){
  if(s.lfo){let phs=Math.min(100,phase/Math.min(1.99,Math.max(0.01,1))+0);if(phs>1)phs%=1;samples=fma(sdiff,hostSinAll((phs*360)*M_PI/180)*0.5+0.5,smin);rnd=round(samples);}
  for(let c=0;c<channels;c++){const src=input[n*channels+c]!;const sample=fma(s.mix,samplereduction(sr[c]!,src*s.levelIn),src*(1-s.mix)*s.levelIn);out.push(bitreduction(sample)*s.levelOut);}
  if(s.lfo){phase=Math.abs(fma(1*s.lforate,1/rate,phase));if(phase>=1)phase%=1;}
 }
 return out;
}
it('plans acrusher as config_input does and runs it like the restated C across odd frame splits, lin/log and LFO',async()=>{
 expect(crusherPlan(step('acrusher'))).toEqual({idc:1,coeff:255,sqr:Math.sqrt(127.5),aa1:0.25,round:1,smin:1,sdiff:20});
 // samples 7.5 rounds half away; lforange 250: smin = max(-117.5, 1) = 1, sunder = -118.5, smax = min(132.5, 250) + 118.5 = 251, sover = 0, sdiff = 250.
 expect(crusherPlan(step('acrusher=samples=7.5:lforange=250'))).toMatchObject({round:8,smin:1,sdiff:250});
 expect(crusherPlan(step('acrusher=samples=2.5')).round).toBe(3);expect(crusherPlan(step('acrusher=bits=2.5')).coeff).toBe(darwinExp2(2.5)-1);
 for(const [text,rate]of [['acrusher',44100],['acrusher=bits=4:mix=0.8:mode=log:aa=0.2:samples=3',8000],['acrusher=0.5:2:6:1:lin:1.5:0.7:10:1:30:2',48000],['acrusher=bits=1:mix=1:aa=0:dc=0.25',8000],
  ['acrusher=samples=7.5:lfo=1:lforange=250:lforate=200',8000],['acrusher=mode=log:bits=2.5:samples=250:lfo=true:lforange=1:lforate=0.01',44100],['acrusher=bits=40:aa=0.05:mix=0.9',44100]] as const)for(const channels of [1,2,3]){
  const s=step<AudioCrusherStep>(text),input=Array.from({length:2000*channels},(_,i)=>i===0?0:(random()*2-1)*1.2),expected=naiveCrusher(s,rate,channels,input);
  const {out,frames}=await run(text,'dbl',channels,rate,input,[1,777,64],'dbl');
  expect(out.map(toHex),`${text}/${channels}`).toEqual(expected.map(toHex));expect(frames.every(x=>x.sampleFormat==='dbl')).toBe(true);expect(frames.map(x=>x.samples).slice(0,3)).toEqual([1,777,64]);
 }
},120000);
it('runs acontrast like the restated C in every working format, with the reference-host sinf/sin and one fused multiply-add',async()=>{
 for(const text of ['acontrast','acontrast=0','acontrast=100','acontrast=12.34'])for(const format of ['flt','fltp','dbl','dblp'] as const){
  const s=step<AudioContrastStep>(text),contrast=f(s.contrast/750),input=Array.from({length:1500*2},(_,i)=>i===0?-0:(random()*2-1)*(i%50===0?3000:1.3)).map(v=>format.startsWith('flt')?f(v):v);
  // filter_flt: float d = src * M_PI_2; dst = sinf(d + contrast * sinf(d * 4)); filter_dbl: the double version with sin().
  const expected=input.map(src=>{if(format.startsWith('flt')){const d=f(src*M_PI_2);return darwinSinf(fmaf(contrast,darwinSinf(f(d*4)),d));}const d=src*M_PI_2;return hostSinAll(fma(contrast,hostSinAll(d*4),d));});
  const {out,frames}=await run(text,format,2,44100,input,[5,1000],format);
  expect(out.map(toHex),`${text}/${format}`).toEqual(expected.map(toHex));expect(frames.every(x=>x.sampleFormat===format)).toBe(true);
 }
 // Integer input negotiates the native pick from flt/fltp/dbl/dblp.
 expect(compileAudioFilterChain('acontrast',{outputSampleFormat:'s16'}).negotiatedSampleFormats('s16')).toEqual(['flt']);
 expect(compileAudioFilterChain('acontrast',{outputSampleFormat:'dbl'}).negotiatedSampleFormats('dbl')).toEqual(['dbl']);
},120000);
/** af_crossfeed.c config_input and the block_size 0 loop restated, fused where af_crossfeed.o fuses. */
function naiveCrossfeed(s:AudioCrossfeedStep,rate:number,input:readonly number[]):number[]{
 const A=darwinExp2(3.321928094887362*(s.strength*-30/40)),w0=2*M_PI*(1-s.range)*2100/rate,[sin,cos]=darwinSinCos(w0);
 const alpha=sin/2*Math.sqrt(fma(A+1/A,1/s.slope-1,2));
 let a0=fma(2*Math.sqrt(A),alpha,fma(A-1,cos,A+1)),a1=-2*fma(A+1,cos,A-1),a2=fma(-2*Math.sqrt(A),alpha,fma(A-1,cos,A+1));
 let b0=A*fma(2*Math.sqrt(A),alpha,fma(-(A-1),cos,A+1)),b1=2*A*fma(-(A+1),cos,A-1),b2=A*fma(-2*Math.sqrt(A),alpha,fma(-(A-1),cos,A+1));
 a1/=a0;a2/=a0;b0/=a0;b1/=a0;b2/=a0;a0=1;
 const out:number[]=[];let w1=0,w2=0;
 for(let n=0;n<input.length/2;n++){
  const l=input[2*n]!,r=input[2*n+1]!,mid=(l+r)*s.levelIn*0.5,side=(l-r)*s.levelIn*0.5,oside=fma(side,b0,w1);
  w1=fma(-a1,oside,fma(b1,side,w2));w2=fma(b2,side,-a2*oside);
  out.push((mid+oside)*s.levelOut,(mid-oside)*s.levelOut);
 }
 return out;
}
it('computes crossfeed coefficients as config_input does and runs the block_size 0 loop like the restated C on stereo only',async()=>{
 const c=crossfeedCoefficients(step('crossfeed'),44100);expect(c.length).toBe(5);expect(c.every(Number.isFinite)).toBe(true);
 for(const [text,rate]of [['crossfeed',44100],['crossfeed=strength=1:range=1:slope=0.01',8000],['crossfeed=0:0:1:1:1',48000],['crossfeed=strength=0.7:range=0.2:slope=0.3:level_in=0.5:level_out=0.8',96000]] as const){
  const s=step<AudioCrossfeedStep>(text),input=Array.from({length:3000*2},()=>(random()*2-1)*0.9),expected=naiveCrossfeed(s,rate,input);
  const {out,frames}=await run(text,'dbl',2,rate,input,[2,1499],'dbl');
  expect(out.map(toHex),`${text}/${rate}`).toEqual(expected.map(toHex));expect(frames.every(x=>x.sampleFormat==='dbl')).toBe(true);
 }
 const chain=compileAudioFilterChain('crossfeed');
 expect(chain.validateInputFormat({sampleRate:44100,channels:2,channelLayout:'stereo'})).toBeUndefined();
 for(const format of [{sampleRate:44100,channels:1,channelLayout:'mono'},{sampleRate:44100,channels:6,channelLayout:'unspecified'},{sampleRate:44100,channels:2,channelLayout:'downmix'},{sampleRate:44100,channels:2,channelLayout:'2 channels'}])
  expect(()=>chain.validateInputFormat(format),format.channelLayout).toThrow('crossfeed requires a stereo layout');
});
/** af_asubboost.c get_coeffs/filter_channels restated, fused where af_asubboost.o fuses; av_clipd is FFMIN(FFMAX(x, 0), max). */
function naiveSubBoost(s:AudioSubBoostStep,rate:number,channels:number,input:readonly number[],bypass:readonly boolean[]):number[]{
 const w0=2*M_PI*s.cutoff/rate,[sin,cos]=darwinSinCos(w0),alpha=sin/2*Math.sqrt(fma(1/s.slope-1,2,2));
 const a0=1+alpha,a1=-2*cos/a0,a2=(1-alpha)/a0,b0=(1-cos)/2/a0,b1=(1-cos)/a0,b2=(1-cos)/2/a0,bufferSamples=Math.trunc(rate*s.delay/1000);
 const clip=(x:number,max:number)=>{const y=x>0?x:0;return y>max?max:y;};
 const out=[...input];
 for(let ch=0;ch<channels;ch++){
  if(bypass[ch])continue;
  const buffer=new Float64Array(Math.trunc(rate/10)),w=[0,0,0];let wp=0;
  for(let n=0;n<input.length/channels;n++){
   const src=input[n*channels+ch]!,o=fma(src,b0,w[0]!);
   w[0]=fma(-a1,o,fma(b1,src,w[1]!));w[1]=fma(b2,src,-a2*o);
   buffer[wp]=fma(buffer[wp]!,s.decay,o*s.feedback);
   const boost=clip((1-Math.abs(src*s.dry))/Math.abs(buffer[wp]!),s.boost);
   w[2]=clip(boost>w[2]!?fma(w[2]!,1-0.00001,0.00001*boost):fma(w[2]!,0.00001,(1-0.00001)*boost),s.boost);
   out[n*channels+ch]=fma(src,s.dry,w[2]!*buffer[wp]!*1)*s.wet;
   if(++wp>=bufferSamples)wp=0;
  }
 }
 return out;
}
it('plans asubboost as get_coeffs does, selects channels by id and runs like the restated C in dblp',async()=>{
 const plan=subBoostPlan(step('asubboost'),44100);expect(plan).toMatchObject({bufferSamples:882,bufferLength:4410});
 expect(subBoostPlan(step('asubboost=delay=100'),44100).bufferSamples).toBe(4410);expect(subBoostPlan(step('asubboost=delay=1'),50).bufferSamples).toBe(0);
 expect(()=>subBoostPlan(step('asubboost'),9)).toThrow('asubboost at 9 Hz allocates an empty delay buffer, which native writes out of bounds');
 expect(subBoostBypass(step('asubboost=channels=FL+LFE'),{channels:6,channelLayout:'5.1'})).toEqual([false,true,true,false,true,true]);
 expect(subBoostBypass(step('asubboost=channels=FR'),{channels:3,channelLayout:'unspecified'})).toEqual([true,false,true]);
 expect(subBoostBypass(step('asubboost=channels=FC'),{channels:2,channelLayout:'2 channels (FL+FC)'})).toEqual([true,false]);
 // Unspecified-order inputs map every index to AV_CHAN_NONE, which no s->ch_layout contains: every channel bypasses, "all" included.
 for(const text of ['asubboost','asubboost=channels=all:boost=12','asubboost=channels=FL']){
  expect(subBoostBypass(step(text),{channels:4,channelLayout:'4 channels'}),text).toEqual([true,true,true,true]);
  expect(subBoostBypass(step(text),{channels:9,channelLayout:'unspecified'}),text).toEqual(Array(9).fill(true));
  expect(subBoostBypass(step(text),{channels:11,channelLayout:'11 channels'}),text).toEqual(Array(11).fill(true));
 }
 expect(subBoostBypass(step('asubboost'),{channels:10,channelLayout:'unspecified'})).toEqual(Array(10).fill(false));
 expect(()=>subBoostBypass(step('asubboost=channels=FL'),{channels:4,channelLayout:'weird'})).toThrow("asubboost channels 'FL' on a weird input is not implemented");
 for(const [text,rate,channels,layout]of [['asubboost',44100,2,'stereo'],['asubboost=dry=0.7:wet=0.9:boost=6:decay=0.4:feedback=0.5:cutoff=300:slope=0.2:delay=60',8000,1,'mono'],['asubboost=0:1:12:1:1:900:0.0001:100',48000,2,'stereo'],
  ['asubboost=channels=FR+LFE+BL:decay=0.5',44100,6,'5.1'],['asubboost=delay=1:cutoff=50',800,2,'stereo']] as const){
  const s=step<AudioSubBoostStep>(text),input=Array.from({length:3000*channels},(_,i)=>i<channels?0:(random()*2-1)*0.9),bypass=subBoostBypass(s,{channels,channelLayout:layout});
  const {out,frames}=await run(text,'dbl',channels,rate,input,[1,999],'dbl',layout);
  expect(out.map(toHex),`${text}/${rate}`).toEqual(naiveSubBoost(s,rate,channels,input,bypass).map(toHex));expect(frames.every(x=>x.sampleFormat==='dblp')).toBe(true);
 }
},120000);
/** af_aexciter.c set_params/bprocess/distortion_process/filter_frame restated, fused where af_aexciter.o fuses. */
function naiveExciter(s:AudioExciterStep,rate:number,channels:number,input:readonly number[]):number[]{
 const M=(x:number)=>Math.abs(x)>0.00000001?x:0,D=(x:number)=>{x=Math.abs(x);return x>0.00000001?Math.sqrt(x):0;};
 const rdrive=12/s.drive,rbdr=rdrive/(10.5-s.blend)*780/33,kpa=D(fma(rdrive*rdrive,2,-1))+1,kpb=(2-kpa)/2,ap=(fma(rdrive,rdrive,-kpa)+1)/2;
 const kc=kpa/D(fma(D(fma(rdrive*rdrive,2,-1)),2,-(2*rdrive*rdrive))),srct=(0.1*rate)/fma(rate,0.1,1),sq=fma(kc,kc,1),knb=-1*rbdr/D(sq),kna=2*kc*rbdr/D(sq),an=rbdr*rbdr/sq;
 const imr=fma(knb,2,D(fma(kna,2,4*an)-1)),pwrq=2/(imr+1);
 const biquad=(freq:number,high:boolean)=>{const [sin,cos]=darwinSinCos(2*M_PI*freq/rate),alpha=sin/(2*0.707),a0=1+alpha,a1=-2*cos,a2=1-alpha;
  const b0=high?(1+cos)/2:(1-cos)/2,b1=high?-(1+cos):1-cos;return [-a1/a0,-a2/a0,b0/a0,b1/a0,b0/a0];};
 const hp=biquad(s.freq,true),lp=biquad(s.ceil,false);
 const bprocess=(x:number,c:readonly number[],w:number[],i:number)=>{const o=fma(c[2]!,x,w[i]!);w[i]=fma(c[0]!,o,fma(c[3]!,x,w[i+1]!));w[i+1]=fma(c[4]!,x,c[1]!*o);return o;};
 const state=Array.from({length:channels},()=>({prevMed:0,prevOut:0,hw:[0,0,0,0,0,0,0,0],lw:[0,0,0,0]}));
 const out:number[]=[];
 for(let n=0;n<input.length/channels;n++)for(let c=0;c<channels;c++){
  const src=input[n*channels+c]!,p=state[c]!;let proc=src*s.levelIn;
  proc=bprocess(proc,hp,p.hw,0);proc=bprocess(proc,hp,p.hw,2);
  const med=proc>=0?(D(fma(proc,kpa-proc,ap))+kpb)*pwrq:(D(fma(-proc,kna+proc,an))+knb)*pwrq*-1;
  proc=srct*(med-p.prevMed+p.prevOut);p.prevMed=M(med);p.prevOut=M(proc);
  proc=bprocess(proc,hp,p.hw,4);proc=bprocess(proc,hp,p.hw,6);
  if(s.ceil>=10000){proc=bprocess(proc,lp,p.lw,0);proc=bprocess(proc,lp,p.lw,2);}
  out.push(fma(proc,s.amount,(1-(s.listen?1:0))*src)*s.levelOut);
 }
 return out;
}
it('computes set_params as aexciter.o does and runs like the restated C, with and without the ceiling low-pass',async()=>{
 const p=exciterParams(step('aexciter'),44100);expect(p.hp.length).toBe(5);expect(p.lp.length).toBe(5);expect(p.rdrive).toBe(12/8.5);expect(p.srct).toBe((44100*0.1)/fma(44100,0.1,1));
 for(const [text,rate]of [['aexciter',44100],['aexciter=level_in=0.8:level_out=1.2:amount=3:drive=2:blend=-4:freq=3000:ceil=16000:listen=1',48000],['aexciter=1:1:2:5:3:9000:12000:0',96000],
  ['aexciter=amount=64:drive=0.1:blend=10:freq=2000:ceil=20000',44100],['aexciter=amount=0:drive=10:blend=-10:freq=12000:ceil=9999.5:listen=1',44100]] as const)for(const channels of [1,2,4]){
  const s=step<AudioExciterStep>(text),input=Array.from({length:2500*channels},()=>(random()*2-1)*0.9);
  const {out,frames}=await run(text,'dbl',channels,rate,input,[3,1000,17],'dbl');
  expect(out.map(toHex),`${text}/${channels}`).toEqual(naiveExciter(s,rate,channels,input).map(toHex));expect(frames.every(x=>x.sampleFormat==='dbl')).toBe(true);
 }
},120000);
it('declares capabilities, pinned formats, reservations, and refuses unstable input, budgets and cancellation',async()=>{
 for(const name of ['acrusher','crossfeed','asubboost','aexciter'])expect(audioFilterCapabilities(compileAudioFilterChain(name).steps[0]!),name).toMatchObject({reframes:true,stateless:false,generatesOutput:false,rateConversion:false,changesRate:false,flacInput:false});
 expect(audioFilterCapabilities(compileAudioFilterChain('acontrast').steps[0]!)).toMatchObject({reframes:false,stateless:true,generatesOutput:false,rateConversion:false,changesRate:false,flacInput:false});
 for(const input of ['u8','s16','s32','flt','dbl','s16p','fltp','dblp'] as const){
  for(const name of ['acrusher','crossfeed','aexciter'])expect(compileAudioFilterChain(name,{outputSampleFormat:'s16'}).negotiatedSampleFormats(input),name).toEqual(['dbl']);
  expect(compileAudioFilterChain('asubboost',{outputSampleFormat:'s16'}).negotiatedSampleFormats(input)).toEqual(['dblp']);
 }
 const reserve=(text:string,channels:number)=>[...compileAudioFilterChain(text,{outputSampleFormat:'s16'}).reservations({sampleRate:44100,channels,sampleFormat:'s16'})][0];
 expect(reserve('acrusher',3)).toEqual({frames:1,buffers:[],stateBytes:96n});expect(reserve('crossfeed',2)).toEqual({frames:1,buffers:[],stateBytes:16n});
 expect(reserve('asubboost',2)).toEqual({frames:1,buffers:[],stateBytes:2n*(4410n*8n+28n)});expect(reserve('aexciter',2)).toEqual({frames:1,buffers:[],stateBytes:2n*14n*8n});
 expect(reserve('acontrast',2)).toEqual({frames:1,buffers:[],stateBytes:0n});
 const process=(text:string,frames:AudioFrameData[],maxFrameBytes=1<<22,signal?:AbortSignal)=>(async()=>{let total=0;for await(const output of compileAudioFilterChain(text,{outputSampleFormat:'s16'}).process((async function*(){yield* frames;})(),{maxFrameBytes,...(signal?{signal}:{})}))total+=output.samples;return total;})();
 const a=frame('s16',2,[1,2,3,4],0n,8000),b=frame('s16',1,[1,2],2n,8000);
 for(const name of ['acrusher','asubboost','aexciter'])await expect(process(name,[a,b]),name).rejects.toThrow(/requires a stable input format/);
 await expect(process('crossfeed',[b])).rejects.toThrow('crossfeed requires a stereo layout');
 await expect(process('asubboost',[frame('s16',2,[1,2],0n,192000)],1<<10)).rejects.toThrow('asubboost delay buffer exceeds allocation limit');
 const controller=new AbortController();controller.abort();for(const name of ['acrusher','acontrast','crossfeed','asubboost','aexciter'])await expect(process(name,[a],1<<20,controller.signal),name).rejects.toThrow();
 const empty=async(text:string)=>{let emitted=0;for await(const output of compileAudioFilterChain(text,{outputSampleFormat:'s16'}).process((async function*(){})(),{maxFrameBytes:1<<20,inputFormat:{sampleRate:8000,channels:2,channelLayout:'stereo',sampleFormat:'s16',pts:{value:0n,timeBase:{num:1n,den:8000n}}}}))emitted+=output.samples;return emitted;};
 for(const name of ['acrusher','acontrast','crossfeed','asubboost','aexciter'])expect(await empty(name),name).toBe(0);
 expect(compileAudioFilterChain('acrusher').planSamples(1234n,8000,{channels:2}).samples).toBe(1234n);
});
