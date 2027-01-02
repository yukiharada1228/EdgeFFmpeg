import {expect,it} from 'vitest';
import {AudioFilterError,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {aemphasis,aemphasisCurve} from '../../packages/avfilter/src/audio/aemphasis.js';
import type {AudioEmphasisBiquad,AudioEmphasisStep} from '../../packages/avfilter/src/audio/aemphasis.js';
import {aemphasisSampleRates} from '../../packages/avfilter/src/audio/reference-libm-domain.js';
import {referenceLibm} from '../../packages/avfilter/src/audio/reference-libm.js';
async function* input(...frames:AudioFrameData[]){yield*frames;}
async function collect(frames:AsyncIterable<AudioFrameData>|(()=>AsyncIterable<AudioFrameData>)){if(typeof frames==='function')frames=frames();const result:AudioFrameData[]=[];for await(const value of frames)result.push(value);return result;}
const step=(text:string)=>aemphasis.parse(text);
const FMA=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53),M_PI=Math.PI;
const libm=(fn:'sincos'|'pow'|'hypot',...args:number[])=>referenceLibm('t',fn,...args);
/** config_input as written in af_aemphasis.c (corner frequencies evaluated from the time constants at run time), with the sums the
 * reference object contracts written as exact multiply-adds in its association order. */
function referenceCurve(s:Pick<AudioEmphasisStep,'type'|'mode'>,sr:number):{r1:AudioEmphasisBiquad;brickw:AudioEmphasisBiquad;useBrickw:boolean}{
  let i=0,j=0,k=0,tau1,tau2,tau3;
  switch(s.type){
    case 0:i=100.;j=500.;k=1590.;break;
    case 1:i=70.;j=500.;k=2500.;break;
    case 2:i=50.;j=353.;k=3180.;break;
    case 4:tau1=0.000050;tau2=0.000015;tau3=0.0000001;i=1./(2.*M_PI*tau1);j=1./(2.*M_PI*tau2);k=1./(2.*M_PI*tau3);break;
    case 5:tau1=0.000050;tau2=tau1/20;tau3=tau1/50;i=1./(2.*M_PI*tau1);j=1./(2.*M_PI*tau2);k=1./(2.*M_PI*tau3);break;
    case 6:tau1=0.000075;tau2=tau1/20;tau3=tau1/50;i=1./(2.*M_PI*tau1);j=1./(2.*M_PI*tau2);k=1./(2.*M_PI*tau3);break;
    default:tau1=0.003180;tau2=0.000318;tau3=0.000075;i=1./(2.*M_PI*tau1);j=1./(2.*M_PI*tau2);k=1./(2.*M_PI*tau3);
  }
  i*=2*M_PI;j*=2*M_PI;k*=2*M_PI;
  const t=1./sr;let r1:AudioEmphasisBiquad,useBrickw:boolean;
  if(s.type===7||s.type===8){
    const tau=s.type===7?0.000050:0.000075,f=1.0/(2*M_PI*tau),nyq=sr*0.5,gain=Math.sqrt(1.0+nyq*nyq/(f*f)),cfreq=Math.sqrt((gain-1.0)*f*f);
    const q=libm('pow',(sr/(s.type===8?3269.0:4750.0))+19.5,-0.25)[0]!,peak=s.mode===0?1./gain:gain;
    // set_highshelf_rbj
    const A=Math.sqrt(peak),w0=cfreq*2*M_PI/sr,[sn,cw0]=libm('sincos',w0) as [number,number],alpha=sn/(2*q),tmp=2*Math.sqrt(A)*alpha;
    const a0=A*(FMA(A-1,cw0,A+1)+tmp),a1=-2*A*FMA(A+1,cw0,A-1),a2=A*(FMA(A-1,cw0,A+1)-tmp),b0=FMA(-(A-1),cw0,A+1)+tmp,b1=2*FMA(-(A+1),cw0,A-1),b2=FMA(-(A-1),cw0,A+1)-tmp,ib0=1/b0;
    r1={a0:a0*ib0,a1:a1*ib0,a2:a2*ib0,b1:b1*ib0,b2:b2*ib0};useBrickw=false;
  }else{
    const poles=FMA(i*k*t,t,FMA(2.*k,t,FMA(2.*i,t,4.))),zeros=FMA(t,2.,j*t*t),lin=FMA(i*k*t,t,FMA(-(2.*k),t,FMA(-(2.*i),t,4.))),quad=FMA(2.*i*k*t,t,-8.),zm=FMA(t,-2.,j*t*t);
    let a0,a1,a2,b1,b2;
    if(s.mode===0){const g=1./poles;a0=zeros*g;a1=(2.*j*t*t)*g;a2=zm*g;b1=quad*g;b2=lin*g;}else{const g=1./zeros;a0=poles*g;a1=quad*g;a2=lin*g;b1=(2.*j*t*t)*g;b2=zm*g;}
    // freq_gain(&coeffs, 1000.0, sr)
    const freq=1000.0*(2.0*M_PI/sr),[sn,zr]=libm('sincos',freq) as [number,number],zi=-sn,zz=FMA(zr,zr,-(zi*zi));
    const num=libm('hypot',FMA(a2,zz,FMA(a1,zr,a0)),FMA(a1,zi,2*a2*zr*zi))[0]!,den=libm('hypot',FMA(b2,zz,FMA(b1,zr,1)),FMA(b1,zi,2*b2*zr*zi))[0]!;
    const gc=1.0/(num/den);r1={a0:a0*gc,a1:a1*gc,a2:a2*gc,b1,b2};useBrickw=true;
  }
  // set_lp_rbj(&brickw, FFMIN(0.45 * sr, 21000.), 0.707, sr, 1.)
  const fc=Math.min(0.45*sr,21000.),omega=2.0*M_PI*fc/sr,[sn,cs]=libm('sincos',omega) as [number,number],alpha=sn/(2*0.707),inv=1.0/(1.0+alpha),a0=1*inv*(1.0-cs)*0.5;
  return {r1,brickw:{a0,a1:a0+a0,a2:a0,b1:(-2.0*cs*inv),b2:((1.0-alpha)*inv)},useBrickw};
}
function biquad(bq:AudioEmphasisBiquad,dst:Float64Array,src:Float64Array,w:number[],offset:number,levelIn:number,levelOut:number){
  let w1=w[offset]!,w2=w[offset+1]!;
  for(let i=0;i<src.length;i++){const n=src[i]!*levelIn,tmp=FMA(-w2,bq.b2,FMA(-w1,bq.b1,n)),out=FMA(w2,bq.a2,FMA(tmp,bq.a0,w1*bq.a1));w2=w1;w1=tmp;dst[i]=out*levelOut;}
  w[offset]=w1;w[offset+1]=w2;
}
function reference(s:AudioEmphasisStep,rate:number,src:Float64Array):Float64Array{
  const curve=referenceCurve(s,rate),dst=new Float64Array(src.length),w=[0,0,0,0];
  if(curve.useBrickw){biquad(curve.brickw,dst,src,w,2,s.levelIn,1.);biquad(curve.r1,dst,dst,w,0,1.,s.levelOut);}else biquad(curve.r1,dst,src,w,0,s.levelIn,s.levelOut);
  return dst;
}
function frames(channels:readonly Float64Array[],sizes:readonly number[],rate:number):AudioFrameData[]{
  const result:AudioFrameData[]=[];let offset=0;
  for(const size of sizes){result.push({sampleRate:rate,channels:channels.length,channelLayout:channels.length===1?'mono':channels.length===2?'stereo':'unspecified',sampleFormat:'dblp',samples:size,planes:channels.map(data=>new Uint8Array(data.slice(offset,offset+size).buffer)),pts:{value:BigInt(offset),timeBase:{num:1n,den:BigInt(rate)}}});offset+=size;}
  return result;
}
it('parses options with native defaults, the type and mode constants and expressions, and refuses invalid options',()=>{
  expect(step('aemphasis')).toEqual({name:'aemphasis',levelIn:1,levelOut:1,mode:0,type:4});
  const types=['col','emi','bsi','riaa','cd','50fm','75fm','50kf','75kf'];
  for(const [index,name]of types.entries())expect(step(`aemphasis=type=${name}`).type).toBe(index);
  expect(step('aemphasis=mode=production').mode).toBe(1);expect(step('aemphasis=0.5:2:1:3')).toEqual({name:'aemphasis',levelIn:0.5,levelOut:2,mode:1,type:3});
  expect(step('aemphasis=type=riaa+1').type).toBe(4);expect(step('aemphasis=level_in=0:level_out=64')).toMatchObject({levelIn:0,levelOut:64});
  const refused:[string,string][]=[
    ['aemphasis=level_out=-1','Value -1 for aemphasis option level_out out of range [0 - 64]'],['aemphasis=type=10','Value 10 for aemphasis option type out of range [0 - 8]'],
    ['aemphasis=mode=-1','Value -1 for aemphasis option mode out of range [0 - 1]'],['aemphasis=q=1','Unsupported aemphasis option: q'],['aemphasis=enable=1','aemphasis option enable is not implemented'],
    ['aemphasis=1:1:0:3:2','No aemphasis option name near 2'],['aemphasisx','Unsupported audio filter: aemphasisx']];
  for(const [text,message]of refused){expect(()=>step(text),text).toThrow(AudioFilterError);expect(()=>step(text),text).toThrow(message);}
});
it('reproduces config_input for every type and mode at every tabulated rate, including the corner constants clang folds, and refuses other rates',()=>{
  let checked=0;
  for(const rate of aemphasisSampleRates)for(let type=0;type<=8;type++)for(const mode of [0,1]){
    const ours=aemphasisCurve({type,mode},rate),expected=referenceCurve({type,mode},rate);
    expect(ours,`${rate}/${type}/${mode}`).toEqual(expected);
    for(const value of [...Object.values(ours.r1),...Object.values(ours.brickw)])expect(Number.isFinite(value)).toBe(true);
    checked++;
  }
  expect(checked).toBe(14*9*2);
  expect(aemphasisCurve({type:4,mode:0},44100).useBrickw).toBe(true);expect(aemphasisCurve({type:8,mode:1},44100).useBrickw).toBe(false);
  expect(()=>aemphasisCurve({type:4,mode:0},44000)).toThrow('which is not tabulated from the reference platform');
  for(const rate of [0,-1,1.5])expect(()=>aemphasisCurve({type:0,mode:0},rate)).toThrow('Invalid aemphasis sample rate');
  const chain=compileAudioFilterChain('aemphasis');
  expect(chain.validateInputFormat({sampleRate:48000,channels:6,channelLayout:'5.1'})).toBeUndefined();
  expect(()=>chain.validateInputFormat({sampleRate:44000,channels:2,channelLayout:'stereo'})).toThrow('aemphasis requires libm sincos(');
});
it('negotiates dblp and matches the restatement on every channel for both biquad paths, independent of frame splits',async()=>{
  const chain=compileAudioFilterChain('aemphasis=type=riaa');
  for(const format of ['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp'] as AudioSampleFormat[])expect(chain.negotiatedSampleFormats(format),format).toEqual(['dblp']);
  expect(chain.capabilities[0]).toMatchObject({reframes:true,allocatesFrames:true,rateConversion:false,flacInput:false,stateless:false});
  expect([...chain.reservations({sampleRate:44100,channels:2,sampleFormat:'s16'})]).toEqual([{frames:1,buffers:[],stateBytes:64n}]);
  const total=2000,channels=[0,1,2].map(c=>Float64Array.from({length:total},(_,i)=>i===0&&c===1?-0:Math.sin(i*(0.21+c*0.5))*((i%19)/18)+(i%53===0?0.8:0)));
  const tokens=['aemphasis','aemphasis=type=col:mode=1','aemphasis=type=riaa','aemphasis=type=50fm:level_in=0.25:level_out=3','aemphasis=type=50kf','aemphasis=type=75kf:mode=production:level_in=2',...aemphasis.examples];
  let compared=0;
  for(const rate of [8000,44100,192000])for(const token of tokens){
    const expected=channels.map(data=>reference(step(token),rate,data)),chain=compileAudioFilterChain(token);
    for(const sizes of [[total],[1,2,997,1000],Array(20).fill(100)]){
      const output=await collect(chain.process(input(...frames(channels,sizes,rate)),{maxFrameBytes:1<<16}));
      for(let c=0;c<3;c++){const actual=Float64Array.from(output.flatMap(frame=>Array.from(new Float64Array(frame.planes[c]!.slice().buffer))));expect(actual.every((value,index)=>Object.is(value,expected[c]![index])),`${token} ${rate} ${c}`).toBe(true);}
      compared++;
    }
  }
  expect(compared).toBe(3*8*3);
  await expect(collect(()=>chain.process(input(...frames([channels[0]!],[10],8000),...frames([channels[0]!],[10],16000)),{maxFrameBytes:1<<16}))).rejects.toThrow('aemphasis input format changed between frames');
  const controller=new AbortController();controller.abort();
  await expect(collect(()=>chain.process(input(...frames([channels[0]!],[10],8000)),{maxFrameBytes:1<<16,signal:controller.signal}))).rejects.toThrow();
});
