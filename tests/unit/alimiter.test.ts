import {expect,it} from 'vitest';
import {AudioFilterError,audioFilterCapabilities,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {alimiter,audioLimiterGeometry,createAudioLimiter,parseAudioLimiter} from '../../packages/avfilter/src/audio/alimiter.js';
import type {AudioLimiterStep} from '../../packages/avfilter/src/audio/alimiter.js';
async function* input(...frames:AudioFrameData[]){yield*frames;}
async function collect(frames:AsyncIterable<AudioFrameData>){const result:AudioFrameData[]=[];for await(const value of frames)result.push(value);return result;}
const refuse=(text:string,message:RegExp)=>{expect(()=>compileAudioFilterChain(text),text).toThrow(AudioFilterError);expect(()=>compileAudioFilterChain(text),text).toThrow(message);};
const NOPTS=-(2n**63n);
/**
 * Naive restatement of af_alimiter.c, written from the C source independently of the port: the context struct as a plain object,
 * filter_frame on one interleaved frame (pts in 1/sample_rate ticks), the MetaItem FIFO, in_trim and request_frame's flush.
 */
function naiveLimiter(o:{level_in:number;level_out:number;limit:number;attack:number;release:number;asc:boolean;asc_level:number;level:boolean;latency:boolean},rate:number,channels:number){
  const s={attack:o.attack/1000.,release:o.release/1000.,att:1.,asc_pos:-1,asc_coeff:Math.pow(0.5,o.asc_level-0.5)*2*-1,asc:0.,asc_c:0,delta:0.,nextiter:0,nextlen:0,pos:0,buffer_size:0,in_trim:0,out_pad:0,next_in_pts:NOPTS,next_out_pts:NOPTS,fifo:[] as {pts:bigint;n:number}[]};
  const obuffer=Math.trunc(rate*channels*100/1000.+channels),buffer=new Array<number>(obuffer).fill(0),nextdelta=new Array<number>(obuffer).fill(0),nextpos=new Array<number>(obuffer).fill(-1);
  s.buffer_size=Math.trunc(rate*s.attack*channels);s.buffer_size-=s.buffer_size%channels;
  if(o.latency)s.in_trim=s.out_pad=Math.trunc(s.buffer_size/channels)-1;
  const get_rdelta=(peak:number,limit:number,patt:number,asc:boolean)=>{
    let rdelta=(1.0-patt)/(rate*s.release);
    if(asc&&o.asc&&s.asc_c>0){const a_att=limit/(s.asc_coeff*s.asc)*s.asc_c;if(a_att>patt){const delta=Math.max((a_att-patt)/(rate*s.release),rdelta/10);if(delta<rdelta)rdelta=delta;}}
    void peak;return rdelta;
  };
  const filter_frame=(src:number[],pts:bigint):{pts:bigint;samples:number[]}|null=>{
    const n_samples=src.length/channels,dst=new Array<number>(src.length),limit=o.limit,level=o.level?1/limit:1;
    for(let n=0;n<n_samples;n++){
      let peak=0;
      for(let c=0;c<channels;c++){const sample=src[n*channels+c]!*o.level_in;buffer[s.pos+c]=sample;peak=Math.max(peak,Math.abs(sample));}
      if(o.asc&&peak>limit){s.asc+=peak;s.asc_c++;}
      if(peak>limit){
        const patt=Math.min(limit/peak,1.),rdelta=get_rdelta(peak,limit,patt,false),delta=(limit/peak-s.att)/s.buffer_size*channels;let found=false,i=0;
        if(delta<s.delta){s.delta=delta;nextpos[0]=s.pos;nextpos[1]=-1;nextdelta[0]=rdelta;s.nextlen=1;s.nextiter=0;}
        else{
          for(i=s.nextiter;i<s.nextiter+s.nextlen;i++){
            const j=i%s.buffer_size;let ppeak=0;
            if(nextpos[j]!>=0)for(let c=0;c<channels;c++)ppeak=Math.max(ppeak,Math.abs(buffer[nextpos[j]!+c]!));
            const pdelta=(limit/peak-limit/ppeak)/Math.trunc(((s.buffer_size-nextpos[j]!+s.pos)%s.buffer_size)/channels);
            if(pdelta<nextdelta[j]!){nextdelta[j]=pdelta;found=true;break;}
          }
          if(found){s.nextlen=i-s.nextiter+1;nextpos[(s.nextiter+s.nextlen)%s.buffer_size]=s.pos;nextdelta[(s.nextiter+s.nextlen)%s.buffer_size]=rdelta;nextpos[(s.nextiter+s.nextlen+1)%s.buffer_size]=-1;s.nextlen++;}
        }
      }
      const b=(s.pos+channels)%s.buffer_size;peak=0;
      for(let c=0;c<channels;c++)peak=Math.max(peak,Math.abs(buffer[b+c]!));
      if(s.pos===s.asc_pos)s.asc_pos=-1;
      if(o.asc&&s.asc_pos===-1&&peak>limit){s.asc-=peak;s.asc_c--;}
      s.att+=s.delta;
      for(let c=0;c<channels;c++)dst[n*channels+c]=buffer[b+c]!*s.att;
      if(b===nextpos[s.nextiter]){
        if(o.asc){
          s.delta=get_rdelta(peak,limit,s.att,true);
          if(s.nextlen>1){const p=nextpos[(s.nextiter+1)%s.buffer_size]!;if(p<0)throw new Error('buffer[-1]');let ppeak=0;for(let c=0;c<channels;c++)ppeak=Math.max(ppeak,Math.abs(buffer[p+c]!));const pdelta=(limit/ppeak-s.att)/Math.trunc(((s.buffer_size+p-b)%s.buffer_size)/channels);if(pdelta<s.delta)s.delta=pdelta;}
        }else{s.delta=nextdelta[s.nextiter]!;s.att=limit/peak;}
        s.nextlen-=1;nextpos[s.nextiter]=-1;s.nextiter=(s.nextiter+1)%s.buffer_size;
      }
      if(s.att>1.){s.att=1.;s.delta=0.;s.nextiter=0;s.nextlen=0;nextpos[0]=-1;}
      if(s.att<=0.){s.att=0.0000000000001;s.delta=(1.0-s.att)/(rate*s.release);}
      if(s.att!==1.&&(1.-s.att)<0.0000000000001)s.att=1.;
      if(s.delta!==0.&&Math.abs(s.delta)<0.00000000000001)s.delta=0.;
      for(let c=0;c<channels;c++){const v=dst[n*channels+c]!;const lo=v>-limit?v:-limit;dst[n*channels+c]=(lo>limit?limit:lo)*level*o.level_out;}// av_clipd_c: FFMIN(FFMAX(a,amin),amax)
      s.pos=(s.pos+channels)%s.buffer_size;
    }
    s.fifo.push({pts,n:n_samples});
    let out=n_samples,offset=0;
    if(s.in_trim>0){const trim=Math.min(out,s.in_trim);out-=trim;s.in_trim-=trim;}
    if(out<=0)return null;
    if(out<n_samples){offset=n_samples-out;s.in_trim=0;}
    const meta=s.fifo.shift()!;let out_pts=pts;
    if(s.next_out_pts!==NOPTS&&out_pts!==s.next_out_pts&&s.next_in_pts!==NOPTS&&meta.pts===s.next_in_pts)out_pts=s.next_out_pts;else out_pts=meta.pts;
    s.next_in_pts=meta.pts+BigInt(meta.n);s.next_out_pts=out_pts+BigInt(out);
    return {pts:out_pts,samples:dst.slice(offset*channels)};
  };
  const flush=()=>{const out:{pts:bigint;samples:number[]}[]=[];while(s.out_pad>0){const n=Math.min(1024,s.out_pad);s.out_pad-=n;const r=filter_frame(new Array(n*channels).fill(0),s.next_in_pts);if(r)out.push(r);}return out;};
  return {filter_frame,flush,lagging:()=>s.fifo.length};
}
const options=(step:AudioLimiterStep)=>({level_in:step.levelIn,level_out:step.levelOut,limit:step.limit,attack:step.attack*1000,release:step.release*1000,asc:step.asc,asc_level:step.ascLevel,level:step.level,latency:step.latency});
/** Deterministic loud test signal: summed sines with bursts above every limit, per channel phase offsets. */
function signal(samples:number,channels:number,seed:number):number[] {
  const out:number[]=[];
  for(let n=0;n<samples;n++)for(let c=0;c<channels;c++){const burst=(Math.floor(n/97)+seed)%5===0?3.5:1;out.push(burst*(0.6*Math.sin(n*0.031*(c+1)+seed)+0.5*Math.sin(n*0.173+c)+0.2*Math.sin(n*1.7+seed*c)));}
  return out;
}
const frameOf=(values:readonly number[],channels:number,rate:number,pts:bigint):AudioFrameData=>({sampleRate:rate,channels,channelLayout:channels===1?'mono':channels===2?'stereo':'unspecified',sampleFormat:'dbl',samples:values.length/channels,planes:[new Uint8Array(Float64Array.from(values).buffer)],pts:{value:pts,timeBase:{num:1n,den:BigInt(rate)}}});
const valuesOf=(frame:AudioFrameData)=>{const plane=frame.planes[0]!;return [...new Float64Array(plane.buffer.slice(plane.byteOffset,plane.byteOffset+plane.byteLength))];};
it('parses defaults, positional and named options, booleans and init() conversions',()=>{
  expect(parseAudioLimiter('alimiter')).toEqual({name:'alimiter',levelIn:1,levelOut:1,limit:1,attack:0.005,release:0.05,asc:false,ascLevel:0.5,ascCoeff:-2,level:true,latency:false});
  const step=parseAudioLimiter('alimiter=2:0.5:0.25:7.5:30:1:0.7:0:1');
  expect(step).toMatchObject({levelIn:2,levelOut:0.5,limit:0.25,attack:7.5/1000,release:30/1000,asc:true,ascLevel:0.7,level:false,latency:true});
  // asc_coeff = pow(0.5, asc_level - 0.5) * 2 * -1, compiled as exp2(0.5 - asc_level) * -2 on the reference.
  expect(step.ascCoeff).toBeCloseTo(Math.pow(0.5,0.2)*-2,15);
  expect(parseAudioLimiter('alimiter=latency=yes:level=off:asc=TRUE:limit=.0625:attack=80:release=8000')).toMatchObject({latency:true,level:false,asc:true,limit:0.0625,attack:0.08,release:8});
  expect(parseAudioLimiter('alimiter=level_in=0.015625:level_out=64:asc_level=0')).toMatchObject({levelIn:0.015625,levelOut:64,ascLevel:0,ascCoeff:-2*Math.SQRT2});
  expect(Object.isFrozen(step)).toBe(true);
  expect(compileAudioFilterChain('alimiter=limit=0.5').steps[0]).toEqual(parseAudioLimiter('alimiter=limit=0.5'));
});
it('refuses native errors and unimplemented option forms',()=>{
  refuse('alimiter=limit=2',/^Value 2\.000000 for parameter 'limit' out of range \[0\.0625 - 1\]$/);
  refuse('alimiter=attack=0.09',/out of range \[0\.1 - 80\]/);refuse('alimiter=release=0.5',/out of range \[1 - 8000\]/);refuse('alimiter=level_out=65',/out of range/);refuse('alimiter=asc_level=-0.1',/out of range \[0 - 1\]/);
  refuse('alimiter=foo=1',/^Unsupported alimiter option: foo$/);refuse('alimiter=1:1:1:5:50:0:0.5:1:0:9',/No alimiter option name/);
  refuse('alimiter=asc=2',/^Invalid alimiter asc value: 2$/);refuse('alimiter=latency=maybe',/Invalid alimiter latency/);
  for(const value of ['1/2','5m','0x10','PI','1e400',' '])refuse(`alimiter=limit=${value}`,/not implemented \(plain decimal numbers only\)|out of range/);
  refuse('alimiter=enable=gt(t\\,1)',/^alimiter timeline enable is not implemented$/);refuse('alimiter=threads=1',/Unsupported alimiter option: threads/);
});
it('derives the lookahead geometry of config_input and refuses an attack below one frame',()=>{
  expect(audioLimiterGeometry(parseAudioLimiter('alimiter'),44100,1)).toEqual({bufferSize:220,allocated:4411,latency:0});
  expect(audioLimiterGeometry(parseAudioLimiter('alimiter=latency=1'),44100,2)).toEqual({bufferSize:440,allocated:8822,latency:219});
  expect(audioLimiterGeometry(parseAudioLimiter('alimiter=latency=1:attack=80'),48000,6)).toEqual({bufferSize:23040,allocated:28806,latency:3839});
  // 48000 * 0.0003 * 6 = 86.4 -> 86 -> 84 (whole frames).
  expect(audioLimiterGeometry(parseAudioLimiter('alimiter=attack=0.3:latency=1'),48000,6)).toEqual({bufferSize:84,allocated:28806,latency:13});
  expect(()=>audioLimiterGeometry(parseAudioLimiter('alimiter=attack=0.1'),8000,2)).toThrow(/^Attack is too small\.$/);
  expect(()=>audioLimiterGeometry(parseAudioLimiter('alimiter'),0,1)).toThrow(/valid sample rate/);
});
it('matches the naive restatement sample for sample across options, channel counts and frame splits',()=>{
  const chains=['alimiter','alimiter=limit=0.5','alimiter=level_in=2:level_out=0.5:limit=0.25:attack=0.3:release=1','alimiter=attack=80:release=8000:limit=0.0625','alimiter=level=0:limit=0.7','alimiter=asc=1:limit=0.3','alimiter=asc=1:asc_level=0:attack=2:release=10:limit=0.5','alimiter=asc=1:asc_level=1:limit=0.125'];
  let compared=0;
  for(const chain of chains)for(const [rate,channels]of [[8000,1],[22050,2],[48000,6]] as const){
    const step=parseAudioLimiter(chain),ours=createAudioLimiter(step,rate,channels),naive=naiveLimiter(options(step),rate,channels);
    const data=signal(3000,channels,channels);let at=0;
    for(const size of [1,7,300,1024,1668]){
      const part=data.slice(at*channels,(at+size)*channels);at+=size;
      const samples=Float64Array.from(part);ours.process(samples,size);
      const expected=naive.filter_frame(part,0n)!;
      expect([...samples],`${chain} ${rate} ${channels}`).toEqual(expected.samples);compared+=size*channels;
    }
  }
  expect(compared).toBe(8*3000*9);
});
it('clips NaN to -limit and infinities to the nearest bound like av_clipd_c, matching the naive restatement',()=>{
  for(const chain of ['alimiter','alimiter=limit=0.5:level=0','alimiter=level_in=2:limit=0.25:attack=0.3:release=1'])for(const channels of [1,2]){
    const rate=8000,step=parseAudioLimiter(chain),ours=createAudioLimiter(step,rate,channels),naive=naiveLimiter(options(step),rate,channels);
    const part=Array.from({length:2000*channels},(_,i)=>Math.sin(i*0.07)*0.9);
    part[100]=Number.NaN;part[101]=Number.NaN;part[900]=Number.POSITIVE_INFINITY;part[1501]=Number.NEGATIVE_INFINITY;
    const samples=Float64Array.from(part);ours.process(samples,2000);
    expect([...samples],`${chain} ${channels}`).toEqual(naive.filter_frame(part,0n)!.samples);
    expect(samples.some(Number.isNaN),`${chain} ${channels}`).toBe(false);
  }
  // A NaN lookahead sample leaves the gain finite; the clip turns it into exactly -limit * level * level_out.
  const ours=createAudioLimiter(parseAudioLimiter('alimiter=limit=0.5:level=0'),8000,1),samples=new Float64Array(400);samples[10]=Number.NaN;
  ours.process(samples,400);expect(samples[10+39]).toBe(-0.5);
});
it('streams latency=1 like filter_frame/request_frame: trimmed first frames, MetaItem timestamps and the 1024-sample flush',async()=>{
  for(const [rate,channels,sizes]of [[8000,1,[500,500,37]],[22050,2,[4096,4096,1000]],[44100,1,[4096,300]]] as const){
    const step=parseAudioLimiter('alimiter=latency=1:attack=20:limit=0.4'),naive=naiveLimiter(options(step),rate,channels),data=signal(sizes.reduce((a,b)=>a+b,0),channels,3);
    const frames:AudioFrameData[]=[];let at=0;const expected:{pts:bigint;samples:number[]}[]=[];
    for(const size of sizes){const part=data.slice(at*channels,(at+size)*channels);frames.push(frameOf(part,channels,rate,BigInt(at)));const r=naive.filter_frame(part,BigInt(at));if(r)expected.push(r);at+=size;}
    expected.push(...naive.flush());
    const chain=compileAudioFilterChain('alimiter=latency=1:attack=20:limit=0.4'),output=await collect(chain.process(input(...frames),{maxFrameBytes:1<<22}));
    expect(output.map(frame=>frame.pts!.value)).toEqual(expected.map(item=>item.pts));
    expect(output.map(valuesOf)).toEqual(expected.map(item=>item.samples));
    expect(output.every(frame=>frame.sampleFormat==='dbl')).toBe(true);
    // Same total sample count as the input: the trim equals the flush.
    expect(output.reduce((sum,frame)=>sum+frame.samples,0)).toBe(at);
  }
});
it('refuses a first input frame swallowed by the latency trim, at planning and in the stream, and emits nothing for an empty configured input',async()=>{
  const chain=compileAudioFilterChain('alimiter=latency=1:attack=20');
  // 20 ms at 8000 Hz mono: latency 159.
  // Without a packet span (planSamples) the short input is still counted: every sample comes from the flush frames.
  expect(chain.planSamples(100n,8000,{channels:1}).stages[0]!.packets).toEqual({selection:{start:100n,samples:0n},leading:{samples:100n,span:100n}});
  expect(chain.planSamples(160n,8000,{channels:1}).samples).toBe(160n);
  expect(()=>chain.packetSections(100n,4096n,8000,true,1)).toThrow(/first input frame no longer than its lookahead/);
  expect(()=>chain.packetSections(4000n,159n,8000,true,1)).toThrow(/first input frame no longer than its lookahead/);
  const sections=chain.packetSections(4000n,1024n,8000,true,1);
  expect(sections.reduce((sum,section)=>sum+section.samples,0n)).toBe(4000n);expect(sections.at(-1)).toEqual({samples:159n,span:1024n});
  const data=signal(300,1,1);
  await expect(collect(chain.process(input(frameOf(data.slice(0,100),1,8000,0n),frameOf(data.slice(100),1,8000,100n)),{maxFrameBytes:1<<20}))).rejects.toThrow(/first input frame no longer than its lookahead/);
  const empty=await collect(chain.process(input(),{maxFrameBytes:1<<20,inputFormat:{sampleRate:8000,channels:1,channelLayout:'mono',sampleFormat:'s16',pts:{value:0n,timeBase:{num:1n,den:8000n}}}}));
  expect(empty).toEqual([]);
});
it('plans latency packets as a clipped input plus trailing 1024-sample flush frames',()=>{
  const chain=compileAudioFilterChain('alimiter=latency=1');
  // 5 ms at 44100 Hz: latency 219, first 4096-sample frame keeps 3877 samples.
  const sections=chain.packetSections(10000n,4096n,44100,true,1);
  expect(sections.reduce((sum,section)=>sum+section.samples,0n)).toBe(10000n);
  expect(sections.at(-1)).toEqual({samples:219n,span:1024n});
  expect(chain.planSamples(10000n,44100,{channels:1}).stages[0]!.packets).toEqual({selection:{start:219n,samples:9781n},trailing:{samples:219n,span:1024n}});
  expect(compileAudioFilterChain('alimiter').planSamples(10000n,44100,{channels:1}).stages[0]!.packets).toBeUndefined();
});
it('declares capabilities, the pinned dbl format, a lookahead reservation and the registry examples',()=>{
  expect(audioFilterCapabilities(parseAudioLimiter('alimiter'))).toMatchObject({generatesOutput:false,reframes:true,stateless:false,rateConversion:false,flacInput:false});
  expect(audioFilterCapabilities(parseAudioLimiter('alimiter=latency=1'))).toMatchObject({generatesOutput:true,reframes:true});
  expect(alimiter.formats!(parseAudioLimiter('alimiter'))).toEqual(['dbl']);
  expect(compileAudioFilterChain('alimiter').negotiatedSampleFormats('s16')).toEqual(['dbl']);
  expect(compileAudioFilterChain('alimiter').negotiatedSampleFormats('fltp')).toEqual(['dbl']);
  expect(alimiter.reserve!(parseAudioLimiter('alimiter'),{sampleRate:44100,channels:2,sampleFormat:'dbl'})).toEqual({frames:1,buffers:[],stateBytes:8822n*20n});
  for(const example of alimiter.examples)expect(()=>compileAudioFilterChain(example)).not.toThrow();
});
it('rejects unstable formats, missing timestamps, tiny budgets and cancellation explicitly',async()=>{
  const chain=compileAudioFilterChain('alimiter'),data=signal(64,2,0);
  await expect(collect(chain.process(input(frameOf(data,2,8000,0n),frameOf(data.slice(0,64),1,8000,64n)),{maxFrameBytes:1<<20}))).rejects.toThrow(/stable input format/);
  await expect(collect(chain.process(input({...frameOf(data,2,8000,0n),pts:null}),{maxFrameBytes:1<<20}))).rejects.toThrow(/requires input timestamps/);
  await expect(collect(chain.process(input(frameOf(data,2,8000,0n)),{maxFrameBytes:1024}))).rejects.toThrow(/allocation limit/);
  const controller=new AbortController();controller.abort();
  await expect(collect(chain.process(input(frameOf(data,2,8000,0n)),{maxFrameBytes:1<<20,signal:controller.signal}))).rejects.toThrow();
});
