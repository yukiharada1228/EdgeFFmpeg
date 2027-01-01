import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {formatFixed} from '@edge-ffmpeg/avutil';
import {AudioFilterError,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import {AudioStatistics,astats,astatsFormats,astatsWindowSamples,bitDepth,parseAstats} from '../../packages/avfilter/src/audio/astats.js';
import type {AudioStatsStep} from '../../packages/avfilter/src/audio/astats.js';
import {darwinExp,darwinLog10,darwinLog2} from '../../packages/avfilter/src/audio/darwin-libm.js';
// astats (packages/avfilter/src/audio/astats.ts): print_stats against a whole-input restatement written from the definitions (no deque,
// no incremental run state, BigInt masks, an fma independent of darwin-libm.ts), reset and metadata, the upstream quirks the port keeps,
// option parsing, the chain contract, and the host log2() it relies on (tests/fixtures/darwin-libm/log2.json).
const view=new DataView(new ArrayBuffer(8));
const fromHex=(hex:string)=>{view.setBigUint64(0,BigInt(`0x${hex}`));return view.getFloat64(0);};
const toHex=(value:number)=>{view.setFloat64(0,value);return view.getBigUint64(0).toString(16).padStart(16,'0');};
/** An exact fma independent of darwin-libm.ts's emulation (BigInt products in @edge-ffmpeg/swresample). */
const fma=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53);
function lcg(seed:number){let s=seed>>>0;return ()=>{s=(s*1103515245+12345)>>>0;return s/4294967296;};}
type Format='s16'|'s32'|'flt'|'dbl';
const widths={s16:2,s32:4,flt:4,dbl:8} as const;
/** Frames of per-channel sample values in the given packed or planar format, split at the given sizes. */
function frames(values:readonly (readonly number[])[],format:Format,planar:boolean,sizes:readonly number[],rate=44100):AudioFrameData[]{
  const channels=values.length,total=values[0]!.length,width=widths[format],out:AudioFrameData[]=[];let at=0,k=0;
  const write=(dv:DataView,offset:number,x:number)=>{if(format==='s16')dv.setInt16(offset,x,true);else if(format==='s32')dv.setInt32(offset,x,true);else if(format==='flt')dv.setFloat32(offset,x,true);else dv.setFloat64(offset,x,true);};
  while(at<total){
    const n=Math.min(sizes[k++%sizes.length]!,total-at);
    const planes=planar?values.map(channel=>{const plane=new Uint8Array(n*width),dv=new DataView(plane.buffer);for(let i=0;i<n;i++)write(dv,i*width,channel[at+i]!);return plane;})
      :[(()=>{const plane=new Uint8Array(n*width*channels),dv=new DataView(plane.buffer);for(let i=0;i<n;i++)for(let c=0;c<channels;c++)write(dv,(i*channels+c)*width,values[c]![at+i]!);return plane;})()];
    out.push({sampleRate:rate,channels,channelLayout:channels===1?'mono':channels===2?'stereo':`${channels} channels`,sampleFormat:(planar?`${format}p`:format) as AudioSampleFormat,samples:n,planes,pts:{value:BigInt(at),timeBase:{num:1n,den:BigInt(rate)}}});
    at+=n;
  }
  return out;
}
async function* from(list:readonly AudioFrameData[]){for(const frame of list)yield frame;}
async function run(chain:string,list:readonly AudioFrameData[],format:AudioSampleFormat){
  const lines:string[]=[],out:AudioFrameData[]=[];
  for await(const frame of compileAudioFilterChain(chain,{outputSampleFormat:format}).process(from(list),{maxFrameBytes:1<<22,log:(_instance,message)=>lines.push(message)}))out.push(frame);
  return {lines,out};
}
const f6=(x:number)=>Number.isNaN(x)?'nan':formatFixed(x,6);
const db=(x:number)=>darwinLog10(x)*20;
const max=(a:number,b:number)=>a>b?a:b,min=(a:number,b:number)=>a>b?b:a;
/** The sample's int64 for the bit-depth masks: the integer itself, or llrint(x * 2^31) in float / llrint(x * 2^63) in double with
 * round-half-even and saturation (NaN 0), in BigInt. */
function sampleInteger(x:number,format:Format):bigint {
  if(format==='s16'||format==='s32')return BigInt(x);
  const scaled=format==='flt'?Math.fround(x*2**31):x*2**63;
  if(Number.isNaN(scaled))return 0n;
  if(scaled>=2**63)return (1n<<63n)-1n;
  if(scaled< -(2**63))return -(1n<<63n);
  const floor=Math.floor(scaled),rest=scaled-floor,rounded=rest>0.5||rest===0.5&&floor%2!==0?floor+1:floor;
  return BigInt(rounded);
}
const popcount=(mask:bigint,bits:number)=>{let n=0;for(let i=0;i<bits;i++)n+=Number((mask>>BigInt(i))&1n);return n;};
const trailing=(mask:bigint,bits:number)=>{let n=bits;for(let i=0;i<bits&&((mask>>BigInt(i))&1n)===0n;i++)n--;return n;};
interface Naive {n:number;sigmaX:number;sigmaX2:number;min:number;max:number;nmin:number;nmax:number;minDiff:number;maxDiff:number;diff1:number;diff2:number;
  minSigma:number;maxSigma:number;minRuns:number;maxRuns:number;minCount:number;maxCount:number;absPeakCount:number;noiseFloor:number;noiseFloorCount:number;
  entropy:number;masks:[bigint,bigint,bigint,bigint];minNonZero:number;zeroRuns:number;nans:number;infs:number;denormals:number}
/**
 * One channel's statistics from its whole sample list, written from the definitions: min/max and the peak counts from the final extremes,
 * the flat-factor runs as the squared lengths of the finished runs of the final extremes, the noise floor as the brute-force maximum of
 * |x| over each full window (valid when no two samples share a magnitude), the entropy histogram from scratch, and BigInt masks.
 * `lastNonZero` is the last nonzero sample before these (zero crossings carry it across a reset).
 */
function naiveChannel(xs:readonly number[],format:Format,tc:number,mult:number,lastNonZero:number):Naive {
  const scale=format==='s16'?32767:format==='s32'?2147483647:1,nd=xs.map(x=>scale===1?x:x/scale),n=xs.length;
  let lo=Number.MAX_VALUE,hi=-Number.MAX_VALUE;for(const x of xs){if(x<lo)lo=x;if(x>hi)hi=x;}
  let sigmaX=0,sigmaX2=0,minDiff=Number.MAX_VALUE,maxDiff=0,diff1=0,diff2=0,avg=0,minSigma=Number.MAX_VALUE,maxSigma=-Number.MAX_VALUE;
  for(let k=0;k<n;k++){
    sigmaX+=nd[k]!;sigmaX2=fma(nd[k]!,nd[k]!,sigmaX2);avg=fma(avg,mult,nd[k]!*((1-mult)*nd[k]!));
    if(k>0&&!Number.isNaN(xs[k-1]!)){const d=xs[k]!-xs[k-1]!;minDiff=min(minDiff,Math.abs(d));maxDiff=max(maxDiff,Math.abs(d));diff1+=Math.abs(d);diff2=fma(d,d,diff2);}
    if(k+1>tc){maxSigma=max(maxSigma,avg);minSigma=min(minSigma,avg);}
  }
  if(n<tc)minSigma=maxSigma=sigmaX2/n;
  const runs=(value:number)=>{let total=0,run=0;for(let k=0;k<n;k++){if(xs[k]===value)run++;else{if(run)total+=run*run;run=0;}}return total;};
  const count=(value:number)=>xs.filter(x=>x===value).length;
  let absPeak=0;for(const x of xs)if(Math.abs(x)>absPeak)absPeak=Math.abs(x);
  let noiseFloor=Number.NaN,noiseFloorCount=0;
  for(let k=tc-1;k<n;k++){
    let m=0;for(let j=Math.max(0,k-tc+1);j<=k;j++)m=Math.max(m,Math.abs(nd[j]!));
    if(Number.isNaN(noiseFloor)||m<noiseFloor){noiseFloor=m;noiseFloorCount=1;}else if(m===noiseFloor)noiseFloorCount++;
  }
  const histogram=new Array<number>(8192).fill(0);
  for(const v of nd){const a=Number.isNaN(v)?0:Math.min(Math.abs(v),1),t=a*8191,f=Math.floor(t),r=t-f;histogram[r>0.5||r===0.5&&f%2!==0?f+1:f]!++;}
  let entropy=0;for(const h of histogram){const e=h/n;if(e>1e-8)entropy=fma(e,darwinLog2(e),entropy);}
  const ints=xs.map(x=>sampleInteger(x,format)),u64=(v:bigint)=>BigInt.asUintN(64,v);
  let m0=0n,m1=0n,m2=u64(-1n),m3=0n;
  ints.forEach((v,k)=>{m0|=u64(v<0n?-v:v);m1|=u64(v);m2&=u64(v);if(k>0&&!Number.isNaN(xs[k-1]!))m3|=u64(v^ints[k-1]!);});
  let minNonZero=Number.MAX_VALUE;for(const x of xs)if(x!==0&&Math.abs(x)<minNonZero)minNonZero=Math.abs(x);
  let zeroRuns=0,previous=lastNonZero;for(const x of xs)if(x!==0){if((x>0)!==(previous>0))zeroRuns++;previous=x;}
  const smallest=format==='flt'?2**-126:2**-1022,floating=format==='flt'||format==='dbl';
  return {n,sigmaX,sigmaX2,min:lo,max:hi,nmin:scale===1?lo:lo/scale,nmax:scale===1?hi:hi/scale,minDiff,maxDiff,diff1,diff2,minSigma,maxSigma,minRuns:runs(lo),maxRuns:runs(hi),
    minCount:count(lo),maxCount:count(hi),absPeakCount:xs.filter(x=>Math.abs(x)===absPeak).length,noiseFloor,noiseFloorCount,entropy:entropy/-13,masks:[m0,m1,m2,m3],minNonZero,zeroRuns,
    nans:floating?xs.filter(Number.isNaN).length:0,infs:floating?xs.filter(x=>x===Infinity||x===-Infinity).length:0,denormals:floating?xs.filter(x=>x!==0&&Math.abs(x)<smallest).length:0};
}
/** print_stats from the naive channel statistics, every measurement on. */
function naiveLines(channels:readonly Naive[],format:Format):string[] {
  const bits=widths[format]*8,lines:string[]=[],floating=format==='flt'||format==='dbl',depth=(m:readonly bigint[])=>`${popcount(m[0]!,bits)}/${popcount(m[1]!,bits)}/${trailing(m[1]!&~m[2]!&((1n<<64n)-1n),bits)}/${popcount(m[3]!,bits)}`;
  channels.forEach((p,c)=>{
    lines.push(`Channel: ${c+1}`,`DC offset: ${f6(p.sigmaX/p.n)}`,`Min level: ${f6(p.min)}`,`Max level: ${f6(p.max)}`,`Min difference: ${f6(p.minDiff)}`,`Max difference: ${f6(p.maxDiff)}`,
      `Mean difference: ${f6(p.diff1/(p.n-1))}`,`RMS difference: ${f6(Math.sqrt(p.diff2/(p.n-1)))}`,`Peak level dB: ${f6(db(max(-p.nmin,p.nmax)))}`,`RMS level dB: ${f6(db(Math.sqrt(p.sigmaX2/p.n)))}`,
      `RMS peak dB: ${f6(db(Math.sqrt(p.maxSigma)))}`);
    if(p.minSigma!==1)lines.push(`RMS through dB: ${f6(db(Math.sqrt(p.minSigma)))}`);
    lines.push(`Crest factor: ${f6(p.sigmaX2!==0?max(-p.nmin,p.nmax)/Math.sqrt(p.sigmaX2/p.n):1)}`,`Flat factor: ${f6(db((p.minRuns+p.maxRuns)/(p.minCount+p.maxCount)))}`,
      `Peak count: ${p.minCount+p.maxCount}`,`Abs Peak count: ${p.absPeakCount}`,`Noise floor dB: ${f6(db(p.noiseFloor))}`,`Noise floor count: ${p.noiseFloorCount}`,`Entropy: ${f6(p.entropy)}`,
      `Bit depth: ${depth(p.masks)}`,`Dynamic range: ${f6(db(2*max(Math.abs(p.min),Math.abs(p.max))/p.minNonZero))}`,`Zero crossings: ${p.zeroRuns}`,`Zero crossings rate: ${f6(p.zeroRuns/p.n)}`);
    if(floating)lines.push(`Number of NaNs: ${p.nans}`,`Number of Infs: ${p.infs}`,`Number of denormals: ${p.denormals}`);
  });
  const sum=(key:keyof Naive)=>channels.reduce((total,p)=>total+(p[key] as number),0),fold=(key:keyof Naive,f:(a:number,b:number)=>number,start:number)=>channels.reduce((acc,p)=>f(acc,p[key] as number),start);
  const n=sum('n'),k=channels.length,per=Math.trunc(n/k);
  let maxSigmaX=0;for(const p of channels)if(Math.abs(p.sigmaX)>Math.abs(maxSigmaX))maxSigmaX=p.sigmaX;
  const masks=[channels.reduce((m,p)=>m|p.masks[0],0n),channels.reduce((m,p)=>m|p.masks[1],0n),channels.reduce((m,p)=>m&p.masks[2],(1n<<64n)-1n),channels.reduce((m,p)=>m|p.masks[3],0n)];
  const minSigma=fold('minSigma',min,Number.MAX_VALUE),counts=sum('minCount')+sum('maxCount');
  lines.push('Overall',`DC offset: ${f6(maxSigmaX/per)}`,`Min level: ${f6(fold('min',min,Number.MAX_VALUE))}`,`Max level: ${f6(fold('max',max,-Number.MAX_VALUE))}`,
    `Min difference: ${f6(fold('minDiff',min,Number.MAX_VALUE))}`,`Max difference: ${f6(fold('maxDiff',max,0))}`,`Mean difference: ${f6(sum('diff1')/(n-k))}`,
    `RMS difference: ${f6(Math.sqrt(sum('diff2')/(n-k)))}`,`Peak level dB: ${f6(db(max(-fold('nmin',min,Number.MAX_VALUE),fold('nmax',max,-Number.MAX_VALUE))))}`,
    `RMS level dB: ${f6(db(Math.sqrt(sum('sigmaX2')/n)))}`,`RMS peak dB: ${f6(db(Math.sqrt(fold('maxSigma',max,-Number.MAX_VALUE))))}`);
  if(minSigma!==1)lines.push(`RMS through dB: ${f6(db(Math.sqrt(minSigma)))}`);
  lines.push(`Flat factor: ${f6(db((sum('minRuns')+sum('maxRuns'))/counts))}`,`Peak count: ${f6(counts/k)}`,`Abs Peak count: ${f6(sum('absPeakCount')/k)}`,
    `Noise floor dB: ${f6(db(fold('noiseFloor',max,0)))}`,`Noise floor count: ${f6(sum('noiseFloorCount')/k)}`,`Entropy: ${f6(sum('entropy')/k)}`,`Bit depth: ${depth(masks)}`,`Number of samples: ${per}`);
  if(floating)lines.push(`Number of NaNs: ${f6(Math.fround(Math.fround(sum('nans'))/k))}`,`Number of Infs: ${f6(Math.fround(Math.fround(sum('infs'))/k))}`,`Number of denormals: ${f6(Math.fround(Math.fround(sum('denormals'))/k))}`);
  return lines;
}
const step=(text:string)=>parseAstats(text);
describe('astats statistics',()=>{
  it('prints print_stats like a whole-input restatement for s16/s32/flt/dbl, packed and planar, on any frame split',async()=>{
    const rnd=lcg(11);
    for(const [format,channels,length,rate]of [['dbl',2,6000,8000],['dbl',1,300,44100],['flt',3,5000,22050],['s16',2,7000,44100],['s32',1,4000,16000],['s16',6,900,8000]] as const){
      // Random magnitudes: integer inputs repeat magnitudes inside a window, where the upstream deque differs from a sliding maximum
      // (see the quirk test), so their noise floor is checked against the brute force only for float data.
      const values=Array.from({length:channels},(_,c)=>Array.from({length},(_,i)=>{const v=(rnd()*2-1)*(0.3+0.6*Math.abs(Math.sin(i/(150+c*40))));
        return format==='s16'?Math.round(v*32767):format==='s32'?Math.round(v*2147483647):format==='flt'?Math.fround(v):v;}));
      const tc=astatsWindowSamples(0.05,rate),mult=darwinExp(-1/0.05/rate);
      const expected=naiveLines(values.map(xs=>naiveChannel(xs,format,tc,mult,0)),format);
      for(const planar of [false,true])for(const sizes of [[1024],[1,333,2048]]){
        const list=frames(values,format,planar,sizes,rate),{lines,out}=await run('astats',list,(planar?`${format}p`:format) as AudioSampleFormat);
        const keep=(line:string)=>format==='s16'||format==='s32'?!line.startsWith('Noise floor'):true;
        expect(lines.filter(keep),`${format} ${channels} ${planar} ${sizes.join(',')}`).toEqual(expected.filter(keep));
        // AVFILTER_FLAG_METADATA_ONLY: the very frames pass through.
        expect(out).toEqual(list);
      }
    }
  });
  it('restarts after reset=N frames, keeping last_non_zero across the reset as upstream does',async()=>{
    const rnd=lcg(5),values=[Array.from({length:5000},()=>rnd()*1.6-0.8)],sizes=[700];
    const {lines}=await run('astats=reset=3',frames(values,'dbl',false,sizes,8000),'dbl');
    // 5000 samples in 700-sample frames: the last reset happens before frame 7, so the report covers samples 4200..4999.
    const tail=values[0]!.slice(4200),before=values[0]!.slice(0,4200).filter(x=>x!==0).at(-1)!;
    const tc=astatsWindowSamples(0.05,8000),expected=naiveLines([naiveChannel(tail,'dbl',tc,darwinExp(-1/0.05/8000),before)],'dbl');
    expect(lines).toEqual(expected);
  });
  it('measures only min, max and peak level in the update_minmax loop, and honours the flag lists',async()=>{
    const list=frames([[3,-7,12,0,-7],[1,1,-2,5,5]],'s16',false,[2]);
    expect((await run('astats=measure_perchannel=Min_level+Max_level+Peak_level:measure_overall=Peak_level',list,'s16')).lines).toEqual([
      'Channel: 1','Min level: -7.000000','Max level: 12.000000',`Peak level dB: ${f6(db(12/32767))}`,
      'Channel: 2','Min level: -2.000000','Max level: 5.000000',`Peak level dB: ${f6(db(5/32767))}`,
      'Overall',`Peak level dB: ${f6(db(12/32767))}`]);
    expect((await run('astats=measure_perchannel=none:measure_overall=none',list,'s16')).lines).toEqual([]);
    expect((await run('astats=measure_perchannel=none:measure_overall=all-DC_offset-Min_level-Max_level-Min_difference-Max_difference-Mean_difference-RMS_difference-RMS_level-RMS_peak-RMS_trough-Flat_factor-Peak_count-Abs_Peak_count-Noise_floor-Noise_floor_count-Entropy-Number_of_samples',list,'s16')).lines)
      .toEqual(['Overall',`Peak level dB: ${f6(db(12/32767))}`,'Bit depth: 4/16/16/16']);
  });
  it('keeps the upstream quirks: the deque drops an equal later magnitude, RMS trough of exactly 1 is skipped, Abs_Peak_count overwrites Peak_count metadata',async()=>{
    // Window of 3 samples (length = 3/8000 s): 0.5 then 0.5 again; when the first leaves, the deque removes its front although the second
    // is still in the window, so the floor reported for the window [0.5, 0.2, 0.1] is 0.1 instead of the sliding maximum 0.5.
    const length=3/8000,tc=astatsWindowSamples(length,8000);expect(tc).toBe(3);
    const stats=new AudioStatistics(step(`astats=length=${length}:measure_perchannel=Noise_floor+Noise_floor_count:measure_overall=none`),1,8000,'dbl');
    stats.process(frames([[0.4,0.5,0.5,0.2,0.1,0.3]],'dbl',false,[6],8000)[0]!,undefined);
    expect(stats.lines()).toEqual(['Channel: 1',`Noise floor dB: ${f6(db(0.1))}`,'Noise floor count: 1']);
    // Full-scale square wave with length=0 (mult 0, a one-sample window): min_sigma_x2 is exactly 1, and print_stats skips the RMS through line.
    const square=new AudioStatistics(step('astats=length=0:measure_perchannel=RMS_trough+RMS_peak:measure_overall=RMS_trough'),1,8000,'dbl');
    square.process(frames([Array.from({length:2000},(_,i)=>i%2?1:-1)],'dbl',false,[2000],8000)[0]!,undefined);
    expect(square.lines()).toEqual(['Channel: 1','RMS peak dB: 0.000000','Overall']);
    const meta=new AudioStatistics(step('astats=metadata=1:measure_perchannel=Peak_count+Abs_Peak_count:measure_overall=none'),1,8000,'s16');
    // min_count + max_count is 3, abs_peak_count (|-6| once) is 1 and replaces it.
    expect(meta.process(frames([[5,-6,5,1]],'s16',false,[4],8000)[0]!,{'lavfi.other':'x'})).toEqual([['lavfi.other','x'],['lavfi.astats.1.Peak_count','1.000000']]);
  });
  it('sets lavfi.astats.* per frame in set_metadata order, with set_meta\'s 127-character values',async()=>{
    const stats=new AudioStatistics(step('astats=metadata=1'),2,8000,'flt');
    const entries=new Map(stats.process(frames([[0.25],[-0.5]],'flt',false,[1],8000)[0]!,undefined));
    expect(entries.get('lavfi.astats.1.DC_offset')).toBe('0.250000');
    expect(entries.get('lavfi.astats.2.Min_level')).toBe('-0.500000');
    // One sample: no difference yet, so Min_difference is DBL_MAX, cut to 127 characters by snprintf.
    expect(entries.get('lavfi.astats.1.Min_difference')).toBe(formatFixed(Number.MAX_VALUE,6).slice(0,127));
    expect(entries.get('lavfi.astats.Overall.Number_of_samples')).toBe('1.000000');
    expect(entries.get('lavfi.astats.Number of NaNs')).toBe('0.000000');
    expect([...entries.keys()].slice(0,3)).toEqual(['lavfi.astats.1.DC_offset','lavfi.astats.1.Min_level','lavfi.astats.1.Max_level']);
    expect(entries.size).toBe(2*27+25);
  });
  it('counts bit depths from the masks with the saturating llrint of float and double samples',()=>{
    const mask=(values:readonly bigint[])=>{const m=new Uint32Array(8);values.forEach((v,i)=>{const u=BigInt.asUintN(64,v);m[2*i]=Number(u>>32n);m[2*i+1]=Number(u&0xffffffffn);});return m;};
    expect(bitDepth(mask([0x7fffn,0xffffn,0n,0x3n]),16)).toEqual([15,16,16,2]);
    expect(bitDepth(mask([0n,0n,BigInt.asUintN(64,-1n),0n]),32)).toEqual([0,0,0,0]);
    expect(bitDepth(mask([1n<<40n,1n<<40n,0n,0n]),64)).toEqual([1,1,24,0]);
    const stats=new AudioStatistics(step('astats=measure_perchannel=Bit_depth:measure_overall=none'),1,8000,'dbl');
    // 1.0 * 2^63 saturates to INT64_MAX, NaN converts to 0, -1.0 is INT64_MIN; mask[3] skips the sample after the NaN.
    stats.process(frames([[1,Number.NaN,-1]],'dbl',false,[3],8000)[0]!,undefined);
    expect(stats.lines()).toEqual(['Channel: 1','Bit depth: 64/64/64/63']);
  });
  it('prints nothing for an unconfigured or empty instance, and refuses formats outside its list',async()=>{
    expect((await run('astats',[],'s16')).lines).toEqual([]);
    const empty=new AudioStatistics(step('astats'),2,8000,'s16');
    empty.process({...frames([[1],[1]],'s16',false,[1])[0]!,samples:0,planes:[new Uint8Array(0)]},undefined);
    expect(empty.lines()).toEqual([]);
    expect(()=>new AudioStatistics(step('astats'),1,8000,'u8')).toThrow('astats cannot work in u8');
  });
});
describe('astats options and chain contract',()=>{
  it('parses length, metadata, reset and the measure flag lists like av_opt_set, positionally and by name',()=>{
    const all=-1;
    expect(step('astats')).toEqual<AudioStatsStep>({name:'astats',length:0.05,metadata:false,reset:0,perChannel:all,overall:all});
    expect(step('astats=0.2:1:4:DC_offset+Bit_depth:none')).toEqual({name:'astats',length:0.2,metadata:true,reset:4,perChannel:1|(1<<14),overall:0});
    expect(step('astats=measure_perchannel=all-Entropy').perChannel).toBe(all&~(1<<24));
    expect(step('astats=measure_overall=+Peak_level').overall).toBe(all);
    expect(step('astats=measure_overall=Peak_level-Peak_level+RMS_level').overall).toBe(1<<8);
    expect(step('astats=length=10').length).toBe(10);
    for(const [text,message]of [
      ['astats=length=11',"Value 11.000000 for parameter 'length' out of range [0 - 10]"],
      ['astats=reset=-1',"Value -1.000000 for parameter 'reset' out of range [0 - 2.14748e+09]"],
      ['astats=metadata=yes2','Unable to parse "metadata" option value "yes2" as boolean'],
      ['astats=measure_perchannel=nope','Unable to parse "measure_perchannel" option value "nope"'],
      ['astats=foo=1',"Error applying option 'foo' to filter 'astats': Option not found"],
      ['astats=enable=1',"Timeline ('enable' option) not supported with filter 'astats'"],
      ['astats=length=sqrt(2)','astats option expressions with function calls are not implemented'],
      ['astats=threads=2','astats option threads is not implemented']
    ] as const)expect(()=>step(text),text).toThrow(message);
    expect(()=>step('astatsx')).toThrow(AudioFilterError);
  });
  it('declares the native format list, clock/retime for Native frames, uninit logging and a window-sized reservation',()=>{
    expect(astats.formats!(step('astats'))).toEqual(['s16','s16p','s32','s32p','s64','s64p','flt','fltp','dbl','dblp']);
    expect(astatsFormats).toHaveLength(10);
    expect(astats.clock).toBe(true);expect(astats.retime).toBe(true);expect(astats.logs).toBe('uninit');expect(astats.parsedUninit).toBeUndefined();
    const chain=compileAudioFilterChain('astats',{outputSampleFormat:'s16'});
    expect(chain.logging).toBe('astats');expect(chain.retimes).toBe(true);expect(chain.parsedLog()).toEqual([]);
    // tc_samples = FFMAX(length * rate + 0.5, 1) truncated; 2 windows, the 8192-entry histogram and 512 bytes per channel.
    expect(astatsWindowSamples(0.05,44100)).toBe(2205);expect(astatsWindowSamples(0,44100)).toBe(1);expect(astatsWindowSamples(0.0000113,44100)).toBe(1);
    expect(astats.reserve!(step('astats'),{sampleRate:44100,channels:2,sampleFormat:'s16'})).toEqual({frames:1,buffers:[],stateBytes:2n*BigInt(2*2205*8+8192*8+512)});
    expect(()=>compileAudioFilterChain('highpass=f=200,astats',{outputSampleFormat:'s16'})).toThrow('astats with the highpass filter is not implemented');
  });
  it('stops on cancellation without printing',async()=>{
    const controller=new AbortController(),lines:string[]=[];controller.abort();
    const chain=compileAudioFilterChain('astats',{outputSampleFormat:'s16'});
    await expect((async()=>{for await(const frame of chain.process(from(frames([[1,2,3]],'s16',false,[3])),{maxFrameBytes:1<<20,signal:controller.signal,log:(_i,m)=>lines.push(m)}))void frame;})()).rejects.toThrow();
    expect(lines).toEqual([]);
  });
});
describe('darwin-libm log2',()=>{
  const fixture=JSON.parse(readFileSync(new URL('../fixtures/darwin-libm/log2.json',import.meta.url),'utf8')) as {log2:[string,string][];table:string[]};
  it('reproduces the recorded reference-host results bit for bit, where V8 Math.log2 differs',()=>{
    expect(fixture.log2.length).toBeGreaterThan(1500);
    let disagree=0;
    for(const [input,result]of fixture.log2){
      const x=fromHex(input),expected=fromHex(result),ours=darwinLog2(x);
      if(Number.isNaN(expected))expect(ours,input).toBeNaN();else expect(toHex(ours),input).toBe(result);
      if(toHex(Math.log2(x))!==result&&!Number.isNaN(expected))disagree++;
    }
    // Selected for disagreements: V8's log2 is not a substitute.
    expect(disagree).toBeGreaterThanOrEqual(1000);
  });
  it('follows the special paths and the recorded table',()=>{
    expect(darwinLog2(0)).toBe(-Infinity);expect(darwinLog2(-0)).toBe(-Infinity);expect(darwinLog2(-1)).toBeNaN();expect(darwinLog2(Infinity)).toBe(Infinity);expect(darwinLog2(Number.NaN)).toBeNaN();
    expect(darwinLog2(1)).toBe(0);expect(darwinLog2(8192)).toBe(13);expect(darwinLog2(5e-324)).toBe(-1074);expect(darwinLog2(0.5)).toBe(-1);
    expect(fixture.table).toHaveLength(129);
    // Each recorded inv[j] is within 2^16 ulp of 1/(1 + j/128), and L[j] is -log2(inv[j]) (less 1 from j = 64, where k counts one more) within 1e-15.
    fixture.table.forEach((pair,j)=>{
      const [inv,entry]=pair.split(' ').map(fromHex) as [number,number],target=1/(1+j/128);
      expect(Math.abs(inv-target)/target,`${j}`).toBeLessThan(2**-36);
      expect(Math.abs(entry-(-Math.log2(inv)-(j<64?0:1))),`${j}`).toBeLessThan(1e-15);
    });
  });
});
