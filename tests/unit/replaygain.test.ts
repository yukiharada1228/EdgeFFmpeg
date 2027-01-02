import {expect,it} from 'vitest';
import {AudioFilterError,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {ReplaygainScanner,formatFixed,replaygain,replaygainGain,replaygainLevel,replaygainSampleRates} from '../../packages/avfilter/src/audio/replaygain.js';
async function* input(...frames:AudioFrameData[]){yield*frames;}
async function collect(frames:AsyncIterable<AudioFrameData>|(()=>AsyncIterable<AudioFrameData>)){if(typeof frames==='function')frames=frames();const result:AudioFrameData[]=[];for await(const value of frames)result.push(value);return result;}
const f=Math.fround,FMA=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53);
/** Restatement of af_replaygain.c for 44100 Hz (freqinfos entry transcribed here): yule then butter with float histories, the
 * contracted terms as exact multiply-adds, calc_stereo_rms with float fmaf pairs, and the histogram slot. */
const B=[0.05418656406430,-0.02911007808948,-0.00848709379851,-0.00851165645469,-0.00834990904936,0.02245293253339,-0.02596338512915,0.01624864962975,-0.00240879051584,0.00674613682247,-0.00187763777362];
const A=[1.00000000000000,-3.47845948550071,6.36317777566148,-8.54751527471874,9.47693607801280,-8.81498681370155,6.85401540936998,-4.39470996079559,2.19611684890774,-0.75104302451432,0.13149317958808];
const BB=[0.98500175787242,-1.97000351574484,0.98500175787242],AB=[1.00000000000000,-1.96977855582618,0.97022847566350];
function referenceScan(windows:readonly Float32Array[]):{histogram:Uint32Array;peak:number}{
  const ya=new Float32Array(256),yb=new Float32Array(256),ba=new Float32Array(256),bb=new Float32Array(256),histogram=new Uint32Array(12000);let yi=20,bi=4,peak=0;
  for(const samples of windows){
    let p=0;for(let n=0;n<samples.length;n+=2){for(const s of [samples[n]!,samples[n+1]!]){if(s>p)p=s;else if(-s>p)p=-s;}}peak=Math.max(p,peak);
    const out=new Float32Array(samples.length);
    let j;for(j=-20;j<0;++j)if(Math.abs(ya[yi+j]!)>f(1e-10)||Math.abs(yb[yi+j]!)>f(1e-10))break;if(!j){ya.fill(0);yb.fill(0);}
    for(let n=0;n<samples.length;n+=2){
      yb[yi]=samples[n]!;yb[yi+1]=samples[n+1]!;let left=yb[yi]!*B[0]!,right=yb[yi+1]!*B[0]!;
      for(let k=1;k<=10;k++){left+=FMA(yb[yi-2*k]!,B[k]!,-(ya[yi-2*k]!*A[k]!));right+=FMA(yb[yi-2*k+1]!,B[k]!,-(ya[yi-2*k+1]!*A[k]!));}
      out[n]=ya[yi]=left;out[n+1]=ya[yi+1]=right;
      if((yi+=2)===256){ya.copyWithin(0,236);yb.copyWithin(0,236);yi=20;}
    }
    for(j=-4;j<0;++j)if(Math.abs(ba[bi+j]!)>f(1e-10)||Math.abs(bb[bi+j]!)>f(1e-10))break;if(!j){ba.fill(0);bb.fill(0);}
    for(let n=0;n<out.length;n+=2){
      bb[bi]=out[n]!;bb[bi+1]=out[n+1]!;let left=bb[bi]!*BB[0]!,right=bb[bi+1]!*BB[0]!;
      for(let k=1;k<=2;k++){left+=FMA(bb[bi-2*k]!,BB[k]!,-(ba[bi-2*k]!*AB[k]!));right+=FMA(bb[bi-2*k+1]!,BB[k]!,-(ba[bi-2*k+1]!*AB[k]!));}
      out[n]=ba[bi]=left;out[n+1]=ba[bi+1]=right;
      if((bi+=2)===256){ba.copyWithin(0,252);bb.copyWithin(0,252);bi=4;}
    }
    let sum=1e-16;for(let n=0;n<out.length;n+=2)sum+=fusedMultiplyAdd(out[n]!,out[n]!,f(out[n+1]!*out[n+1]!),24);
    const level=Math.floor((FMA(Math.log10(sum/(out.length/2)),10,90.0)-3.0)*100);histogram[Math.min(Math.max(level,0),11999)]!++;
  }
  return {histogram,peak};
}
function frames(samples:Float32Array,sizes:readonly number[],rate:number):AudioFrameData[]{
  const result:AudioFrameData[]=[];let offset=0;
  for(const size of sizes){result.push({sampleRate:rate,channels:2,channelLayout:'stereo',sampleFormat:'flt',samples:size,planes:[new Uint8Array(samples.slice(offset*2,(offset+size)*2).buffer)],pts:{value:BigInt(offset),timeBase:{num:1n,den:BigInt(rate)}}});offset+=size;}
  return result;
}
it('formats the summary like C printf, computes the 95th percentile gain and refuses slots on a log10 rounding boundary',()=>{
  expect(formatFixed(6.28,2,true)).toBe('+6.28');expect(formatFixed(-0.73,2,true)).toBe('-0.73');expect(formatFixed(0.125,2)).toBe('0.12');expect(formatFixed(0.375,2)).toBe('0.38');
  expect(formatFixed(f(0.088367),6)).toBe('0.088367');expect(formatFixed(0,6)).toBe('0.000000');expect(formatFixed(64,2,true)).toBe('+64.00');expect(formatFixed(-24,2,true)).toBe('-24.00');
  expect(formatFixed(1e-7,6)).toBe('0.000000');expect(formatFixed(2.5e-6,6)).toBe('0.000003');expect(formatFixed(Infinity,2,true)).toBe('+inf');expect(formatFixed(NaN,6)).toBe('nan');
  // An empty histogram stops at slot 11999 (0 * 20 >= 0): -55.45 dB clips to -24.
  const histogram=new Uint32Array(12000);expect(replaygainGain(histogram)).toBe(-24);
  histogram[0]=1;expect(replaygainGain(histogram)).toBe(64);
  histogram.fill(0);histogram[5000]=100;expect(replaygainGain(histogram)).toBe(f(64.54-50));
  histogram[5000]=96;histogram[6000]=4;expect(replaygainGain(histogram)).toBe(f(64.54-50));
  histogram[5000]=95;histogram[6000]=5;expect(replaygainGain(histogram)).toBe(f(64.54-60));
  histogram[6000]=0;histogram[9000]=5;expect(replaygainGain(histogram)).toBe(-24);
  expect(replaygainLevel(1e-16,2400)).toBe(0);expect(replaygainLevel(2400,2400)).toBe(8700);expect(replaygainLevel(1e30,1)).toBe(11999);
  // 10^(k/10 - 8.7) puts 100 * (10 * log10(x) + 87) on an integer: there the reference libm's last bit decides the slot.
  const boundaries=[-3.7,-2.3,-5.13,-1.5,-4.25,-6.01,-7.77].filter(e=>{try{replaygainLevel(10**e,1);return false;}catch(error){expect((error as Error).message).toBe('replaygain loudness window lies on a libm log10 rounding boundary, which is not reproducible');return true;}});
  expect(boundaries.length).toBeGreaterThan(0);
  expect(replaygainLevel(10**-3.7512,1)).toBe(4948);expect(replaygainLevel(100,1)).toBe(10700);
});
it('lists the freqinfos rates, pins packed flt, regroups into sample_rate / 20 windows and refuses other layouts, rates and options',()=>{
  expect(replaygainSampleRates).toEqual([192000,176400,144000,128000,112000,96000,88200,64000,56000,48000,44100,37800,32000,24000,22050,18900,16000,12000,11025,8000]);
  const chain=compileAudioFilterChain('replaygain');
  for(const format of ['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp'] as AudioSampleFormat[])expect(chain.negotiatedSampleFormats(format),format).toEqual(['flt']);
  expect(chain.validateInputFormat({sampleRate:44100,channels:2,channelLayout:'stereo'})).toBeUndefined();
  expect(()=>chain.validateInputFormat({sampleRate:44000,channels:2,channelLayout:'stereo'})).toThrow('replaygain does not support sample rate 44000');
  expect(()=>chain.validateInputFormat({sampleRate:44100,channels:1,channelLayout:'mono'})).toThrow('replaygain requires a stereo layout');
  expect(chain.packetSections(5000n,1024n,44100,true,2)).toEqual([{samples:5000n,span:2205n}]);expect(chain.outputPacketSamples(1024n,8000)).toBe(400n);
  expect(()=>chain.outputPacketSamples(1024n)).toThrow('replaygain packet span requires the sample rate');
  expect(compileAudioFilterChain('asetrate=8000,replaygain').outputPacketSamples(1024n,44100)).toBe(400n);
  expect(chain.requiredBufferSamples(5000n,48000,{channels:2})).toEqual([2400]);
  expect([...chain.reservations({sampleRate:192000,channels:2,sampleFormat:'s16'})]).toEqual([{frames:1,buffers:[{samples:9600,copies:2}],stateBytes:52096n}]);
  for(const [text,message]of [['replaygain=track_gain=1','replaygain options track_gain and track_peak are read-only'],['replaygainx','Unsupported audio filter: replaygainx']] as [string,string][]){expect(()=>replaygain.parse(text)).toThrow(AudioFilterError);expect(()=>replaygain.parse(text)).toThrow(message);}
  expect(()=>new ReplaygainScanner(44000)).toThrow('replaygain does not support sample rate 44000');
});
it('passes samples through in native windows, matches the restatement of the scanner and logs the summary before its last frame',async()=>{
  const total=11000,source=Float32Array.from({length:total*2},(_,i)=>f(Math.sin(i*0.05)*0.4*((i%7)/6)+(i%101===0?0.9:0)));
  const windows:Float32Array[]=[];for(let offset=0;offset<total;offset+=2205)windows.push(source.slice(offset*2,Math.min(total,offset+2205)*2));
  const expected=referenceScan(windows),scanner=new ReplaygainScanner(44100);for(const window of windows)scanner.analyse(window);
  expect(scanner.histogram).toEqual(expected.histogram);expect(scanner.peak).toBe(expected.peak);
  const summary=scanner.summary();expect(summary[0]).toBe(`track_gain = ${formatFixed(replaygainGain(expected.histogram),2,true)} dB`);expect(summary[1]).toBe(`track_peak = ${formatFixed(expected.peak,6)}`);
  for(const sizes of [[total],[1,2,3,4994,6000],Array(11).fill(1000)]){
    const log:string[]=[],events:string[]=[],chain=compileAudioFilterChain('replaygain');
    for await(const frame of chain.process(input(...frames(source,sizes,44100)),{maxFrameBytes:1<<17,log:(instance,message)=>{expect(instance).toBe('Parsed_replaygain_0');log.push(message);events.push('log');}})){events.push(`frame ${frame.samples}`);
      expect(frame.sampleFormat).toBe('flt');}
    expect(events).toEqual(['frame 2205','frame 2205','frame 2205','frame 2205','log','log','frame 2180']);
    expect(log).toEqual([...summary]);
  }
  const output=await collect(compileAudioFilterChain('replaygain').process(input(...frames(source,[total],44100)),{maxFrameBytes:1<<17}));
  expect(Float32Array.from(output.flatMap(frame=>Array.from(new Float32Array(frame.planes[0]!.slice().buffer))))).toEqual(source);
  expect(output.map(frame=>frame.pts?.value)).toEqual([0n,2205n,4410n,6615n,8820n]);
  // A configured empty input still runs calc_replaygain on the empty histogram at EOF, like native; an unconfigured one is refused before it logs.
  const log:string[]=[];expect(await collect(compileAudioFilterChain('replaygain').process(input(),{maxFrameBytes:1<<17,log:(_instance,message)=>log.push(message),inputFormat:{sampleRate:44100,channels:2,channelLayout:'stereo',sampleFormat:'flt',pts:null}}))).toEqual([]);expect(log).toEqual(['track_gain = -24.00 dB','track_peak = 0.000000']);
  const silent:string[]=[];await expect(collect(()=>compileAudioFilterChain('replaygain').process(input(),{maxFrameBytes:1<<17,log:(_instance,message)=>silent.push(message)}))).rejects.toThrow('replaygain constraints require a configured empty input format');expect(silent).toEqual([]);
  await expect(collect(()=>compileAudioFilterChain('replaygain').process(input(...frames(source.slice(0,8),[4],44100),...frames(source.slice(0,8),[4],48000)),{maxFrameBytes:1<<17}))).rejects.toThrow('replaygain sample rate changed between frames');
});
