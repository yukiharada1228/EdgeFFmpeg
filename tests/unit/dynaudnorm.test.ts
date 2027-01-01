import {expect,it} from 'vitest';
import {AudioFilterError,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {parseArgv} from '@edge-ffmpeg/cli';
import {compileFlacTransform} from '../../packages/avformat/src/flac-transform.js';
import {dynaudnorm,dynaudnormFrameLength,dynaudnormSampleAdvance,dynaudnormWeights} from '../../packages/avfilter/src/audio/dynaudnorm.js';
import {fma,referenceErf,referenceExp} from '../../packages/avfilter/src/audio/normalizer-math.js';
async function* input(...frames:AudioFrameData[]){yield*frames;}
async function collect(frames:AsyncIterable<AudioFrameData>){const result:AudioFrameData[]=[];for await(const value of frames)result.push(value);return result;}
const parse=(text:string)=>dynaudnorm.parse(text);
const signal=(length:number,channel:number)=>Array.from({length},(_,i)=>Math.sin(i*(0.05+channel*0.013))*(0.05+0.9*Math.abs(Math.sin(i/900+channel)))*(Math.floor(i/700)%4===2?0.01:1)+(channel===1?0.03:0));
function planar(channels:number[][],offset:number,samples:number,rate=8000):AudioFrameData {
  return {sampleRate:rate,channels:channels.length,channelLayout:channels.length===1?'mono':channels.length===2?'stereo':'unspecified',sampleFormat:'dblp',samples,
    planes:channels.map(values=>{const plane=new Uint8Array(samples*8),view=new DataView(plane.buffer);for(let n=0;n<samples;n++)view.setFloat64(n*8,values[offset+n]!,true);return plane;}),pts:{value:BigInt(offset),timeBase:{num:1n,den:BigInt(rate)}}};
}
const read=(frames:AudioFrameData[],channel:number)=>frames.flatMap(frame=>{const plane=frame.planes[channel]!,view=new DataView(plane.buffer,plane.byteOffset,plane.byteLength);return Array.from({length:frame.samples},(_,n)=>view.getFloat64(n*8,true));});
/** Independent restatement of af_dynaudnorm.c over whole channels: C-style cqueues (element array + count, memmove on dequeue), the activate()
 * loop over sample_advance frames, filter_frame, and flush()/flush_buffer() at EOF. Only the libm/FMA primitives are shared. */
function reference(source:number[][],rate:number,o:{f:number;g:number;p:number;m:number;r:number;n:boolean;c:boolean;b:boolean;s:number;t:number;overlap:number;bypass:boolean[]}):number[][] {
  const EPS=2.220446049250313e-16,MAX=1.7976931348623157e308,C=source.length,fs=o.g|1,half=fs>>1;
  const fmin=(a:number,b:number)=>Number.isNaN(a)?b:Number.isNaN(b)?a:Math.min(a,b),fmax=(a:number,b:number)=>Number.isNaN(a)?b:Number.isNaN(b)?a:Math.max(a,b);
  const lrintish=(x:number)=>{const r=Math.round(x);return x-Math.floor(x)===0.5&&r%2!==0?r-1:r;};
  let frameLen=lrintish(rate*(o.f/1000));frameLen+=frameLen%2;
  const advance=Math.max(1,lrintish(frameLen*(1-o.overlap)));
  type Q={e:number[];n:number};const q=():Q=>({e:new Array(301).fill(0),n:0});
  const enq=(x:Q,v:number)=>{x.e[x.n++]=v;},pop=(x:Q)=>{for(let i=1;i<x.n;i++)x.e[i-1]=x.e[i]!;x.n--;},deq=(x:Q)=>{const v=x.e[0]!;pop(x);return v;};
  const orig=source.map(q),mini=source.map(q),smooth=source.map(q),thr=source.map(q);
  const prevAmp=source.map(()=>1),dc=source.map(()=>0),comp=source.map(()=>0);
  // init_gaussian_filter
  const sigma=(((fs/2)-1)/3)+(1/3),c1=1/(sigma*Math.sqrt(2*Math.PI)),c2=2*sigma*sigma,w:number[]=[];let total=0;
  for(let i=0;i<fs;i++){w.push(c1*referenceExp(-(i-half)*(i-half)/c2));total+=w[i]!;}
  for(let i=0;i<fs;i++)w[i]=w[i]!*(1/total);
  const fade=(prev:number,next:number,pos:number,len:number)=>{const step=1/len,f0=fma(-step,pos+1,1);return fma(f0,prev,(1-f0)*next);};
  const bound=(threshold:number,val:number)=>referenceErf(0.886226925452758*(val/threshold))*threshold;
  const window=source.map(()=>new Array(frameLen*2).fill(0));
  const gainOf=(frame:number[][],len:number,ch:number)=>{
    const chans=ch<0?frame.map((_,i)=>i):[ch];let peak=EPS;for(const c of chans)for(let i=0;i<len;i++)peak=fmax(peak,Math.abs(frame[c]![i]!));
    let rmsGain=MAX;if(o.r>EPS){let sum=0;for(const c of chans)for(let i=0;i<len;i++)sum+=frame[c]![i]!*frame[c]![i]!;sum/=len*chans.length;rmsGain=o.r/fmax(Math.sqrt(sum),EPS);}
    return {max:bound(o.m,fmin(MAX,fmin(o.p/peak,rmsGain))),thr:peak>o.t?1:0};
  };
  const update=(c:number,g:{max:number;thr:number})=>{
    if(orig[c]!.n===0){const init=o.b?g.max:fmin(1,g.max);prevAmp[c]=init;while(orig[c]!.n<half){enq(orig[c]!,init);enq(thr[c]!,g.thr);}}
    enq(orig[c]!,g.max);
    while(orig[c]!.n>=fs){
      if(mini[c]!.n===0){let init=o.b?orig[c]!.e[0]!:1,k=half;while(mini[c]!.n<half){k++;init=fmin(init,orig[c]!.e[k]!);enq(mini[c]!,init);}}
      let m=MAX;for(let i=0;i<orig[c]!.n;i++)m=fmin(m,orig[c]!.e[i]!);
      enq(mini[c]!,m);enq(thr[c]!,g.thr);pop(orig[c]!);
    }
    while(mini[c]!.n>=fs){
      let res=0,ts=0;const n=mini[c]!.n,vec=n>=8?n-n%8:0;
      for(let i=0;i<n;i++){const tq=thr[c]!.e[i]!,qv=mini[c]!.e[i]!;if(i<vec){ts+=tq*w[i]!;res+=tq*w[i]!*qv;}else{ts=fma(tq,w[i]!,ts);res=fma(tq*w[i]!,qv,res);}}
      if(ts===0)res=1;
      enq(smooth[c]!,fmin(res,orig[c]!.e[0]!));pop(mini[c]!);pop(thr[c]!);
    }
  };
  const std=(frame:number[][],len:number,ch:number)=>{const chans=ch<0?frame.map((_,i)=>i):[ch];let v=0;for(const c of chans)for(let i=0;i<len;i++)v+=frame[c]![i]!*frame[c]![i]!;v/=chans.length*len-1;return fmax(Math.sqrt(v),EPS);};
  const setup=(t:number)=>{if(!(t>EPS&&t<1-EPS))return t;let cur=t,step=1;while(step>EPS){while(Math.min(Math.round((cur+step)*2**63),2**63)>Math.min(Math.round(cur*2**63),2**63)&&bound(cur+step,1)<=t)cur+=step;step/=2;}return cur;};
  const analyze=(frame:number[][],len:number)=>{
    const first=orig[0]!.n===0;
    if(o.c)for(let c=0;c<C;c++){
      let avg=0;for(let i=0;i<len;i++)avg=fma(frame[c]![i]!,1/len,avg);
      const prev=first?avg:dc[c]!;dc[c]=first?avg:fma(0.1,avg,(1-0.1)*dc[c]!);
      if(!o.bypass[c])for(let i=0;i<len;i++)frame[c]![i]=frame[c]![i]!-fade(prev,dc[c]!,i,len);
    }
    if(o.s>EPS){
      const apply=(c:number,a:number,b:number)=>{if(o.bypass[c])return;for(let i=0;i<len;i++){const x=frame[c]![i]!,v=bound(fade(a,b,i,len),Math.abs(x));frame[c]![i]=x<0||Object.is(x,-0)?-v:v;}};
      if(o.n){const cur=fmin(1,o.s*std(frame,len,-1)),prev=first?cur:comp[0]!;comp[0]=first?cur:fma(1/3,cur,(1-1/3)*comp[0]!);const a=setup(prev),b=setup(comp[0]!);for(let c=0;c<C;c++)apply(c,a,b);}
      else for(let c=0;c<C;c++){const cur=setup(fmin(1,o.s*std(frame,len,c))),prev=first?cur:comp[c]!;comp[c]=first?cur:fma(1/3,cur,(1-1/3)*comp[c]!);apply(c,setup(prev),setup(comp[c]!));}
    }
    let an=frame,alen=len;
    if(frameLen!==advance){const off=frameLen-advance;for(let c=0;c<C;c++){const win=window[c]!;for(let i=0;i<off;i++)win[i]=win[advance+i]!;for(let i=0;i<len;i++)win[off+i]=frame[c]![i]!;for(let i=off+len;i<off+advance;i++)win[i]=0;}an=window;alen=frameLen*2;}
    if(o.n){const g=gainOf(an,alen,-1);for(let c=0;c<C;c++)update(c,g);}else for(let c=0;c<C;c++)update(c,gainOf(an,alen,c));
  };
  const queue:{data:number[][];len:number}[]=[],out:number[][]=source.map(()=>[]);let eof=false;
  const filterFrame=(frame:number[][],len:number)=>{
    while((queue.length>=fs||eof&&queue.length>0)&&smooth[0]!.n>0){
      const head=queue.shift()!;
      for(let c=0;c<C;c++){const cur=deq(smooth[c]!);if(!o.bypass[c])for(let i=0;i<head.len;i++)head.data[c]![i]=head.data[c]![i]!*fade(prevAmp[c]!,cur,i,head.len);prevAmp[c]=cur;}
      for(let c=0;c<C;c++)out[c]!.push(...head.data[c]!.slice(0,head.len));
    }
    analyze(frame,len);if(!eof)queue.push({data:frame,len});
  };
  const length=source[0]!.length;
  for(let at=0;at<length;at+=advance){const len=Math.min(advance,length-at);filterFrame(source.map(ch=>ch.slice(at,at+len)),len);}
  eof=true;
  while(queue.length>0){
    while(smooth[0]!.n===0)for(let c=0;c<C;c++)update(c,{max:orig[c]!.e[0]!,thr:1});
    const base=o.b?EPS:o.r>EPS?fmin(o.p,o.r):o.p;
    filterFrame(source.map((_,c)=>Array.from({length:advance},(_,i)=>{let v=base;if(o.c){v*=i%2===1?-1:1;v+=dc[c]!;}return v;})),advance);
  }
  return out;
}
const defaults={f:500,g:31,p:0.95,m:10,r:0,n:true,c:false,b:false,s:0,t:0,overlap:0};
it('parses every option, alias and positional form with native ranges, and refuses the rest with exact messages',()=>{
  expect(parse('dynaudnorm')).toEqual({name:'dynaudnorm',frameLength:500,filterSize:31,peak:0.95,maxGain:10,targetRms:0,coupling:true,correctDc:false,altBoundary:false,compress:0,threshold:0,overlap:0,channels:'all'});
  expect(parse('dynaudnorm=f=100:g=15')).toMatchObject({frameLength:100,filterSize:15});
  expect(parse('dynaudnorm=framelen=10.5:gausssize=16:peak=1:maxgain=100:targetrms=1:coupling=false:correctdc=yes:altboundary=on:compress=30:threshold=1:overlap=1:channels=FL+FR'))
    .toMatchObject({frameLength:10,filterSize:17,peak:1,maxGain:100,targetRms:1,coupling:false,correctDc:true,altBoundary:true,compress:30,threshold:1,overlap:1,channels:new Set([0,1])});
  expect(parse('dynaudnorm=150:11:0.8:5:0.1:0:1:1:2:0.5:5.1:0.25')).toMatchObject({frameLength:150,filterSize:11,peak:0.8,maxGain:5,targetRms:0.1,coupling:false,correctDc:true,altBoundary:true,compress:2,threshold:0.5,overlap:0.25,channels:new Set([0,1,2,3,4,5])});
  expect(parse('dynaudnorm=f=100:framelen=200:f=300')).toMatchObject({frameLength:300});
  expect(parse('dynaudnorm=11.5:g=4').frameLength).toBe(12);expect(parse('dynaudnorm=g=4').filterSize).toBe(5);expect(parse('dynaudnorm=h=all').channels).toBe('all');
  expect(parse('dynaudnorm=')).toEqual(parse('dynaudnorm'));expect(parse('dynaudnorm=f=100:')).toEqual(parse('dynaudnorm=f=100'));
  expect(Object.isFrozen(parse('dynaudnorm'))).toBe(true);
  const refusals:[string,string][]=[
    ['dynaudnorm=f=9','dynaudnorm f 9 is out of range [10 - 8000]'],['dynaudnorm=framelen=8001','dynaudnorm framelen 8001 is out of range [10 - 8000]'],['dynaudnorm=g=2','dynaudnorm g 2 is out of range [3 - 301]'],
    ['dynaudnorm=p=-0.1','dynaudnorm p -0.1 is out of range [0 - 1]'],['dynaudnorm=m=0.9','dynaudnorm m 0.9 is out of range [1 - 100]'],['dynaudnorm=s=31','dynaudnorm s 31 is out of range [0 - 30]'],['dynaudnorm=o=2','dynaudnorm o 2 is out of range [0 - 1]'],
    ['dynaudnorm=p=1e-1','Unsupported dynaudnorm p value: 1e-1'],['dynaudnorm=f=0x20','Unsupported dynaudnorm f value: 0x20'],['dynaudnorm=n=2','Unsupported dynaudnorm n value: 2'],['dynaudnorm=c=auto','Unsupported dynaudnorm c value: auto'],
    ['dynaudnorm=h=0x3','Unsupported dynaudnorm channels value: 0x3'],['dynaudnorm=h=FL|FR','Unsupported dynaudnorm channels value: FL|FR'],['dynaudnorm=h=USR3','Unsupported dynaudnorm channels value: USR3'],
    ['dynaudnorm=curve=p','dynaudnorm curve expressions are not implemented'],['dynaudnorm=v=1','dynaudnorm curve expressions are not implemented'],['dynaudnorm=expr=1','Unsupported dynaudnorm option: expr'],
    ['dynaudnorm=enable=1','dynaudnorm timeline enable is not implemented'],['dynaudnorm=f=100::g=5','Unsupported dynaudnorm option: '],['dynaudnorm=f=100:200','Unsupported dynaudnorm option: 200'],['dynaudnorm=foo=1','Unsupported dynaudnorm option: foo'],['dynaudnormx','Unsupported audio filter: dynaudnormx'],
  ];
  for(const [text,message]of refusals){expect(()=>parse(text),text).toThrow(AudioFilterError);expect(()=>parse(text),text).toThrow(message);}
});
it('negotiates pinned dblp, plans sample_advance packets and reserves the frame queue, window and gain histories',()=>{
  for(const format of ['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp'] as AudioSampleFormat[])for(const output of ['u8','s16','s32','flt','dbl'] as AudioSampleFormat[])
    expect(compileAudioFilterChain('dynaudnorm',{outputSampleFormat:output}).negotiatedSampleFormats(format),`${format}->${output}`).toEqual(['dblp']);
  const chain=compileAudioFilterChain('dynaudnorm=f=100:g=15');
  expect(chain.capabilities[0]).toMatchObject({generatesOutput:false,reframes:true,allocatesFrames:true,rateConversion:false,timeSelection:false,flacInput:false,stateless:false});
  expect(chain.nativeFrames).toBe(false);expect(()=>chain.rateBoundary('s16',44100,48000)).toThrow('dynaudnorm with sample rate conversion is not implemented');
  expect([dynaudnormFrameLength({frameLength:500},44100),dynaudnormFrameLength({frameLength:100},44100),dynaudnormFrameLength({frameLength:10},8001),dynaudnormFrameLength({frameLength:33},48000)]).toEqual([22050,4410,80,1584]);
  expect(dynaudnormSampleAdvance({frameLength:100,overlap:0.25},44100)).toBe(3308);expect(dynaudnormSampleAdvance({frameLength:10,overlap:1},8000)).toBe(1);
  expect(chain.planSamples(10000n,44100,{channels:2}).samples).toBe(10000n);
  expect(chain.packetSections(10000n,2048n,44100,true,2)).toEqual([{samples:10000n,span:4410n}]);
  expect(chain.outputPacketSamples(2048n,44100)).toBe(4410n);expect(compileAudioFilterChain('asetrate=22050,dynaudnorm=f=100').outputPacketSamples(2048n,44100)).toBe(2206n);
  expect(chain.requiredBufferSamples(10000n,44100,{channels:2})).toEqual([4410]);
  const [entry]=chain.plannedReservations({sampleRate:44100,channels:2,sampleFormat:'s16'},{samples:10000n,channels:2,configuredInput:true});
  expect(entry!.reservation).toEqual({frames:1,buffers:[{samples:4410,copies:16},{samples:8820,copies:1}],stateBytes:2n*4n*302n*8n});
  // Known layouts pass; a container layout name outside the channel_layout tables is refused.
  for(const [channels,channelLayout]of [[1,'mono'],[2,'stereo'],[6,'unspecified'],[3,'3 channels'],[2,'2 channels (FL+FC)'],[3,'3.0(back)']] as const)expect(()=>chain.validateInputFormat({sampleRate:8000,channels,channelLayout})).not.toThrow();
  expect(()=>chain.validateInputFormat({sampleRate:8000,channels:2,channelLayout:'weird'})).toThrow('Unsupported channel layout: weird');
  expect(()=>compileFlacTransform(parseArgv(['-i','/in.flac','-af','dynaudnorm','/out.pcm']),{format:'s16le',codec:'pcm_s16le'})).toThrow(/^FLAC input to dynaudnorm requires additional Native evidence$/);
});
it('computes the Gaussian weights of init_gaussian_filter',()=>{
  for(const size of [3,15,31,301]){
    const weights=dynaudnormWeights(size),sigma=(((size/2)-1)/3)+(1/3);
    expect(weights.length).toBe(size);
    for(let i=0;i<size;i++)expect(weights[i]).toBe(weights[size-1-i]);
    expect(Math.abs(weights.reduce((sum,value)=>sum+value,0)-1)).toBeLessThan(1e-15);
    expect(weights[size>>1]!/weights[0]!).toBeCloseTo(Math.exp(((size>>1)**2)/(2*sigma*sigma)),6);
  }
});
it('matches the independent restatement bit for bit for every option path, and is invariant to input frame splits',async()=>{
  const rate=8000,total=7000;
  const cases:[string,Partial<typeof defaults>][]=[
    ['dynaudnorm=f=100:g=5',{f:100,g:5}],['dynaudnorm=f=50:g=9:b=1',{f:50,g:9,b:true}],['dynaudnorm=f=60:g=7:n=0:r=0.2',{f:60,g:7,n:false,r:0.2}],
    ['dynaudnorm=f=40:g=3:c=1:s=3',{f:40,g:3,c:true,s:3}],['dynaudnorm=f=40:g=11:c=1:s=2:n=0:t=0.3',{f:40,g:11,c:true,s:2,n:false,t:0.3}],
    ['dynaudnorm=f=30:g=21:o=0.5:p=0.5:m=3',{f:30,g:21,overlap:0.5,p:0.5,m:3}],['dynaudnorm=f=25:g=31:o=0.9:b=1:c=1:r=0.1',{f:25,g:31,overlap:0.9,b:true,c:true,r:0.1}],['dynaudnorm=f=100:g=5:p=0',{f:100,g:5,p:0}],
  ];
  for(const [text,options]of cases)for(const count of [1,2]){
    const channels=Array.from({length:count},(_,c)=>signal(total,c));
    const expected=reference(channels.map(ch=>[...ch]),rate,{...defaults,...options,bypass:channels.map(()=>false)});
    for(const split of [[total],[1000,1000,1000,1000,1000,1000,1000],[7,993,3000,3000],[1,1,6998]]){
      let at=0;const frames=split.map(samples=>{const frame=planar(channels,at,samples,rate);at+=samples;return frame;});
      const before=frames.map(frame=>frame.planes.map(plane=>plane.slice()));
      const output=await collect(compileAudioFilterChain(text).process(input(...frames),{maxFrameBytes:1<<22}));
      for(let c=0;c<count;c++)expect(read(output,c),`${text} ${count} ${split.join('+')} channel ${c}`).toEqual(expected[c]);
      expect(frames.map(frame=>frame.planes),`${text} input untouched`).toEqual(before);
      const advance=dynaudnormSampleAdvance(parse(text),rate);
      expect(output.map(frame=>frame.samples)).toEqual(Array.from({length:Math.ceil(total/advance)},(_,i)=>Math.min(advance,total-i*advance)));
      expect(output.map(frame=>frame.pts?.value)).toEqual(output.map((_,i)=>BigInt(i*advance)));
    }
  }
  // A bypassed channel (channels=FL on stereo) keeps its (DC-corrected) samples.
  const channels=[signal(total,0),signal(total,1)],expected=reference(channels.map(ch=>[...ch]),rate,{...defaults,f:50,g:5,c:true,bypass:[false,true]});
  const output=await collect(compileAudioFilterChain('dynaudnorm=f=50:g=5:c=1:h=FL').process(input(planar(channels,0,total,rate)),{maxFrameBytes:1<<22}));
  expect(read(output,0)).toEqual(expected[0]);expect(read(output,1)).toEqual(expected[1]);expect(read(output,1)).toEqual(channels[1]);
});
it('converts packed integer input, handles empty input, and refuses unstable formats, non-finite samples, budgets and cancellation',async()=>{
  const s16:AudioFrameData={sampleRate:8000,channels:1,channelLayout:'mono',sampleFormat:'s16',samples:3,planes:[new Uint8Array(new Int16Array([16384,-16384,0]).buffer)],pts:{value:0n,timeBase:{num:1n,den:8000n}}};
  const [converted]=await collect(compileAudioFilterChain('dynaudnorm=f=10').process(input(s16),{maxFrameBytes:1<<20}));
  expect(converted).toMatchObject({sampleFormat:'dblp',samples:3});
  expect(await collect(compileAudioFilterChain('dynaudnorm').process(input(),{maxFrameBytes:1<<20,inputFormat:{sampleRate:8000,channels:1,channelLayout:'mono',sampleFormat:'s16',pts:null}}))).toEqual([]);
  await expect(collect(compileAudioFilterChain('dynaudnorm').process(input(),{maxFrameBytes:1<<20}))).rejects.toThrow('dynaudnorm constraints require a configured empty input format');
  const stereo=planar([signal(100,0),signal(100,1)],0,100),mono=planar([signal(100,0)],100,100);
  await expect(collect(compileAudioFilterChain('dynaudnorm=f=10').process(input(stereo,mono),{maxFrameBytes:1<<20}))).rejects.toThrow('Reframing requires stable format and contiguous timestamps');
  const nan=planar([[Number.NaN,0,0]],0,3);
  await expect(collect(compileAudioFilterChain('dynaudnorm=f=10').process(input(nan),{maxFrameBytes:1<<20}))).rejects.toThrow('Non-finite dynaudnorm input is not yet supported');
  await expect(collect(compileAudioFilterChain('dynaudnorm').process(input(planar([signal(100,0)],0,100,44100)),{maxFrameBytes:1<<16}))).rejects.toThrow(/exceeds allocation limit/);
  const controller=new AbortController();controller.abort(new Error('stop'));
  await expect(collect(compileAudioFilterChain('dynaudnorm=f=10').process(input(stereo),{maxFrameBytes:1<<20,signal:controller.signal}))).rejects.toThrow('stop');
});
