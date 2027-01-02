import {expect,it} from 'vitest';
import {AudioFilterError,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {stereotools,stereotoolsBalance,stereotoolsDelay,stereotoolsPhase} from '../../packages/avfilter/src/audio/stereotools.js';
import type {AudioStereotoolsStep} from '../../packages/avfilter/src/audio/stereotools.js';
async function* input(...frames:AudioFrameData[]){yield*frames;}
async function collect(frames:AsyncIterable<AudioFrameData>|(()=>AsyncIterable<AudioFrameData>)){if(typeof frames==='function')frames=frames();const result:AudioFrameData[]=[];for await(const value of frames)result.push(value);return result;}
const step=(text:string)=>stereotools.parse(text);
const FMA=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53);
const FFMAX=(a:number,b:number)=>a>b?a:b,FFMIN=(a:number,b:number)=>a>b?b:a;
/** Statement-by-statement restatement of af_stereotools.c config_input + filter_frame, with each `x*y + z` the reference object
 * fuses written as one exact multiply-add (BigInt) and everything else as plain double arithmetic. */
function reference(s:AudioStereotoolsStep,rate:number,src:Float64Array):Float64Array{
  const length=Math.floor((Math.floor((rate+9)/10)+1)/2)*2,buffer=new Float64Array(length),[sinC,cosC]=[stereotoolsPhase(s).sin,stereotoolsPhase(s).cos];
  const sb=s.base<0?s.base*0.5:s.base,sbal=1+s.sbal,mpan=1+s.mpan;
  let nbuf=Math.trunc(rate*(Math.abs(s.delay)/1000.));nbuf-=nbuf%2;
  const dst=new Float64Array(src.length);let pos=0;
  const gains=(balance:number,mode:number)=>{let gl=1.-FFMAX(0.,balance),gr=1.+FFMIN(0.,balance);
    if(mode===1){const gd=gl-gr;gl=1.+gd;gr=1.-gd;}else if(mode===2){if(balance<0.){gr=FFMAX(0.5,gr);gl=1./gr;}else if(balance>0.){gl=FFMAX(0.5,gl);gr=1./gl;}}return [gl,gr] as const;};
  // l = m*mlev*min(1,2-mpan) + S*slev*min(1,2-sbal): the first product is fused into the sum of the second.
  const mixL=(a:number,b:number)=>FMA(a*s.mlev,FFMIN(1.,2.-mpan),b*s.slev*FFMIN(1.,2.-sbal)),mixR=(a:number,b:number)=>FMA(a*s.mlev,FFMIN(1.,mpan),-(b*s.slev*FFMIN(1.,sbal)));
  for(let n=0;n<src.length;n+=2){
    let L=src[n]!,R=src[n+1]!,l:number,r:number,m:number,S:number;
    L*=s.levelIn;R*=s.levelIn;
    let [gl,gr]=gains(s.balanceIn,s.bmodeIn);L*=gl;R*=gr;
    switch(s.mode){
      case 0:m=(L+R)*0.5;S=(L-R)*0.5;l=mixL(m,S);r=mixR(m,S);L=l;R=r;break;
      case 1:l=L*FFMIN(1.,2.-sbal);r=R*FFMIN(1.,sbal);L=0.5*(l+r)*s.mlev;R=0.5*(l-r)*s.slev;break;
      case 2:l=mixL(L,R);r=mixR(L,R);L=l;R=r;break;
      case 3:R=L;break;
      case 4:L=R;break;
      case 5:L=(L+R)*0.5;R=L;break;
      case 6:l=L;L=R;R=l;m=(L+R)*0.5;S=(L-R)*0.5;l=mixL(m,S);r=mixR(m,S);L=l;R=r;break;
      case 7:l=mixL(L,R);L=l;R=l;break;
      case 8:r=mixR(L,R);L=r;R=r;break;
      case 9:l=mixL(L,R);r=mixR(L,R);L=r;R=l;break;
      case 10:L=(L-R)*0.5;R=L;break;
    }
    L*=1.-Number(s.muteL);R*=1.-Number(s.muteR);
    L*=(2.*(1.-Number(s.phaseL)))-1.;R*=(2.*(1.-Number(s.phaseR)))-1.;
    buffer[pos]=L;buffer[pos+1]=R;
    if(s.delay>0.)R=buffer[(pos-nbuf+1+length)%length]!;else if(s.delay<0.)L=buffer[(pos-nbuf+length)%length]!;
    l=FMA(-sb,R,FMA(sb,L,L));r=FMA(-sb,L,FMA(sb,R,R));L=l;R=r;
    l=FMA(L,cosC,-(R*sinC));r=FMA(L,sinC,R*cosC);L=l;R=r;
    pos=(pos+2)%length;
    [gl,gr]=gains(s.balanceOut,s.bmodeOut);L*=gl;R*=gr;L*=s.levelOut;R*=s.levelOut;
    dst[n]=L;dst[n+1]=R;
  }
  return dst;
}
const doubles=(frames:readonly AudioFrameData[])=>Float64Array.from(frames.flatMap(frame=>Array.from(new Float64Array(frame.planes[0]!.slice().buffer))));
function frames(samples:Float64Array,sizes:readonly number[],rate:number):AudioFrameData[]{
  const result:AudioFrameData[]=[];let offset=0;
  for(const size of sizes){result.push({sampleRate:rate,channels:2,channelLayout:'stereo',sampleFormat:'dbl',samples:size,planes:[new Uint8Array(samples.slice(offset*2,(offset+size)*2).buffer)],pts:{value:BigInt(offset),timeBase:{num:1n,den:BigInt(rate)}}});offset+=size;}
  return result;
}
it('parses named, positional and constant options with native defaults and ranges, and refuses softclip, untabulated phases and everything invalid',()=>{
  expect(step('stereotools')).toEqual({name:'stereotools',levelIn:1,levelOut:1,balanceIn:0,balanceOut:0,softclip:false,muteL:false,muteR:false,phaseL:false,phaseR:false,mode:0,slev:1,sbal:0,mlev:1,mpan:0,base:0,delay:0,scLevel:1,phase:0,bmodeIn:0,bmodeOut:0});
  expect(Object.isFrozen(step('stereotools=mode=1'))).toBe(true);
  for(const [name,value]of Object.entries({'lr>lr':0,'lr>ms':1,'ms>lr':2,'lr>ll':3,'lr>rr':4,'lr>l+r':5,'lr>rl':6,'ms>ll':7,'ms>rr':8,'ms>rl':9,'lr>l-r':10}))expect(step(`stereotools=mode=${name}`).mode).toBe(value);
  expect(step('stereotools=bmode_in=power:bmode_out=amplitude')).toMatchObject({bmodeIn:2,bmodeOut:1});
  // INT options evaluate expressions and round with llrint (half to even); doubles evaluate default/min/max constants.
  expect(step('stereotools=mode=2.5').mode).toBe(2);expect(step('stereotools=mode=3.5').mode).toBe(4);expect(step('stereotools=mode=1+2*3').mode).toBe(7);
  expect(step('stereotools=delay=max:base=min:sclevel=default*3').delay).toBe(20);expect(step('stereotools=base=min').base).toBe(-1);expect(step('stereotools=sclevel=default*3').scLevel).toBe(3);
  expect(step('stereotools=mutel=yes:muter=ON:phasel=1:phaser=true')).toMatchObject({muteL:true,muteR:true,phaseL:true,phaseR:true});
  expect(step('stereotools=0.5:2:0.1:-0.2:0:1:0:0:1:6:0.9:0.1:1.2:-0.3:0.4:-5:50:30:1:2')).toEqual({name:'stereotools',levelIn:0.5,levelOut:2,balanceIn:0.1,balanceOut:-0.2,softclip:false,muteL:true,muteR:false,phaseL:false,phaseR:true,mode:6,slev:0.9,sbal:0.1,mlev:1.2,mpan:-0.3,base:0.4,delay:-5,scLevel:50,phase:30,bmodeIn:1,bmodeOut:2});
  expect(step("stereotools=mode='lr>ms'").mode).toBe(1);expect(step('stereotools=level_in=2:level_in=3').levelIn).toBe(3);
  const refused:[string,string][]=[
    ['stereotools=softclip=1','stereotools softclip requires per-sample libm atan, which is not implemented'],
    ['stereotools=phase=0.5','stereotools requires libm sincos(3f81df46a2529d39), which is not tabulated from the reference platform'],
    ['stereotools=level_out=64.1','Value 64.1 for stereotools option level_out out of range [0.015625 - 64]'],['stereotools=mpan=-1.5','Value -1.5 for stereotools option mpan out of range [-1 - 1]'],
    ['stereotools=mode=-1','Value -1 for stereotools option mode out of range [0 - 10]'],['stereotools=bmode_out=9','Value 9 for stereotools option bmode_out out of range [0 - 2]'],
    ['stereotools=delay=nan','Unable to parse stereotools option delay value nan: not a number'],['stereotools=phaser=auto','Unable to parse stereotools option phaser value auto as boolean'],
    ['stereotools=mutel=0.5','Unable to parse stereotools option mutel value 0.5 as boolean'],['stereotools=baz=1','Unsupported stereotools option: baz'],
    ['stereotools=enable=between(t,0,1)','stereotools option enable is not implemented'],['stereotools=threads=2','stereotools option threads is not implemented'],
    ['stereotools=level_in=1:2','No stereotools option name near 2'],['stereotoolsx','Unsupported audio filter: stereotoolsx']];
  for(const [text,message]of refused){expect(()=>step(text),text).toThrow(AudioFilterError);expect(()=>step(text),text).toThrow(message);}
  expect(()=>compileAudioFilterChain('stereotools=softclip=1')).toThrow('softclip');
});
it('derives the delay line, even delays, balance gains and tabulated phase coefficients as config_input and filter_frame do',()=>{
  // FFALIGN((rate + 9) / 10, 2): 2 at 15 Hz, 102 at 1001 Hz, 4410 at 44100 Hz; nbuf = trunc(rate * |delay| / 1000) made even.
  expect(stereotoolsDelay({delay:0},15)).toEqual({length:2,nbuf:0});expect(stereotoolsDelay({delay:20},1001)).toEqual({length:102,nbuf:20});
  expect(stereotoolsDelay({delay:-7.3},44100)).toEqual({length:4410,nbuf:320});expect(stereotoolsDelay({delay:20},48000)).toEqual({length:4800,nbuf:960});
  expect(stereotoolsDelay({delay:0.05},44100)).toEqual({length:4410,nbuf:2});expect(stereotoolsDelay({delay:0.03},44100).nbuf).toBe(0);
  for(const rate of [0,-1,1.5,2147483648])expect(()=>stereotoolsDelay({delay:0},rate)).toThrow('Invalid stereotools sample rate');
  expect(stereotoolsBalance(0,0)).toEqual([1,1]);expect(stereotoolsBalance(0.4,0)).toEqual([0.6,1]);expect(stereotoolsBalance(-0.4,0)).toEqual([1,0.6]);
  expect(stereotoolsBalance(0.25,1)).toEqual([0.75,1.25]);expect(stereotoolsBalance(-0.25,1)).toEqual([1.25,0.75]);
  expect(stereotoolsBalance(0.75,2)).toEqual([0.5,2]);expect(stereotoolsBalance(-0.2,2)).toEqual([1/0.8,0.8]);expect(stereotoolsBalance(0,2)).toEqual([1,1]);
  expect(stereotoolsPhase({phase:0})).toEqual({sin:0,cos:1});
  for(let degree=0;degree<=360;degree++){const {sin,cos}=stereotoolsPhase({phase:degree});expect(Math.abs(sin-Math.sin(degree/180*Math.PI))).toBeLessThan(1e-15);expect(Math.abs(cos-Math.cos(degree/180*Math.PI))).toBeLessThan(1e-15);}
});
it('pins dbl for every input format, refuses non-stereo layouts and reserves the delay line',()=>{
  const chain=compileAudioFilterChain('stereotools=delay=5');
  for(const format of ['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp'] as AudioSampleFormat[])expect(chain.negotiatedSampleFormats(format),format).toEqual(['dbl']);
  expect(compileAudioFilterChain('stereotools,aformat=fltp').negotiatedSampleFormats('s16')).toEqual(['dbl','fltp']);
  expect(chain.validateInputFormat({sampleRate:44100,channels:2,channelLayout:'stereo'})).toBeUndefined();
  for(const format of [{sampleRate:44100,channels:1,channelLayout:'mono'},{sampleRate:44100,channels:3,channelLayout:'unspecified'},{sampleRate:44100,channels:2,channelLayout:'2 channels (FL+FC)'}])
    expect(()=>chain.validateInputFormat(format),format.channelLayout).toThrow('stereotools requires a stereo layout');
  expect(chain.capabilities[0]).toMatchObject({generatesOutput:false,reframes:true,allocatesFrames:true,rateConversion:false,timeSelection:false,flacInput:false,stateless:false,changesRate:false});
  expect(()=>chain.rateBoundary('s16',8000,16000)).toThrow('sample rate conversion');
  expect(chain.planSamples(1234n,8000,{channels:2}).samples).toBe(1234n);expect(chain.packetSections(5000n,1024n,8000,false,2)).toEqual([{samples:5000n,span:1024n}]);
  expect([...chain.reservations({sampleRate:44100,channels:2,sampleFormat:'flt'})]).toEqual([{frames:1,buffers:[],stateBytes:4410n*8n}]);
  expect(()=>chain.apply(frames(new Float64Array(2),[1],8000)[0]!,{maxFrameBytes:64})).toThrow('stereotools requires stream processing');
});
it('matches the restatement of the C loop for every mode and option family, independent of frame splits, without touching its input',async()=>{
  const total=2500,source=Float64Array.from({length:total*2},(_,i)=>i===0?-0:Math.sin(i*0.37)*((i%17)/16)*1.5+(i%41===0?0.9:0));
  const tokens=[...Array.from({length:11},(_,mode)=>`stereotools=mode=${mode}:slev=0.6:sbal=0.35:mlev=1.7:mpan=-0.45`),'stereotools=mode=9:sbal=-1:mpan=1','stereotools=bmode_in=1:balance_in=0.3:bmode_out=2:balance_out=-0.7','stereotools=bmode_in=2:balance_in=-0.9:bmode_out=1:balance_out=0.6',
    'stereotools=mutel=1:phaser=1','stereotools=phasel=1:muter=1','stereotools=base=0.7:delay=3.3','stereotools=base=-0.6:delay=-9','stereotools=delay=20:phase=77','stereotools=phase=300:level_in=2:level_out=0.3',...stereotools.examples];
  let compared=0;
  for(const rate of [15,1001,8000,44100])for(const token of tokens){
    const expected=reference(step(token),rate,source),chain=compileAudioFilterChain(token);
    for(const sizes of [[total],[1,1,7,991,1500],Array(25).fill(100)]){
      const inputs=frames(source,sizes,rate),copies=inputs.map(frame=>frame.planes[0]!.slice());
      const output=await collect(chain.process(input(...inputs),{maxFrameBytes:1<<16}));
      expect(output.map(frame=>frame.samples)).toEqual(sizes);expect(output.map(frame=>frame.pts)).toEqual(inputs.map(frame=>frame.pts));
      const actual=doubles(output);
      expect(actual.every((value,index)=>Object.is(value,expected[index])),`${token} ${rate} ${sizes.length}`).toBe(true);
      expect(inputs.map(frame=>frame.planes[0])).toEqual(copies);
      compared++;
    }
  }
  expect(compared).toBe(4*(20+stereotools.examples.length)*3);
  // Integer input converts to the negotiated dbl first.
  const s16=new Int16Array(400).map((_,i)=>(i*997)%65536-32768),frame:AudioFrameData={sampleRate:8000,channels:2,channelLayout:'stereo',sampleFormat:'s16',samples:200,planes:[new Uint8Array(s16.buffer)],pts:null};
  const [converted]=await collect(compileAudioFilterChain('stereotools=mode=lr>ms').process(input(frame),{maxFrameBytes:1<<16}));
  expect(converted!.sampleFormat).toBe('dbl');expect(doubles([converted!])).toEqual(reference(step('stereotools=mode=lr>ms'),8000,Float64Array.from(s16,value=>value/32768)));
});
it('refuses non-stereo frames, rate changes and oversized delay lines, and observes cancellation',async()=>{
  const chain=compileAudioFilterChain('stereotools'),one=(rate:number,extra:Partial<AudioFrameData>={}):AudioFrameData=>({...frames(new Float64Array(8),[4],rate)[0]!,...extra});
  await expect(collect(()=>chain.process(input(one(8000,{channels:1,channelLayout:'mono',planes:[new Uint8Array(32)]})),{maxFrameBytes:1<<16}))).rejects.toThrow('stereotools requires a stereo layout');
  await expect(collect(()=>chain.process(input(one(8000),one(16000)),{maxFrameBytes:1<<16}))).rejects.toThrow('stereotools sample rate changed between frames');
  // 48000 Hz holds a 4800-double line (38400 bytes).
  await expect(collect(()=>chain.process(input(one(48000)),{maxFrameBytes:38399}))).rejects.toThrow('stereotools delay buffer exceeds allocation limit');
  expect((await collect(chain.process(input(one(48000)),{maxFrameBytes:38400}))).length).toBe(1);
  const controller=new AbortController();controller.abort();
  await expect(collect(()=>chain.process(input(one(8000)),{maxFrameBytes:1<<16,signal:controller.signal}))).rejects.toThrow();
});
