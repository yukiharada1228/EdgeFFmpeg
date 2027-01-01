import {expect,it} from 'vitest';
import {AudioFilterError,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {parseArgv} from '@edge-ffmpeg/cli';
import {compileFlacTransform} from '../../packages/avformat/src/flac-transform.js';
import {speechnorm} from '../../packages/avfilter/src/audio/speechnorm.js';
import {fma,fmaf} from '../../packages/avfilter/src/audio/normalizer-math.js';
async function* input(...frames:AudioFrameData[]){yield*frames;}
async function collect(frames:AsyncIterable<AudioFrameData>){const result:AudioFrameData[]=[];for await(const value of frames)result.push(value);return result;}
const parse=(text:string)=>speechnorm.parse(text);
const signal=(length:number,channel:number)=>Array.from({length},(_,i)=>{
  const quiet=Math.floor(i/900)%5===3,value=Math.sin(i*(0.07+channel*0.011))*(0.05+0.9*Math.abs(Math.sin(i/700+channel)))+((i*7919+channel)%200-100)/40000;
  return quiet?(i%400<200?0:2e-6):value;
});
function frameOf(channels:number[][],offset:number,samples:number,format:'dblp'|'fltp',rate=8000):AudioFrameData {
  const width=format==='dblp'?8:4;
  return {sampleRate:rate,channels:channels.length,channelLayout:channels.length===1?'mono':channels.length===2?'stereo':'unspecified',sampleFormat:format,samples,
    planes:channels.map(values=>{const plane=new Uint8Array(samples*width),view=new DataView(plane.buffer);for(let n=0;n<samples;n++)if(width===8)view.setFloat64(n*8,values[offset+n]!,true);else view.setFloat32(n*4,values[offset+n]!,true);return plane;}),pts:{value:BigInt(offset),timeBase:{num:1n,den:BigInt(rate)}}};
}
const read=(frames:AudioFrameData[],channel:number)=>frames.flatMap(frame=>{const plane=frame.planes[channel]!,view=new DataView(plane.buffer,plane.byteOffset,plane.byteLength),width=frame.sampleFormat==='dblp'?8:4;return Array.from({length:frame.samples},(_,n)=>width===8?view.getFloat64(n*8,true):view.getFloat32(n*4,true));});
interface Options {p:number;e:number;c:number;t:number;r:number;f:number;i:boolean;l:boolean;rms:number;bypass:boolean[]}
/** Independent restatement of af_speechnorm.c: a calloc'd MAX_ITEMS PeriodItem ring per channel (a sparse map whose unset slots read as zero),
 * the ANALYZE/FILTER/FILTER_LINK templates, and the push scheduling of activate(): analyse each frame on arrival, then emit queued frames while
 * available_samples covers the head frame, everything at EOF. */
function reference(frames:number[][][],rate:number,float:boolean,o:Options):number[][][] {
  const MAX_ITEMS=882000,MIN_PEAK=1/32768,DBL_MIN=2.2250738585072014e-308,EPS=2.220446049250313e-16,C=frames[0]!.length,maxPeriod=Math.floor(rate/10);
  const T=float?Math.fround:(x:number)=>x,FMA=float?fmaf:fma,MIN=(a:number,b:number)=>a>b?b:a,MAX=(a:number,b:number)=>a>b?a:b;
  type Item={size:number;type:number;max_peak:number;rms_sum:number};
  const cc=Array.from({length:C},()=>({state:-1,bypass:false,pi:new Map<number,Item>(),gain_state:o.e,pi_max_peak:0,pi_rms_sum:0,pi_start:0,pi_end:0,pi_size:0}));
  const zero:Item=Object.freeze({size:0,type:0,max_peak:0,rms_sum:0}),at=(c:typeof cc[number],index:number):Item=>c.pi.get(index)??zero,slot=(c:typeof cc[number],index:number):Item=>{let item=c.pi.get(index);if(!item){item={size:0,type:0,max_peak:0,rms_sum:0};c.pi.set(index,item);}return item;};
  let eof=false,prev_gain=1;
  const next_gain=(max_peak:number,bypass:boolean,state:number,rms_sum:number,size:number)=>{
    const compression=1/o.c,type=o.i?max_peak<=o.t:max_peak>=o.t;let expansion=MIN(o.e,o.p/max_peak);
    if(o.rms>EPS)expansion=MIN(expansion,o.rms/Math.sqrt(rms_sum/size));
    return bypass?1:type?MIN(expansion,state+o.r):MIN(expansion,MAX(compression,state-o.f));
  };
  const get_pi_samples=(c:typeof cc[number])=>{let start=c.pi_start;if(at(c,start).type===0)return c.pi_size;let sum=c.pi_size;while(start!==c.pi_end){start++;if(start>=MAX_ITEMS)start=0;if(at(c,start).type===0)break;sum+=at(c,start).size;}return sum;};
  const available=()=>{let m=get_pi_samples(cc[0]!);for(let ch=1;ch<C&&m>0;ch++)m=Math.min(m,get_pi_samples(cc[ch]!));return m;};
  const next_pi=(c:typeof cc[number],bypass:boolean)=>{if(c.pi_size!==0)return;let start=c.pi_start;const item=at(c,start);if(!(item.type>0||eof))throw new Error('assert');c.pi_size=item.size;c.pi_rms_sum=item.rms_sum;c.pi_max_peak=item.max_peak;start++;if(start>=MAX_ITEMS)start=0;c.pi_start=start;c.gain_state=next_gain(c.pi_max_peak,bypass,c.gain_state,c.pi_rms_sum,c.pi_size);};
  const min_gain=(c:typeof cc[number],max_size:number)=>{let m=o.e,g=c.gain_state,size=c.pi_size,idx=c.pi_start;m=MIN(m,g);while(size<=max_size){if(idx===c.pi_end)break;const item=at(c,idx);g=next_gain(item.max_peak,false,g,item.rms_sum,item.size);m=MIN(m,g);size+=item.size;idx++;if(idx>=MAX_ITEMS)idx=0;}return m;};
  const analyze=(c:typeof cc[number],src:number[],n_samples:number)=>{
    let pi_end=c.pi_end,n=0;if(c.state<0)c.state=src[0]!>=0?1:0;
    while(n<n_samples){
      if(c.state!==(src[n]!>=0?1:0)||at(c,pi_end).size>maxPeriod){
        const max_peak=T(at(c,pi_end).max_peak),rms_sum=T(at(c,pi_end).rms_sum),state=c.state;c.state=src[n]!>=0?1:0;
        if(max_peak>=MIN_PEAK||at(c,pi_end).size>maxPeriod){slot(c,pi_end).type=1;pi_end++;if(pi_end>=MAX_ITEMS)pi_end=0;const item=slot(c,pi_end);if(c.state!==state){item.max_peak=DBL_MIN;item.rms_sum=0;}else{item.max_peak=max_peak;item.rms_sum=rms_sum;}item.type=0;item.size=0;}
      }
      const item=slot(c,pi_end);let peak=T(item.max_peak),sum=T(item.rms_sum),size=item.size;
      if(c.state){while(src[n]!>=0){peak=MAX(peak,src[n]!);sum=FMA(src[n]!,src[n]!,sum);size++;n++;if(n>=n_samples)break;}}
      else{while(src[n]!<0){peak=MAX(peak,-src[n]!);sum=FMA(src[n]!,src[n]!,sum);size++;n++;if(n>=n_samples)break;}}
      item.max_peak=peak;item.rms_sum=sum;item.size=size;
    }
    c.pi_end=pi_end;
  };
  const filter=(frame:number[][],nb:number)=>{
    const out=frame.map(ch=>[...ch]);
    if(!o.l)for(let ch=0;ch<C;ch++){const c=cc[ch]!;let n=0;while(n<nb){next_pi(c,o.bypass[ch]!);const size=Math.min(nb-n,c.pi_size),gain=T(c.gain_state);c.pi_size-=size;for(let i=n;i<n+size;i++)out[ch]![i]=T(frame[ch]![i]!*gain);n+=size;}}
    else{let n=0;while(n<nb){let min_size=nb-n,gain=T(o.e);for(let ch=0;ch<C;ch++){const c=cc[ch]!;c.bypass=o.bypass[ch]!;next_pi(c,c.bypass);min_size=Math.min(min_size,c.pi_size);}
      for(let ch=0;ch<C;ch++){const c=cc[ch]!;if(c.bypass)continue;gain=T(MIN(gain,min_gain(c,min_size)));}
      for(let ch=0;ch<C;ch++){const c=cc[ch]!;c.pi_size-=min_size;if(c.bypass)continue;for(let i=n;i<n+min_size;i++){const mix=float?Math.fround(Math.fround(i-n)/Math.fround(min_size)):(i-n)/min_size,lo=T(prev_gain);const g=float?fmaf(Math.fround(gain-lo),mix,lo):fma(gain-lo,mix,lo);out[ch]![i]=T(frame[ch]![i]!*g);}}
      prev_gain=gain;n+=min_size;}}
    return out;
  };
  const queue:number[][][]=[],result:number[][][]=[];
  const drain=()=>{while(queue.length>0){if(available()<queue[0]![0]!.length&&!eof)break;const head=queue.shift()!;result.push(filter(head,head[0]!.length));}};
  for(const frame of frames){const rounded=frame.map(ch=>ch.map(T));queue.push(rounded);for(let ch=0;ch<C;ch++)analyze(cc[ch]!,rounded[ch]!,rounded[ch]!.length);drain();}
  eof=true;drain();
  return result;
}
const defaults={p:0.95,e:2,c:2,t:0,r:0.001,f:0.001,i:false,l:false,rms:0};
it('parses every option, alias and positional form with native ranges, and refuses the rest with exact messages',()=>{
  expect(parse('speechnorm')).toEqual({name:'speechnorm',peak:0.95,expansion:2,compression:2,threshold:0,raise:0.001,fall:0.001,channels:'all',invert:false,link:false,rms:0});
  expect(parse('speechnorm=e=6.25:r=0.00001:l=1')).toMatchObject({expansion:6.25,raise:0.00001,link:true});
  expect(parse('speechnorm=peak=0:expansion=50:compression=1:threshold=1:raise=1:fall=0:channels=FL+FC:invert=true:link=no:rms=1'))
    .toMatchObject({peak:0,expansion:50,compression:1,threshold:1,raise:1,fall:0,channels:new Set([0,2]),invert:true,link:false,rms:1});
  expect(parse('speechnorm=0.5:3:4:0.1:0.2:0.3:stereo:1:1:0.4')).toMatchObject({peak:0.5,expansion:3,compression:4,threshold:0.1,raise:0.2,fall:0.3,channels:new Set([0,1]),invert:true,link:true,rms:0.4});
  expect(parse('speechnorm=m=0.2:h=all').rms).toBe(0.2);expect(Object.isFrozen(parse('speechnorm'))).toBe(true);
  const refusals:[string,string][]=[
    ['speechnorm=e=0.5','speechnorm e 0.5 is out of range [1 - 50]'],['speechnorm=c=51','speechnorm c 51 is out of range [1 - 50]'],['speechnorm=p=-1','speechnorm p -1 is out of range [0 - 1]'],['speechnorm=rms=2','speechnorm rms 2 is out of range [0 - 1]'],
    ['speechnorm=r=1e-5','Unsupported speechnorm r value: 1e-5'],['speechnorm=l=2','Unsupported speechnorm l value: 2'],['speechnorm=h=2c','Unsupported speechnorm channels value: 2c'],
    ['speechnorm=enable=1','speechnorm timeline enable is not implemented'],['speechnorm=p=0.5:0.2','Unsupported speechnorm option: 0.2'],['speechnorm=x=1','Unsupported speechnorm option: x'],['speechnormx','Unsupported audio filter: speechnormx'],
  ];
  for(const [text,message]of refusals){expect(()=>parse(text),text).toThrow(AudioFilterError);expect(()=>parse(text),text).toThrow(message);}
});
it('negotiates fltp or dblp like native, requires Native frames and refuses earlier frame-changing steps',()=>{
  // The native picks (checked against the reference by tests/differential/audio-format-negotiation.test.ts): doubles keep dblp, everything else fltp.
  const picks:Record<string,string>={u8:'fltp',s16:'fltp',s32:'fltp',flt:'fltp',dbl:'dblp',u8p:'fltp',s16p:'fltp',s32p:'fltp',fltp:'fltp',dblp:'dblp'};
  for(const [format,pick]of Object.entries(picks))expect(compileAudioFilterChain('speechnorm',{outputSampleFormat:'s16'}).negotiatedSampleFormats(format as AudioSampleFormat)[0],format).toBe(pick);
  const chain=compileAudioFilterChain('volume=0.5,speechnorm=l=1');
  expect(chain.nativeFrames).toBe(true);expect(chain.capabilities[1]).toMatchObject({reframes:true,allocatesFrames:true,rateConversion:false,flacInput:false,stateless:false});
  expect(chain.planSamples(1000n,8000,{channels:2}).samples).toBe(1000n);expect(chain.packetSections(1000n,512n,8000,true,2)).toEqual([{samples:1000n,span:512n}]);
  for(const earlier of ['asetnsamples=4','apad=pad_len=3','dynaudnorm','adelay=2S','speechnorm'])expect(()=>compileAudioFilterChain(`${earlier},speechnorm`),earlier).toThrow(`speechnorm after the ${earlier.split('=')[0]} filter is not implemented`);
  expect(()=>compileAudioFilterChain('speechnorm,asetnsamples=4,dynaudnorm')).not.toThrow();
  expect(()=>chain.rateBoundary('s16',8000,16000)).toThrow('speechnorm with sample rate conversion is not implemented');
  expect(()=>compileFlacTransform(parseArgv(['-i','/in.flac','-af','speechnorm','/out.pcm']),{format:'s16le',codec:'pcm_s16le'})).toThrow(/^FLAC input to speechnorm requires additional Native evidence$/);
});
it('matches the independent restatement bit for bit in both precisions and modes, including the EOF ring walk of the linked mode',async()=>{
  const rate=8000,total=6000;
  const cases:[string,Partial<typeof defaults>][]=[
    ['speechnorm',{}],['speechnorm=l=1',{l:true}],['speechnorm=e=6.25:r=0.00001:l=1',{e:6.25,r:0.00001,l:true}],['speechnorm=e=50:c=50:t=0.3:i=1',{e:50,c:50,t:0.3,i:true}],
    ['speechnorm=p=0.5:rms=0.1:l=1',{p:0.5,rms:0.1,l:true}],['speechnorm=f=0.1:r=0.2:t=0.01',{f:0.1,r:0.2,t:0.01}],['speechnorm=p=0:l=1',{p:0,l:true}],
  ];
  for(const float of [false,true])for(const [text,options]of cases)for(const count of [1,2]){
    const channels=Array.from({length:count},(_,c)=>signal(total,c));
    for(const split of [[512,512,512,512,512,512,512,512,512,512,512,368],[total],[100,1900,4000],[7,1,5992]]){
      let at=0;const frames=split.map(samples=>{const frame=frameOf(channels,at,samples,float?'fltp':'dblp',rate);at+=samples;return frame;});
      const sliced=split.reduce<{at:number;list:number[][][]}>((acc,samples)=>({at:acc.at+samples,list:[...acc.list,channels.map(ch=>ch.slice(acc.at,acc.at+samples))]}),{at:0,list:[]}).list;
      const expected=reference(sliced,rate,float,{...defaults,...options,bypass:channels.map(()=>false)});
      const output=await collect(compileAudioFilterChain(text).process(input(...frames),{maxFrameBytes:1<<22}));
      expect(output.map(frame=>frame.samples),`${text} frames`).toEqual(split);
      for(let c=0;c<count;c++)expect(read(output,c),`${text} ${float} ${count} ${split.join('+')} ${c}`).toEqual(expected.flatMap(frame=>frame[c]!));
    }
  }
  // A bypassed channel passes through untouched, in both modes.
  const channels=[signal(total,0),signal(total,1)];
  for(const text of ['speechnorm=h=FR','speechnorm=h=FR:l=1']){
    const output=await collect(compileAudioFilterChain(text).process(input(frameOf(channels,0,total,'dblp',rate)),{maxFrameBytes:1<<22}));
    const expected=reference([channels],rate,false,{...defaults,l:text.endsWith('l=1'),bypass:[true,false]});
    expect(read(output,0)).toEqual(channels[0]);expect(read(output,1)).toEqual(expected[0]![1]);
  }
},120000);
it('owns its output, converts packed input, and refuses unstable formats, non-finite samples and cancellation',async()=>{
  const channels=[signal(300,0)],frame=frameOf(channels,0,300,'dblp'),before=frame.planes[0]!.slice();
  const [output]=await collect(compileAudioFilterChain('speechnorm').process(input(frame),{maxFrameBytes:1<<20}));
  expect(frame.planes[0]).toEqual(before);expect(output!.planes[0]!.buffer).not.toBe(frame.planes[0]!.buffer);
  const s16:AudioFrameData={sampleRate:8000,channels:1,channelLayout:'mono',sampleFormat:'s16',samples:3,planes:[new Uint8Array(new Int16Array([16384,-16384,0]).buffer)],pts:{value:0n,timeBase:{num:1n,den:8000n}}};
  expect((await collect(compileAudioFilterChain('speechnorm').process(input(s16),{maxFrameBytes:1<<20})))[0]).toMatchObject({sampleFormat:'fltp',samples:3});
  await expect(collect(compileAudioFilterChain('speechnorm').process(input(frame,frameOf([signal(300,0),signal(300,1)],0,300,'dblp')),{maxFrameBytes:1<<20}))).rejects.toThrow('speechnorm requires a stable input format');
  await expect(collect(compileAudioFilterChain('speechnorm').process(input(frameOf([[0,Number.POSITIVE_INFINITY]],0,2,'dblp')),{maxFrameBytes:1<<20}))).rejects.toThrow('Non-finite speechnorm input is not yet supported');
  const controller=new AbortController();controller.abort(new Error('stop'));
  await expect(collect(compileAudioFilterChain('speechnorm').process(input(frame),{maxFrameBytes:1<<20,signal:controller.signal}))).rejects.toThrow('stop');
});
