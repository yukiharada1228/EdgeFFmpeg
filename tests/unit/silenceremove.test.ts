import {describe,expect,it} from 'vitest';
import {compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {parseSilenceRemove,silenceRemoveSizes,silenceremove,silenceremoveFormats} from '../../packages/avfilter/src/audio/silenceremove.js';
import type {AudioSilenceRemoveStep} from '../../packages/avfilter/src/audio/silenceremove.js';
// silenceremove (packages/avfilter/src/audio/silenceremove.ts) against an independent restatement of af_silenceremove.c and
// silenceremove_template.c over whole signals: plain arrays instead of typed rings, the exact BigInt multiply-add for the contracted
// rms/dev updates, and output samples that must not depend on how the input is split into frames.
function random(seed:number){let state=seed>>>0||1;return ()=>{state^=state<<13;state>>>=0;state^=state>>>17;state^=state<<5;state>>>=0;return state/4294967296;};}
/** av_rescale(value, rate, 1000000) with round-half-away-from-zero, for the non-negative option values. */
const rescale=(value:bigint,rate:number)=>Number((value*BigInt(rate)+500000n)/1000000n);
/** The naive restatement: returns every output sample (as [channel values]) for a signal given as [sample][channel]. */
function naive(step:AudioSilenceRemoveStep,signal:readonly (readonly number[])[],format:'flt'|'dbl',rate:number):number[][]{
  const R=format==='flt'?Math.fround:(x:number)=>x,fma=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,format==='flt'?24:53);
  const channels=signal[0]?.length??1,W=Math.max(1,rescale(step.window,rate)),startDuration=rescale(step.startDuration,rate),startSilence=rescale(step.startSilence,rate);
  const stopDuration=rescale(step.stopDuration,rate),stopSilence=rescale(step.stopSilence,rate),det=step.detection,full=det==='peak'||det==='median'||det==='ptp';
  const tmin=format==='flt'?-3.4028234663852886e38:-Number.MAX_VALUE,max0=(x:number)=>x>0?x:0;
  const makeSide=(silence:number)=>({queue:Array.from({length:silence+1},()=>Array<number>(channels).fill(0)),qpos:0,window:Array.from({length:W},()=>Array<number>(channels).fill(0)),wpos:0,wsize:0,
    cache:Array.from({length:channels},()=>Array<number>(full?W:2).fill(0)),front:Array<number>(channels).fill(0),back:Array<number>(channels).fill(0)});
  type Side=ReturnType<typeof makeSide>;
  /** The monotonic-queue update shared by peak, median and ptp (PEAKS), with Native's value-equality eviction. */
  const deque=(side:Side,ch:number,x:number,px:number,empty0:number,strict:boolean):number[]=>{
    const ss=side.cache[ch]!,beats=(a:number,b:number)=>strict?a>b:a>=b;let front=side.front[ch]!,back=side.back[ch]!;
    let empty=front===back&&ss[front]===empty0;
    if(!empty&&px===ss[front]){ss[front]=empty0;if(back!==front)front=(front+W-1)%W;empty=front===back;}
    if(!empty&&beats(x,ss[front]!))for(;;){ss[front]=empty0;if(back===front){empty=true;break;}front=(front+W-1)%W;}
    while(!empty&&beats(x,ss[back]!)){ss[back]=empty0;if(back===front){empty=true;break;}back=(back+1)%W;}
    if(!empty)back=(back+W-1)%W;
    ss[back]=x;side.front[ch]=front;side.back[ch]=back;return [front,back];
  };
  const detect=(side:Side,ch:number,x:number,px:number):number=>{
    const c=side.cache[ch]!,n=full?W:side.wsize;
    if(det==='avg'){c[0]=max0(R(R(Math.abs(x)+c[0]!)-Math.abs(px)));return R(c[0]/R(n));}
    if(det==='rms'){c[0]=max0(fma(-px,px,fma(x,x,c[0]!)));return R(Math.sqrt(R(c[0]/R(n))));}
    if(det==='dev'){c[0]=R(R(x+c[0]!)-px);c[1]=max0(fma(-px,px,fma(x,x,c[1]!)));return R(Math.sqrt(R(max0(R(c[1]-R(R(c[0]*c[0])/R(n))))/R(n))));}
    if(det==='peak'){const [front]=deque(side,ch,Math.abs(x),Math.abs(px),0,false);return c[front!]!;}
    if(det==='median'){const [front,back]=deque(side,ch,Math.abs(x),Math.abs(px),-1,true) as [number,number];let idx=back<=front?back+Math.trunc((front-back+1)/2):back+Math.trunc((W+front-back+1)/2);if(idx>=W)idx-=W;return c[idx]!;}
    const [front]=deque(side,ch,x,px,tmin,false),top=c[front!]!;return R(Math.abs(x)+Math.abs(R(top-x)));
  };
  /** queue_sample plus the detector pass over one side; returns the per-channel values and the queued sample. */
  const push=(side:Side,sample:readonly number[],active:boolean)=>{
    const here=side.qpos,wpos=side.wpos;side.queue[here]=[...sample];side.qpos=(side.qpos+1)%side.queue.length;side.wsize=Math.min(W,side.wsize+1);side.wpos=(side.wpos+1)%W;
    if(!active)return null;
    const values=sample.map((x,ch)=>{const old=side.window[wpos]![ch]!,value=detect(side,ch,x,old);side.window[wpos]![ch]=x;return value;});
    return values;
  };
  const start=makeSide(startSilence),stop=makeSide(stopSilence),out:number[][]=[];
  let startFound=0,startCount=0,startSilenceCount=0,stopFound=0,stopCount=0,stopSilenceCount=0,nonsilence=false;
  const startStage=(sample:readonly number[],emit:(s:readonly number[])=>void)=>{
    const values=push(start,sample,startFound>=0);
    if(values){
      const above=values.map(v=>v>R(step.startThreshold)),thres=step.startMode==='any'?above.some(Boolean):above.every(Boolean);
      if(startSilence>0)startSilenceCount=Math.min(startSilence,startSilenceCount+1);
      startCount+=thres?1:0;
      if(startCount>startDuration){
        startFound++;
        if(startFound>=step.startPeriods){
          // flush: the silence_count samples from the queue position backwards, written in reverse.
          const flushed:number[][]=[];let index=start.qpos;
          for(let k=0;k<startSilenceCount;k++){flushed.unshift(start.queue[index]!);index=(index+start.queue.length-1)%start.queue.length;}
          for(const s of flushed)emit(s);
          startSilenceCount=0;startFound=-1;
        }
        startCount=0;
      }
    }
    if(startFound<0)emit(sample);
  };
  const stopStage=(sample:readonly number[],emit:(s:readonly number[])=>void)=>{
    const values=push(stop,sample,true)!,below=values.map(v=>v<=R(step.stopThreshold)),thres=step.stopMode==='any'?below.some(Boolean):below.every(Boolean);
    if(!thres)nonsilence=true;
    if(step.restart&&!thres)stopFound=0;
    if(stopFound>=0){if(nonsilence)stopCount=thres?stopCount+1:0;}
    else if(stopSilenceCount>0){emit(sample);stopSilenceCount--;}
    if(stopCount>stopDuration){stopFound++;if(stopFound>=step.stopPeriods){stopFound=-1;stopSilenceCount=stopSilence;}stopCount=0;}
    if(stopFound>=0)emit(sample);
  };
  const emitOut=(s:readonly number[])=>{out.push([...s]);};
  for(const sample of signal){
    if(step.startPeriods>0&&step.stopPeriods>0)startStage(sample,s=>stopStage(s,emitOut));
    else if(step.startPeriods>0)startStage(sample,emitOut);
    else if(step.stopPeriods>0)stopStage(sample,emitOut);
    else emitOut(sample);
  }
  return out;
}
/** Speech-like bursts: tones separated by digital silence or a low noise floor, per channel offset in time. */
function bursts(rnd:()=>number,length:number,channels:number,format:'flt'|'dbl',floor:number):number[][]{
  const signal:number[][]=[];let on=false,left=0,frequency=0.05;
  for(let i=0;i<length;i++){
    if(left--<=0){on=!on;left=20+Math.floor(rnd()*200);frequency=0.02+rnd()*0.2;}
    signal.push(Array.from({length:channels},(_,ch)=>{const value=(on||ch===1&&i%97<30?0.4*Math.sin(i*frequency+ch):0)+(rnd()*2-1)*floor;return format==='flt'?Math.fround(value):value;}));
  }
  return signal;
}
/** Runs the chain over the signal split into frames of the given spans and returns its output samples. */
async function chain(text:string,signal:readonly (readonly number[])[],format:'flt'|'dbl',rate:number,spans:readonly number[]){
  const compiled=compileAudioFilterChain(text,{outputSampleFormat:format}),channels=signal[0]!.length,width=format==='flt'?4:8;
  async function* frames():AsyncIterable<AudioFrameData>{
    for(let at=0,index=0;at<signal.length;index++){
      const n=Math.min(spans[index%spans.length]!,signal.length-at),bytes=new Uint8Array(n*channels*width),view=new DataView(bytes.buffer);
      for(let i=0;i<n;i++)for(let ch=0;ch<channels;ch++){if(format==='flt')view.setFloat32((i*channels+ch)*4,signal[at+i]![ch]!,true);else view.setFloat64((i*channels+ch)*8,signal[at+i]![ch]!,true);}
      yield {sampleRate:rate,channels,channelLayout:channels===1?'mono':'stereo',sampleFormat:format,samples:n,planes:[bytes],pts:{value:BigInt(at),timeBase:{num:1n,den:BigInt(rate)}}};at+=n;
    }
  }
  const out:number[][]=[];
  for await(const frame of compiled.process(frames(),{maxFrameBytes:1<<24})){
    expect(frame.sampleFormat).toBe(format);
    const view=new DataView(frame.planes[0]!.buffer,frame.planes[0]!.byteOffset,frame.planes[0]!.byteLength);
    for(let i=0;i<frame.samples;i++)out.push(Array.from({length:channels},(_,ch)=>format==='flt'?view.getFloat32((i*channels+ch)*4,true):view.getFloat64((i*channels+ch)*8,true)));
  }
  return out;
}
describe('option parsing',()=>{
  it('parses defaults, positional values, unit constants, dB thresholds and a negative stop_periods like init',()=>{
    expect(parseSilenceRemove('silenceremove')).toEqual({name:'silenceremove',startPeriods:0,startDuration:0n,startSilence:0n,startThreshold:0,startCandidates:null,startMode:'any',
      stopPeriods:0,restart:false,stopDuration:0n,stopSilence:0n,stopThreshold:0,stopCandidates:null,stopMode:'all',detection:'rms',window:20000n,timestamp:'write'});
    const podcast=parseSilenceRemove('silenceremove=start_periods=1:start_threshold=-50dB:stop_periods=-1:stop_threshold=-50dB');
    expect(podcast).toMatchObject({startPeriods:1,stopPeriods:1,restart:true,startThreshold:Math.pow(2,3.32192809488736234787*(-50/20)),stopThreshold:podcast.startThreshold});
    expect(podcast.startCandidates).toHaveLength(3);expect(podcast.startCandidates![1]).toBe(podcast.startThreshold);
    expect(parseSilenceRemove('silenceremove=1:0.5:0.01:20ms:all:-3:1.5:0.02:0:any:peak:0.1:copy')).toMatchObject({startPeriods:1,startDuration:500000n,startThreshold:0.01,startCandidates:null,startSilence:20000n,startMode:'all',
      stopPeriods:3,restart:true,stopDuration:1500000n,stopThreshold:0.02,stopMode:'any',detection:'peak',window:100000n,timestamp:'copy'});
    for(const [name,index]of [['avg',0],['rms',1],['peak',2],['median',3],['ptp',4],['dev',5]] as const){expect(parseSilenceRemove(`silenceremove=detection=${name}`).detection).toBe(name);expect(parseSilenceRemove(`silenceremove=detection=${index}`).detection).toBe(name);}
    // The unit's constants win over the generic ones, in expressions too (av_expr takes the first matching name).
    expect(parseSilenceRemove('silenceremove=start_mode=all+0:stop_mode=any').startMode).toBe('all');
    expect(parseSilenceRemove('silenceremove=stop_mode=any').stopMode).toBe('any');
    expect(parseSilenceRemove('silenceremove=start_periods=1.5').startPeriods).toBe(2);
    for(const [text,message]of [['silenceremove=start_periods=9001',"Value 9001.000000 for parameter 'start_periods' out of range [0 - 9000]"],['silenceremove=detection=all',"Value -1.000000 for parameter 'detection' out of range [0 - 5]"],
      ['silenceremove=detection=foo',"Error applying option 'detection' to filter 'silenceremove': Invalid argument"],['silenceremove=foo=1',"Error applying option 'foo' to filter 'silenceremove': Option not found"],
      ['silenceremove=1:2:3:4:5:6:7:8:9:10:11:12:13:14',"No option name near '14'"],['silenceremove=window=101',"Value 101.000000 for parameter 'window' out of range [0 - 100]"],
      ['silenceremove=enable=1',"silenceremove timeline enable is not implemented"],['silenceremove=threads=2','silenceremove generic option threads is not implemented'],
      ['silenceremove=start_threshold=exp(1)','with function calls are not implemented'],["silenceremove='1'",'Quoted or escaped silenceremove options are not implemented'],['silenceremovex','Unsupported audio filter: silenceremovex']] as const)
      expect(()=>parseSilenceRemove(text),text).toThrow(message);
  });
  it('sizes windows, durations and caches like config_input and config_output',()=>{
    expect(silenceRemoveSizes(parseSilenceRemove('silenceremove'),44100)).toEqual({window:882,startDuration:0,startSilence:0,stopDuration:0,stopSilence:0,cacheSize:1});
    expect(silenceRemoveSizes(parseSilenceRemove('silenceremove=window=0:detection=peak:start_duration=0.5:stop_silence=10us'),48000)).toEqual({window:1,startDuration:24000,startSilence:0,stopDuration:0,stopSilence:0,cacheSize:1});
    // av_rescale rounds half away from zero: 12.5 samples become 13.
    expect(silenceRemoveSizes(parseSilenceRemove('silenceremove=window=2500us:detection=dev'),5000)).toMatchObject({window:13,cacheSize:2});
    expect(silenceRemoveSizes(parseSilenceRemove('silenceremove=window=0.01:detection=median'),16000)).toMatchObject({window:160,cacheSize:160});
  });
});
describe('arithmetic and state machine',()=>{
  it('matches the restatement for every detection, mode, period and silence setting on flt and dbl, whatever the frame split',async()=>{
    const rnd=random(17);let checked=0;
    const chains=['silenceremove=start_periods=1:start_threshold=0.05','silenceremove=start_periods=2:start_threshold=0.02:start_duration=2ms:start_silence=3ms','silenceremove=stop_periods=1:stop_threshold=0.03',
      'silenceremove=stop_periods=-1:stop_threshold=0.05:stop_duration=4ms','silenceremove=stop_periods=-2:stop_threshold=0.05:stop_duration=1ms:stop_silence=2ms','silenceremove=stop_periods=2:stop_threshold=0.02:stop_silence=5ms',
      'silenceremove=start_periods=1:start_threshold=0.03:stop_periods=-1:stop_threshold=0.03:stop_duration=3ms:start_silence=1ms','silenceremove=start_periods=3:start_threshold=0.01:start_mode=all:stop_periods=-1:stop_threshold=0.2:stop_mode=any'];
    for(const format of ['flt','dbl'] as const)for(const detection of ['avg','rms','peak','median','ptp','dev'])for(const [index,base]of chains.entries()){
      const channels=1+(index%2),window=['1ms','0.25ms','4ms'][index%3]!,text=`${base}:detection=${detection}:window=${window}`,step=parseSilenceRemove(text);
      const signal=bursts(rnd,1500,channels,format,index%3===0?0:0.01),expected=naive(step,signal,format,8000);
      for(const spans of [[1500],[64],[7,13,100]]){expect(await chain(text,signal,format,8000,spans),`${format} ${text} ${spans}`).toEqual(expected);checked++;}
    }
    expect(checked).toBe(2*6*8*3);
  });
  it('contracts the rms and dev updates: the unfused products give different detection values on crafted samples',()=>{
    // cache += x*x; cache -= px*px with one rounding each (fmadd/fmsub in af_silenceremove.o) versus two.
    const x=Math.fround(0.1),px=Math.fround(0.3),c=Math.fround(0.7);
    const fused=fusedMultiplyAdd(-px,px,fusedMultiplyAdd(x,x,c,24),24),split=Math.fround(Math.fround(c+Math.fround(x*x))-Math.fround(px*px));
    expect(fused).not.toBe(split);
  });
});
describe('chain step',()=>{
  it('registers as a clocked, retimed, content-timed step with the native flt/dbl list and its negotiation',()=>{
    const chain=compileAudioFilterChain('silenceremove=start_periods=1',{outputSampleFormat:'s16'});
    expect(chain.clocked).toBe(true);expect(chain.retimes).toBe(true);expect(chain.contentTiming).toBe(true);expect(chain.retimingStep).toBe('silenceremove');
    expect(silenceremove.formats!(parseSilenceRemove('silenceremove'))).toEqual(silenceremoveFormats);expect(silenceremoveFormats).toEqual(['flt','dbl']);
    for(const [input,working]of [['u8','flt'],['s16','flt'],['s32','flt'],['flt','flt'],['fltp','flt'],['dbl','dbl'],['dblp','dbl'],['s16p','flt']] as const)expect(chain.negotiatedSampleFormats(input),input).toEqual([working]);
    expect(compileAudioFilterChain('silenceremove',{outputSampleFormat:'dbl'}).negotiatedSampleFormats('s16')).toEqual(['dbl']);
    expect(()=>compileAudioFilterChain('silenceremove,apad=pad_len=10',{outputSampleFormat:'flt'})).toThrow('silenceremove with the apad filter is not implemented');
  });
  it('reserves both windows, caches and queues at the working width and refuses state beyond the budget',async()=>{
    const step=parseSilenceRemove('silenceremove=window=0.01:detection=peak:start_silence=0.002:stop_silence=0.001');
    expect(silenceremove.reserve!(step,{sampleRate:8000,channels:2,sampleFormat:'s16',workingFormat:'flt'})).toEqual({frames:2,buffers:[],stateBytes:BigInt(4*2*(2*80+2*80+16+8+2)+32)});
    expect(silenceremove.reserve!(step,{sampleRate:8000,channels:1,sampleFormat:'dbl'})!.stateBytes).toBe(BigInt(8*(2*80+2*80+16+8+2)+16));
    const compiled=compileAudioFilterChain('silenceremove=window=1:detection=median:stop_periods=1',{outputSampleFormat:'flt'});
    const frame:AudioFrameData={sampleRate:8000,channels:1,channelLayout:'mono',sampleFormat:'flt',samples:4,planes:[new Uint8Array(16)],pts:{value:0n,timeBase:{num:1n,den:8000n}}};
    const drain=async(frames:AsyncIterable<AudioFrameData>)=>{const out:AudioFrameData[]=[];for await(const item of frames)out.push(item);return out;};
    await expect(drain(compiled.process((async function*(){yield frame;})(),{maxFrameBytes:1<<20,maxStateBytes:10000}))).rejects.toThrow('exceeds the 10000-byte state budget');
  });
  it('refuses non-finite samples, missing timestamps, foreign time bases and cancelled runs',async()=>{
    const compiled=compileAudioFilterChain('silenceremove=stop_periods=1:stop_threshold=0.1',{outputSampleFormat:'flt'});
    const make=(value:number,pts:AudioFrameData['pts']):AudioFrameData=>{const bytes=new Uint8Array(8);new DataView(bytes.buffer).setFloat32(0,value,true);return {sampleRate:8000,channels:1,channelLayout:'mono',sampleFormat:'flt',samples:2,planes:[bytes],pts};};
    const drain=async(frames:readonly AudioFrameData[],signal?:AbortSignal)=>{const out:AudioFrameData[]=[];for await(const item of compiled.process((async function*(){yield* frames;})(),{maxFrameBytes:1<<20,...(signal?{signal}:{})}))out.push(item);return out;};
    const tb={num:1n,den:8000n};
    await expect(drain([make(Number.NaN,{value:0n,timeBase:tb})])).rejects.toThrow('Non-finite silenceremove input is not implemented');
    await expect(drain([make(0.5,null)])).rejects.toThrow('silenceremove of frames without timestamps is not implemented');
    await expect(drain([make(0.5,{value:0n,timeBase:{num:1n,den:1000n}})])).rejects.toThrow('silenceremove on a time base other than 1/sample_rate is not implemented');
    const controller=new AbortController();controller.abort();
    await expect(drain([make(0.5,{value:0n,timeBase:tb})],controller.signal)).rejects.toThrow();
    // A flt threshold is exact when the one-ulp neighbours of its dB value round to the same float.
    expect(()=>compileAudioFilterChain('silenceremove=stop_periods=1:stop_threshold=-50dB',{outputSampleFormat:'flt'})).not.toThrow();
  });
  it('stamps output frames like filter_frame: next_pts under timestamp=write, the input pts under copy, and drops empty frames',async()=>{
    const rate=8000,signal=bursts(random(3),3000,1,'flt',0),compiledWrite=compileAudioFilterChain('silenceremove=stop_periods=-1:stop_threshold=0.05',{outputSampleFormat:'flt'}),compiledCopy=compileAudioFilterChain('silenceremove=stop_periods=-1:stop_threshold=0.05:timestamp=copy',{outputSampleFormat:'flt'});
    async function* frames():AsyncIterable<AudioFrameData>{for(let at=0;at<signal.length;at+=256){const n=Math.min(256,signal.length-at),bytes=new Uint8Array(n*4);for(let i=0;i<n;i++)new DataView(bytes.buffer).setFloat32(i*4,signal[at+i]![0]!,true);yield {sampleRate:rate,channels:1,channelLayout:'mono',sampleFormat:'flt',samples:n,planes:[bytes],pts:{value:BigInt(at+1000),timeBase:{num:1n,den:BigInt(rate)}}};}}
    let next=1000n;
    for await(const frame of compiledWrite.process(frames(),{maxFrameBytes:1<<20})){expect(frame.pts!.value).toBe(next);expect(frame.samples).toBeGreaterThan(0);next+=BigInt(frame.samples);}
    for await(const frame of compiledCopy.process(frames(),{maxFrameBytes:1<<20}))expect((frame.pts!.value-1000n)%256n).toBe(0n);
  });
});
