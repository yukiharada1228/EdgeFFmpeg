import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {AudioFilterError,compileAudioFilterChain,Ebur128State,LoudnormProcessor,loudnormFrameSize,parseEbur128,parseLoudnorm} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {formatFixed} from '@edge-ffmpeg/avutil';
import {darwinExp,darwinExp10,darwinExp2,darwinLog10,darwinTan} from '../../packages/avfilter/src/audio/darwin-libm.js';
import {preFilter,rlbFilter} from '../../packages/avfilter/src/audio/libebur128.js';
const view=new DataView(new ArrayBuffer(8));
const fromHex=(hex:string)=>{view.setBigUint64(0,BigInt(`0x${hex}`));return view.getFloat64(0);};
const toHex=(value:number)=>{view.setFloat64(0,value);return view.getBigUint64(0).toString(16).padStart(16,'0');};
/** An exact fma independent of darwin-libm.ts's emulation (BigInt products in @edge-ffmpeg/swresample). */
const fma=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53);
const fixture=JSON.parse(readFileSync(new URL('../fixtures/darwin-libm/loudness.json',import.meta.url),'utf8')) as Record<'log10'|'exp10'|'exp2'|'tan',[string,string][]>;
describe('darwin-libm log10, __exp10, exp2 and tan',()=>{
  it('reproduces the recorded reference-host results bit for bit, where V8 Math differs',()=>{
    const ports={log10:darwinLog10,exp10:darwinExp10,exp2:darwinExp2,tan:darwinTan},v8={log10:Math.log10,exp10:(x:number)=>10**x,exp2:(x:number)=>2**x,tan:Math.tan};
    for(const name of ['log10','exp10','exp2','tan'] as const){
      expect(fixture[name].length,name).toBeGreaterThan(1500);
      let disagree=0;
      for(const [input,result]of fixture[name]){
        const x=fromHex(input),ours=ports[name](x),expected=fromHex(result);
        if(Number.isNaN(expected))expect(ours,`${name} ${input}`).toBeNaN();else expect(toHex(ours),`${name} ${input}`).toBe(result);
        if(toHex(v8[name](x))!==result&&!Number.isNaN(expected))disagree++;
      }
      // Selected for disagreements: V8's results are not a substitute for any of the four.
      expect(disagree,name).toBeGreaterThan(800);
    }
  });
  it('follows the special paths: zero, negatives, subnormals, infinities and the saturation bounds',()=>{
    expect(darwinLog10(0)).toBe(-Infinity);expect(darwinLog10(-0)).toBe(-Infinity);expect(darwinLog10(-2)).toBeNaN();expect(darwinLog10(Infinity)).toBe(Infinity);
    expect(darwinLog10(1)).toBe(0);expect(darwinLog10(10)).toBe(1);expect(darwinLog10(5e-324)).toBe(-323.3062153431158);
    expect(darwinExp10(0)).toBe(1);expect(darwinExp10(2)).toBe(100);expect(darwinExp10(-Infinity)).toBe(0);expect(darwinExp10(Infinity)).toBe(Infinity);expect(darwinExp10(400)).toBe(Infinity);expect(darwinExp10(-330)).toBe(0);
    expect(darwinExp2(10)).toBe(1024);expect(darwinExp2(-1074)).toBe(5e-324);expect(darwinExp2(1024)).toBe(Infinity);expect(darwinExp2(-1100)).toBe(0);expect(darwinExp2(Number.NaN)).toBeNaN();
    expect(darwinTan(0)).toBe(0);expect(Object.is(darwinTan(-0),-0)).toBe(true);expect(()=>darwinTan(1e6)).toThrow(RangeError);
  });
});
/** A straightforward restatement of BS.1770-4 as libavfilter/ebur128.c computes it: the cascaded biquad (direct form, fused as the
 * reference), every filtered sample kept, block energies recomputed from the whole history, the 1000-bin histograms, the gates. */
class NaiveBs1770 {
  readonly filtered:number[][];private readonly v:number[][];readonly peaks:number[];readonly blocks:number[]=[];readonly shortBlocks:number[]=[];
  private readonly b:number[];private readonly a:number[];private frames=0;private pending:number;private shortCounter=0;private readonly step:number;
  constructor(readonly channels:number,readonly rate:number,readonly weights:readonly number[]){
    const pre=preFilter(rate),rlb=rlbFilter(rate);
    this.b=[pre.b0,fma(pre.b0,-2,pre.b1),pre.b2+(pre.b0-2*pre.b1),pre.b1-2*pre.b2,pre.b2];
    this.a=[1,rlb.a1+pre.a1,pre.a2+(rlb.a2+pre.a1*rlb.a1),fma(pre.a1,rlb.a2,pre.a2*rlb.a1),pre.a2*rlb.a2];
    this.filtered=Array.from({length:channels},()=>[]);this.v=Array.from({length:channels},()=>[0,0,0,0,0]);this.peaks=Array<number>(channels).fill(0);
    this.step=Math.floor((rate+5)/10);this.pending=4*this.step;
  }
  /** ebur128_calc_gating_block over the ring of 3 s (rounded up to 100 ms) that the reference keeps: the slots before the write position
   * first, then the wrapped slots at the end of the ring (zero before the first pass), each channel summed with fused multiply-adds. */
  blockEnergy(frames:number):number {
    let ring=Math.floor(this.rate*3000/1000);if(ring%this.step)ring+=this.step-ring%this.step;
    const total=this.frames,index=total%ring;
    const slots=index<frames?[...Array.from({length:index},(_,k)=>k),...Array.from({length:frames-index},(_,k)=>ring-(frames-index)+k)]:Array.from({length:frames},(_,k)=>index-frames+k);
    let sum=0;
    for(let c=0;c<this.channels;c++){
      if(this.weights[c]===0)continue;
      let channelSum=0;const history=this.filtered[c]!;
      for(const k of slots){const position=k<index?total-index+k:total-index-ring+k,s=position>=0?history[position]!:0;channelSum=fma(s,s,channelSum);}
      sum+=this.weights[c]===1.41?channelSum*fromHex('3ff68f5c28f5c28f'):this.weights[c]===2?channelSum+channelSum:channelSum;
    }
    return sum/frames;
  }
  add(samples:Float64Array,count:number):void {
    for(let i=0;i<count;i++){
      for(let c=0;c<this.channels;c++){
        const x=samples[i*this.channels+c]!,magnitude=Math.abs(x);
        if(magnitude>this.peaks[c]!)this.peaks[c]=magnitude;
        if(this.weights[c]===0)continue;
        const v=this.v[c]!,a=this.a,b=this.b;
        const v0=fma(-a[4]!,v[4]!,fma(-a[3]!,v[3]!,fma(-a[2]!,v[2]!,fma(-a[1]!,v[1]!,x))));
        this.filtered[c]!.push(fma(b[4]!,v[4]!,fma(b[3]!,v[3]!,fma(b[2]!,v[2]!,fma(b[0]!,v0,v[1]!*b[1]!)))));
        v[4]=v[3]!;v[3]=v[2]!;v[2]=v[1]!;v[1]=v0;
      }
      this.frames++;this.shortCounter++;
      if(--this.pending===0){
        this.blocks.push(this.blockEnergy(4*this.step));
        if(this.shortCounter===30*this.step){this.shortBlocks.push(this.blockEnergy(30*this.step));this.shortCounter=20*this.step;}
        this.pending=this.step;
      }
    }
  }
}
const histogram=(()=>{const energies=Array.from({length:1000},(_,i)=>darwinExp10(((i/10-69.95)+0.691)/10)),boundaries=Array.from({length:1001},(_,i)=>i?darwinExp10(((i/10-70)+0.691)/10):fromHex('3e7f791ec6e1d5b7'));return {energies,boundaries};})();
const bin=(energy:number)=>{let i=999;while(energy<histogram.boundaries[i]!)i--;return i;};
const loudness=(energy:number)=>fma(darwinLog10(energy),10,-0.691);
/** ebur128_gated_loudness and ff_ebur128_relative_threshold over the naive block list. */
function naiveGlobal(blocks:readonly number[]):{global:number;threshold:number} {
  const counts=Array<number>(1000).fill(0);
  for(const energy of blocks)if(energy>=histogram.boundaries[0]!)counts[bin(energy)]!++;
  let relative=0,count=0;
  for(let j=0;j<1000;j++){relative+=counts[j]!*histogram.energies[j]!;count+=counts[j]!;}
  if(!count)return {global:-Infinity,threshold:-70};
  relative=relative/count*fromHex('3fb999999999999a');
  let start=relative<histogram.boundaries[0]!?0:bin(relative);
  if(relative>=histogram.boundaries[0]!&&relative>histogram.energies[start]!)start++;
  const blocked=start>992?0:(1000-start)&~7;
  let gated=0,above=0;
  for(let j=start;j<1000;j++){gated=j<start+blocked?gated+counts[j]!*histogram.energies[j]!:fma(counts[j]!,histogram.energies[j]!,gated);above+=counts[j]!;}
  return {global:above?loudness(gated/above):-Infinity,threshold:loudness(relative)};
}
/** ff_ebur128_loudness_range over the naive short-term blocks (EBU Tech 3342). */
function naiveRange(blocks:readonly number[]):number {
  const counts=Array<number>(1000).fill(0);
  for(const energy of blocks)if(energy>=histogram.boundaries[0]!)counts[bin(energy)]!++;
  let size=0,power=0;
  for(let j=0;j<1000;j++){size+=counts[j]!;power+=counts[j]!*histogram.energies[j]!;}
  if(!size)return 0;
  const integrated=fromHex('3f847ae147ae147b')*(power/size);
  let index=integrated<histogram.boundaries[0]!?0:bin(integrated);
  if(integrated>=histogram.boundaries[0]!&&integrated>histogram.energies[index]!)index++;
  const kept=counts.slice(index),total=kept.reduce((a,b)=>a+b,0);
  if(!total)return 0;
  const low=Math.trunc(fma(total-1,0.1,0.5)),high=Math.trunc(fma(total-1,0.95,0.5));
  // The first bins whose running count passes each percentile.
  let running=0,lowBin=-1,highBin=-1;
  for(let j=0;j<kept.length;j++){running+=kept[j]!;if(lowBin<0&&running>low)lowBin=j;if(highBin<0&&running>high)highBin=j;}
  return loudness(histogram.energies[index+highBin]!)-loudness(histogram.energies[index+lowBin]!);
}
/** A deterministic test signal: tone bursts over pink-ish noise with level changes. */
function signal(channels:number,rate:number,seconds:number,seed:number):Float64Array {
  const count=Math.round(rate*seconds),out=new Float64Array(count*channels);let state=seed,low=0;
  for(let i=0;i<count;i++){
    const t=i/rate,level=Math.floor(t/1.3)%3===1?0.02:0.6;
    state=(state*1103515245+12345)%2147483648;low=0.95*low+0.05*(state/1073741824-1);
    for(let c=0;c<channels;c++)out[i*channels+c]=level*(0.5*Math.sin(2*Math.PI*(300+150*c)*t)+2*low);
  }
  return out;
}
describe('libebur128 state (loudnorm\'s BS.1770 meter)',()=>{
  it('matches the naive restatement: integrated loudness, relative threshold, short-term loudness and sample peaks',()=>{
    let checked=0;
    for(const [channels,rate,dual]of [[1,8000,false],[2,24000,false],[5,11025,false],[6,8000,false],[1,16000,true],[3,12000,false]] as const){
      const state=new Ebur128State(channels,rate,31);
      if(dual)state.setChannel(0,6);
      // ebur128_init_channel_map: L R C unused Ls Rs (L R Ls Rs for four, L R C Ls Rs for five); Ls/Rs weigh 1.41.
      const maps=channels===5?[1,1,1,1.41,1.41]:Array.from({length:channels},(_,c)=>c===3?0:c>=4?1.41:1);
      const naive=new NaiveBs1770(channels,rate,dual?[2]:maps);
      const samples=signal(channels,rate,3.4,channels*7+rate);
      // Uneven chunks exercise the partial-block path of ebur128_add_frames.
      for(let at=0,size=777;at<samples.length/channels;at+=size,size=(size*5)%3001+1){const n=Math.min(size,samples.length/channels-at);state.addFrames(samples.subarray(at*channels),n);naive.add(samples.subarray(at*channels),n);}
      const expected=naiveGlobal(naive.blocks);
      expect(toHex(state.loudnessGlobal()),`${channels}/${rate}`).toBe(toHex(expected.global));
      expect(toHex(state.relativeThresholdLoudness()),`${channels}/${rate}`).toBe(toHex(expected.threshold));
      for(let c=0;c<channels;c++)expect(state.samplePeakOf(c)).toBe(naive.peaks[c]);
      const frames=naive.filtered.find((_,c)=>(dual?[2]:maps)[c]!==0)!.length,window=30*Math.floor((rate+5)/10);
      if(frames>=window)expect(toHex(state.loudnessShortTerm())).toBe(toHex(loudness(naive.blockEnergy(window))));
      expect(toHex(state.loudnessRange())).toBe(toHex(naiveRange(naive.shortBlocks)));
      checked++;
    }
    expect(checked).toBe(6);
  },120000);
  it('reads EBU Tech 3341 stimuli: a 1 kHz sine at -23 dBFS in both channels is -23.0 LUFS, silence is -inf and 0 LU', ()=>{
    const rate=48000,seconds=20,amplitude=10**(-23/20),samples=new Float64Array(rate*seconds*2);
    for(let i=0;i<rate*seconds;i++){const v=amplitude*Math.sin(2*Math.PI*1000*i/rate);samples[2*i]=v;samples[2*i+1]=v;}
    const state=new Ebur128State(2,rate,31);state.addFrames(samples,rate*seconds);
    expect(formatFixed(state.loudnessGlobal(),1)).toBe('-23.0');expect(state.loudnessRange()).toBeLessThan(0.2);
    const silent=new Ebur128State(1,rate,31);silent.addFrames(new Float64Array(rate*4),rate*4);
    expect(silent.loudnessGlobal()).toBe(-Infinity);expect(silent.loudnessRange()).toBe(0);expect(silent.relativeThresholdLoudness()).toBe(-70);
  },60000);
});
/** Collects a chain's frames and its log lines. */
async function run(chain:string,frames:readonly AudioFrameData[]):Promise<{frames:AudioFrameData[];lines:string[]}> {
  const compiled=compileAudioFilterChain(chain,{outputSampleFormat:'dbl'}),out:AudioFrameData[]=[],lines:string[]=[];
  async function* source(){yield* frames;}
  for await(const frame of compiled.process(source(),{maxFrameBytes:1<<26,maxStateBytes:1<<28,log:(instance,message)=>lines.push(`[${instance}] ${message}`)}))out.push(frame);
  return {frames:out,lines};
}
const frameOf=(samples:Float64Array,channels:number,rate:number,start:number,count:number):AudioFrameData=>({sampleRate:rate,channels,channelLayout:channels===1?'mono':channels===2?'stereo':'unspecified',sampleFormat:'dbl',samples:count,planes:[new Uint8Array(samples.slice(start*channels,(start+count)*channels).buffer)],pts:{value:BigInt(start),timeBase:{num:1n,den:BigInt(rate)}}});
const chunks=(samples:Float64Array,channels:number,rate:number,size:number)=>{const frames:AudioFrameData[]=[];for(let at=0;at<samples.length/channels;at+=size)frames.push(frameOf(samples,channels,rate,at,Math.min(size,samples.length/channels-at)));return frames;};
describe('ebur128',()=>{
  it('parses the options like ff_filter_opt_parse: positionals, flags arithmetic, constants, read-only exports and the framelog default',()=>{
    expect(parseEbur128('ebur128')).toEqual({name:'ebur128',meter:9,loglevel:32,metadata:false,peak:0,dualMono:false,panLaw:-3.01029995663978,target:-23,relative:false});
    expect(parseEbur128('ebur128=0:320x240:12').meter).toBe(12);
    expect(parseEbur128('ebur128=peak=sample+true').peak).toBe(6);expect(parseEbur128('ebur128=peak=true+sample-true').peak).toBe(2);
    expect(parseEbur128('ebur128=peak=-sample').peak).toBe(0);expect(parseEbur128('ebur128=peak=6').peak).toBe(6);expect(parseEbur128('ebur128=peak=sample++true').peak).toBe(6);
    expect(parseEbur128('ebur128=metadata=1').loglevel).toBe(40);expect(parseEbur128('ebur128=metadata=1:framelog=info').loglevel).toBe(32);
    expect(parseEbur128('ebur128=framelog=7').loglevel).toBe(32);expect(parseEbur128('ebur128=framelog=quiet').loglevel).toBe(-8);
    expect(parseEbur128('ebur128=scale=LU:target=-16').relative).toBe(true);expect(parseEbur128('ebur128=gauge=shortterm').meter).toBe(9);
    for(const [text,message]of [['ebur128=video=1','video output (video=1) is not implemented'],['ebur128=integrated=0','Invalid argument'],['ebur128=peak=loud','Unable to parse "peak" option value "loud"'],['ebur128=meter=8',"out of range [9 - 18]"],['ebur128=size=0x','as image size'],['ebur128=target=min(1\\,2)','function calls are not implemented']] as const)
      expect(()=>parseEbur128(text),text).toThrow(message);
  });
  it('restates the momentary and short-term loudness and the integrated gate of its metadata, frame by frame',async()=>{
    for(const [channels,rate]of [[1,8000],[2,22050],[6,16000]] as const){
      const samples=signal(channels,rate,3.6,rate+channels);
      const {frames,lines}=await run('ebur128=metadata=1',chunks(samples,channels,rate,1234));
      expect(lines).toHaveLength(1);expect(lines[0]).toMatch(/^\[Parsed_ebur128_0\] Summary:\n\n {2}Integrated loudness:\n/);
      // The naive scanner: both biquads per channel, the sums of the last 400 ms and 3 s as the reference accumulates them.
      const pre=preFilter(rate),rlb=rlbFilter(rate),weights=channels===6?[1,1,1,0,1.41,1.41]:Array<number>(channels).fill(1);
      const y=Array.from({length:channels},()=>[0,0,0]),z=Array.from({length:channels},()=>[0,0,0]),squares:number[][]=Array.from({length:channels},()=>[]);
      const sums=[Array<number>(channels).fill(0),Array<number>(channels).fill(0)],windows=[Math.trunc(rate*2/5),rate*3];
      const expected:string[]=[];let count=0;
      for(let i=0;i<samples.length/channels;i++){
        for(let c=0;c<channels;c++){
          const x=samples[i*channels+c]!,Y=y[c]!,Z=z[c]!;
          const y0=fma(pre.b0,x,Y[1]!);Y[1]=fma(-pre.a1,y0,fma(pre.b1,x,Y[2]!));Y[2]=fma(pre.b2,x,-(y0*pre.a2));
          const z0=y0+Z[1]!;Z[1]=fma(-rlb.a1,z0,fma(-2,y0,Z[2]!));Z[2]=y0-z0*rlb.a2;
          const square=z0*z0;squares[c]!.push(square);
          for(const k of [0,1]){const old=squares[c]!.length>windows[k]!?squares[c]![squares[c]!.length-1-windows[k]!]!:0;sums[k]![c]=sums[k]![c]!+(square-old);}
        }
        if(++count!==Math.trunc(rate/10))continue;
        count=0;
        const level=(k:number)=>{
          let power=fromHex('3d719799812dea11');
          if(i+1>=windows[k]!){for(let c=0;c<channels;c++)power=channels>=8?power+weights[c]!*sums[k]![c]!:fma(weights[c]!,sums[k]![c]!,power);power/=windows[k]!;}
          return loudness(power);
        };
        expected.push(`${formatFixed(level(0),3)} ${formatFixed(level(1),3)}`);
      }
      const actual=frames.filter(frame=>frame.metadata).map(frame=>`${frame.metadata!['lavfi.r128.M']} ${frame.metadata!['lavfi.r128.S']}`);
      expect(actual,`${channels}/${rate}`).toEqual(expected);
      // 100 ms framing: every frame but the last has rate/10 samples and the samples pass through unchanged.
      expect(frames.slice(0,-1).every(frame=>frame.samples===Math.trunc(rate/10))).toBe(true);
      const joined=new Float64Array(frames.reduce((n,frame)=>n+frame.samples*channels,0));let at=0;
      for(const frame of frames){joined.set(new Float64Array(frame.planes[0]!.slice().buffer),at);at+=frame.samples*channels;}
      expect(joined).toEqual(samples);
    }
  },120000);
  it('plans as a clocked, retiming, frame-logging stream step in dbl and refuses unknown channel orders',()=>{
    const chain=compileAudioFilterChain('ebur128=peak=true',{outputSampleFormat:'s16'});
    expect(chain.logging).toBe('ebur128');expect(chain.retimes).toBe(true);expect(chain.clocked).toBe(true);
    expect(chain.negotiatedSampleFormats('s16')).toEqual(['dbl']);expect(chain.outputSampleRate(44100)).toBe(44100);
    expect(chain.planSamples(44100n,44100,{configuredInput:true,channels:1}).samples).toBe(44100n);
    expect(()=>chain.validateInputFormat({sampleRate:44100,channels:3,channelLayout:'3 channels'})).toThrow('channel weighting of the 3 channels layout is not implemented');
    expect(()=>chain.validateInputFormat({sampleRate:2,channels:1,channelLayout:'mono'})).toThrow(AudioFilterError);
  });
});
describe('loudnorm',()=>{
  it('parses the options and chooses linear mode exactly when init() does',()=>{
    const base=parseLoudnorm('loudnorm');
    expect(base).toMatchObject({targetI:-24,targetLra:7,targetTp:-2,measuredI:0,measuredLra:0,measuredTp:99,measuredThresh:-70,offset:0,linear:false,printFormat:'none'});
    expect(parseLoudnorm('loudnorm=-16:11:-1.5').targetLra).toBe(11);expect(parseLoudnorm('loudnorm=i=-20:tp=-3:lra=4').targetTp).toBe(-3);
    let linear=0;
    for(const mi of [0,-30,-20])for(const ml of [0,3,9])for(const mt of [99,-10,-1])for(const th of [-70,-40])for(const lin of [0,1]){
      const text=`loudnorm=I=-24:LRA=7:TP=-2:measured_I=${mi}:measured_LRA=${ml}:measured_TP=${mt}:measured_thresh=${th}:linear=${lin}:offset=1.5`;
      const step=parseLoudnorm(text),gain=-24-mi,expected=lin===1&&mt!==99&&th!==-70&&ml!==0&&mi!==0&&mt+gain<=-2&&ml<=7;
      expect(step.linear,text).toBe(expected);expect(step.offset,text).toBe(expected?gain:1.5);if(expected)linear++;
    }
    expect(linear).toBe(3);
    for(const [text,message]of [['loudnorm=stats_file=x','stats_file requested but print_format not specified'],['loudnorm=print_format=json:stats_file=x','stats_file (writing the statistics to a host file or stdout) is not implemented'],['loudnorm=I=-71','out of range [-70 - -5]'],['loudnorm=print_format=yaml','Unable to parse "print_format" option value "yaml"']] as const)
      expect(()=>parseLoudnorm(text),text).toThrow(message);
  });
  it('folds the Gaussian weights as init_gaussian_filter computes them, and sizes frames like frame_size',()=>{
    const source=readFileSync(new URL('../../packages/avfilter/src/audio/loudnorm.ts',import.meta.url),'utf8');
    const stored=source.slice(source.indexOf('const WEIGHTS=[')).split('].map')[0]!.match(/[0-9a-f]{16}/g)!;
    const c1=1/(3.5*Math.sqrt(2*Math.PI)),c2=2*3.5**2,weights=Array.from({length:21},(_,i)=>c1*darwinExp(-(((i-10)**2)/c2)));
    const adjust=1/weights.reduce((sum,weight)=>sum+weight,0);
    expect(weights.map(weight=>toHex(weight*adjust))).toEqual(stored);
    for(const rate of [1,8000,11025,22050,44100,48000,96000,192000,7]){
      for(const [ms,scale]of [[3000,3],[210,0.21],[100,0.1],[10,0.01]] as const){const size=Math.round(rate*scale);expect(loudnormFrameSize(rate,ms),`${rate} ${ms}`).toBe(size+size%2);}
    }
    expect(loudnormFrameSize(22050,100)).toBe(2206);expect(loudnormFrameSize(192000,3000)).toBe(576000);
  });
  it('multiplies by the offset in linear mode and keeps every sample, timestamp and the true-peak ceiling in dynamic mode',()=>{
    const linear=new LoudnormProcessor(parseLoudnorm('loudnorm=I=-23:LRA=25:TP=-1:measured_I=-20:measured_LRA=10:measured_TP=-5:measured_thresh=-30'),2,44100);
    const input=signal(2,44100,0.5,3),data=input.slice(),offset=darwinExp10(-3/20);
    linear.stamp(0n);const result=linear.filterFrame(data,input.length/2);
    expect(result.samples).toBe(input.length/2);for(let i=0;i<input.length;i++)expect(data[i]).toBe(input[i]!*offset);
    const f100=19200,f3000=576000;
    for(const length of [0,1,f3000-1,f3000,f3000+1,f3000+3*f100+517]){
      const step=parseLoudnorm('loudnorm=TP=-6'),processor=new LoudnormProcessor(step,1,192000),samples=signal(1,192000,length/192000,length+1),ceiling=darwinExp10(-6/20);
      let at=0,produced=0,next=0n,outputs=0n;
      const take=(n:number)=>{processor.stamp(BigInt(at));const chunk=samples.slice(at,at+n);at+=n;const out=processor.filterFrame(chunk,n);if(out.samples){expect(out.pts).toBe(next);next+=BigInt(out.samples);outputs++;produced+=out.samples;for(let i=0;i<out.samples;i++)expect(Math.abs(chunk[i]!)).toBeLessThanOrEqual(ceiling);}};
      while(length-at>0){const wanted=processor.wanted()||length-at;take(Math.min(wanted,length-at));}
      const tail=processor.flush();
      // flush_frame takes the next of the 100 ms slots activate() stamped, even after a shorter last input frame.
      if(tail){expect(tail.pts).toBe(outputs*BigInt(f100));produced+=tail.samples;for(let i=0;i<tail.samples;i++)expect(Math.abs(tail.data[i]!)).toBeLessThanOrEqual(ceiling);}
      // Short inputs switch to linear mode; longer ones output exactly their input count, the last 2.9 s from flush_frame.
      expect(produced,String(length)).toBe(length);expect(processor.linear,String(length)).toBe(length>0&&length<f3000);
    }
  },120000);
  it('runs dynamic mode at 192 kHz behind its automatic aresample, prints its statistics at uninit, and refuses other positions',async()=>{
    const chain=compileAudioFilterChain('loudnorm=print_format=json',{outputSampleFormat:'dbl'});
    expect(chain.outputSampleRate(44100)).toBe(192000);expect(chain.automaticInputRate).toEqual({step:'loudnorm',rate:192000});
    expect(compileAudioFilterChain('loudnorm=I=-23:LRA=25:TP=-1:measured_I=-20:measured_LRA=10:measured_TP=-5:measured_thresh=-30').outputSampleRate(44100)).toBe(44100);
    expect(chain.planSamples(44100n,44100,{configuredInput:true,channels:1}).samples).toBe(192000n);
    const samples=signal(1,16000,3.4,5),{frames,lines}=await run('loudnorm=print_format=json',chunks(samples,1,16000,1024));
    expect(frames.every(frame=>frame.sampleRate===192000&&frame.sampleFormat==='dbl')).toBe(true);
    expect(frames.reduce((n,frame)=>n+frame.samples,0)).toBe(Number(chain.planSamples(BigInt(samples.length),16000,{configuredInput:true,channels:1}).samples));
    expect(lines).toHaveLength(1);expect(lines[0]).toMatch(/^\[Parsed_loudnorm_0\] \n\{\n\t"input_i" : "-?\d+\.\d\d",\n[\s\S]*\t"normalization_type" : "dynamic",\n\t"target_offset" : "-?\d+\.\d\d"\n\}$/);
    expect(()=>compileAudioFilterChain('volume=2,loudnorm')).toThrow("loudnorm after volume is not implemented: Native's automatic 192000 Hz conversion would sit earlier in the chain");
    expect(compileAudioFilterChain('aresample=192000,loudnorm').steps).toHaveLength(2);
  },120000);
});
