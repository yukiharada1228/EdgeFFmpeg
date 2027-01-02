import {expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {AudioFilterError,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {adeclick,adeclip,declickGeometry,dotProduct} from '../../packages/avfilter/src/audio/adeclick.js';
import type {AudioDeclickStep} from '../../packages/avfilter/src/audio/adeclick.js';
import {DoubleRdft,declickWindow} from '../../packages/avfilter/src/audio/declick-window.js';
import {fma as finiteFma} from '../../packages/avfilter/src/audio/normalizer-math.js';
/** normalizer-math's exact fma takes finite operands; IEEE a*b+c agrees with a fused result once an operand is not finite. */
const fma=(a:number,b:number,c:number)=>Number.isFinite(a)&&Number.isFinite(b)&&Number.isFinite(c)?finiteFma(a,b,c):a*b+c;
async function* input(...frames:AudioFrameData[]){yield*frames;}
async function collect(frames:AsyncIterable<AudioFrameData>){const result:AudioFrameData[]=[];for await(const value of frames)result.push(value);return result;}
const options={maxFrameBytes:1<<26,maxStateBytes:1<<26};
/** Clicks on two tones: sparse impulses, a short burst and a clipped stretch. */
function damaged(length:number,channel:number):number[] {
  let seed=0x1234567+channel;const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
  return Array.from({length},(_,i)=>{
    let value=0.4*Math.sin(i*(0.043+channel*0.017))+0.2*Math.sin(i*0.21+channel);
    if(random()<0.004)value+=(random()<0.5?-0.7:0.7);
    if(i%1500>=700&&i%1500<704)value=0.9;
    return Math.max(-0.75,Math.min(0.75,value));
  });
}
function planar(channels:number[][],offset:number,samples:number,rate:number):AudioFrameData {
  return {sampleRate:rate,channels:channels.length,channelLayout:channels.length===1?'mono':'stereo',sampleFormat:'dblp',samples,
    planes:channels.map(values=>{const plane=new Uint8Array(samples*8),view=new DataView(plane.buffer);for(let n=0;n<samples;n++)view.setFloat64(n*8,values[offset+n]!,true);return plane;}),pts:{value:BigInt(offset),timeBase:{num:1n,den:BigInt(rate)}}};
}
const read=(frames:AudioFrameData[],channel:number)=>frames.flatMap(frame=>{const plane=frame.planes[channel]!,view=new DataView(plane.buffer,plane.byteOffset,plane.byteLength);return Array.from({length:frame.samples},(_,n)=>view.getFloat64(n*8,true));});
/** Splits the channels into frames of the given sizes (cycling) and runs the descriptor's stream. */
async function run(step:AudioDeclickStep,source:number[][],rate:number,sizes:number[]):Promise<AudioFrameData[]> {
  const frames:AudioFrameData[]=[];let offset=0,k=0;
  while(offset<source[0]!.length){const size=Math.min(sizes[k++%sizes.length]!,source[0]!.length-offset);frames.push(planar(source,offset,size,rate));offset+=size;}
  const descriptor=step.name==='adeclick'?adeclick:adeclip;
  return collect(descriptor.stream!(step,input(...frames),options,undefined,()=>'dblp'));
}
/**
 * Independent restatement of af_adeclick.c over whole channels: the FIFO is a flat array (overlap_skip zeros, then the input) read at
 * k*hop_size; s->in, s->enabled and s->buffer are explicit persistent arrays with the C peek/staging rules; autoregression,
 * both detectors, the dense LDL^T factorization and both substitutions follow the C loops with af_adeclick.o's contractions. Only the
 * window table and the fused multiply-add (normalizer-math's own implementation) come from elsewhere.
 */
function reference(step:AudioDeclickStep,source:number[][],rate:number):{out:number[][];sizes:number[]} {
  const W=Math.trunc(Math.max(100,rate*step.window/1000)),ar=Math.trunc(Math.max(W*step.arorder/100,1)),burst=Math.trunc(W*step.burst/1000);
  const hop=Math.trunc(Math.max(1,W*(1-step.overlap/100))),skip=step.method===1?Math.trunc((W-hop)/2):0,win=declickWindow(W,hop),N=source[0]!.length;
  const dot=(start:number,count:number,term:(t:number)=>[number,number])=>{let v=start;for(let t=0;t<count;t++){const [a,b]=term(t);v=t<(count&~7)?v+a*b:fma(a,b,v);}return v;};
  const out:number[][]=source.map(()=>[]),sizes:number[]=[];
  const inBuf=source.map(()=>new Float64Array(W)),buffers=source.map(()=>new Float64Array(2*W)),enabled=new Float64Array(W);
  const streams=source.map(channel=>[...new Array(skip).fill(0),...channel]);
  // Consumes: window_size frames, then the remainder at EOF, each staging 1s into s->enabled.
  for(let consumed=0;consumed<N;consumed+=W)enabled.fill(1,0,Math.min(W,N-consumed));
  let pos=0,efifo=N;
  const windowAt=(ch:number)=>{
    const src=inBuf[ch]!,stream=streams[ch]!,available=Math.min(W,stream.length-pos);
    for(let i=0;i<available;i++)src[i]=stream[pos+i]!;
    // autoregression
    const r=new Float64Array(ar+1),k=new Float64Array(ar+1),a=new Float64Array(ar);
    for(let i=0;i<=ar;i++)r[i]=dot(0,W-i,t=>[src[i+t]!,src[t]!])*(1/W);
    k[0]=a[0]=-r[1]!/r[0]!;let alpha=r[0]!*fma(-k[0]!,k[0]!,1);
    for(let i=1;i<ar;i++){
      let eps=dot(0,i,j=>[a[j]!,r[i-j]!]);eps+=r[i+1]!;
      k[i]=-eps/alpha;alpha=alpha*fma(-k[i]!,k[i]!,1);
      for(let j=i-1;j>=0;j--)k[j]=fma(k[i]!,a[i-j-1]!,a[j]!);
      for(let j=0;j<=i;j++)a[j]=k[j]!;
    }
    k[0]=1;for(let i=1;i<=ar;i++)k[i]=a[i-1]!;
    const sigmae=Math.sqrt(alpha),dst=Float64Array.from(src);
    if(k.every(Number.isFinite)){
      const flag=new Uint8Array(W);
      if(step.name==='adeclick'){
        const det=new Float64Array(W);
        for(let i=ar;i<W;i++)det[i]=dot(0,ar+1,j=>[k[j]!,src[i-j]!]);
        for(let i=0;i<W;i++)flag[i]=Math.abs(det[i]!)>sigmae*step.threshold?1:0;
        let prev=-1;for(let i=0;i<W;i++){if(!flag[i])continue;if(prev>=0&&i>prev+1&&i<=burst+prev)for(let j=prev+1;j<i;j++)flag[j]=1;prev=i;}
      }else{
        const bins=step.histogramSize,hist=new Array(bins).fill(0);
        for(let i=0;i<W;i++)hist[Math.trunc(Math.min(Math.abs(src[i]!),1)*(bins-1))]++;
        let max=0;for(let i=bins-1;i>1;i--)if(hist[i]){if(hist[i]/Math.max(hist[i-1],1)>step.threshold)max=i/bins;break;}
        if(max>0)for(let i=0;i<W;i++)flag[i]=Math.abs(src[i]!)>=max?1:0;
      }
      const index:number[]=[];for(let i=ar;i<W-ar;i++)if(flag[i])index.push(i);
      const n=index.length;
      if(n>0){
        const aux=new Float64Array(ar+1);for(let i=0;i<=ar;i++)aux[i]=dot(0,ar+1-i,t=>[k[i+t]!,k[t]!]);
        const m=new Float64Array(n*n),vec=new Float64Array(n),member=new Set(index);
        for(let i=0;i<n;i++)for(let j=0;j<n;j++){const d=Math.abs(index[j]!-index[i]!);m[i*n+j]=d<=ar?aux[d]!:0;}
        for(let i=0;i<n;i++){let v=0;for(let j=-ar;j<=ar;j++)if(!member.has(index[i]!-j))v=fma(-src[index[i]!-j]!,aux[Math.abs(j)]!,v);vec[i]=v;}
        let ok=true;
        for(let i=0;i<n&&ok;i++){
          let v=m[i*n+i]!;for(let j=0;j<i;j++)v=fma(-(m[j*n+j]!*m[i*n+j]!),m[i*n+j]!,v);
          if(v===0){ok=false;break;}
          m[i*n+i]=v;
          for(let j=i+1;j<n;j++){let x=m[j*n+i]!;for(let q=0;q<i;q++)x=fma(-(m[q*n+q]!*m[i*n+q]!),m[j*n+q]!,x);m[j*n+i]=x/m[i*n+i]!;}
        }
        // A zero pivot: filter_channel returns before touching its output and overlap buffer.
        if(!ok)return new Float64Array(hop);
        const y=new Float64Array(n),x=new Float64Array(n);
        for(let i=0;i<n;i++)y[i]=dot(vec[i]!,i,j=>[-m[i*n+j]!,y[j]!]);
        for(let i=n-1;i>=0;i--){x[i]=y[i]!/m[i*n+i]!;for(let j=i+1;j<n;j++)x[i]=fma(-m[j*n+i]!,x[j]!,x[i]!);}
        enabled.fill(1,0,Math.min(W,efifo));
        for(let j=0;j<n;j++)if(enabled[index[j]!])dst[index[j]!]=x[j]!;
      }
    }
    const buf=buffers[ch]!,result=new Float64Array(hop);
    if(step.method===0)for(let j=0;j<W;j++)buf[j]=fma(dst[j]!,win[j]!,buf[j]!);else for(let j=0;j<hop;j++)buf[j]=dst[skip+j]!;
    for(let j=0;j<hop;j++)result[j]=buf[j]!;
    buf.copyWithin(0,hop);buf.fill(0,2*W-hop);
    return result;
  };
  const emit=(samples:number)=>{for(let ch=0;ch<source.length;ch++){const r=windowAt(ch);out[ch]!.push(...Array.from(r.subarray(0,samples)));}sizes.push(samples);pos+=hop;efifo=Math.max(0,efifo-hop);};
  while(skip+N-pos>=W)emit(hop);
  for(let left=skip+N-pos-skip;left>0;left-=hop)emit(Math.min(hop,left));
  return {out,sizes};
}
const hex=(values:Float64Array)=>createHash('sha256').update(new Uint8Array(values.buffer,values.byteOffset,values.byteLength)).digest('hex');

it('parses the adeclick and adeclip AVOptions: defaults, aliases, positionals, method constants, expressions and refusals',()=>{
  expect(adeclick.parse('adeclick')).toEqual({name:'adeclick',window:55,overlap:75,arorder:2,threshold:2,burst:2,histogramSize:1000,method:0});
  expect(adeclip.parse('adeclip')).toEqual({name:'adeclip',window:55,overlap:75,arorder:8,threshold:10,burst:2,histogramSize:1000,method:0});
  expect(adeclick.parse('adeclick=20:60:4:3:5:1')).toMatchObject({window:20,overlap:60,arorder:4,threshold:3,burst:5,method:1});
  expect(adeclip.parse('adeclip=15:50:2:4:700:1')).toMatchObject({window:15,overlap:50,arorder:2,threshold:4,histogramSize:700,method:1});
  expect(adeclick.parse('adeclick=w=10:o=95:a=25:t=100:b=10:m=save')).toMatchObject({window:10,overlap:95,arorder:25,threshold:100,burst:10,method:1});
  // `a` names arorder as a key and overlap-add as a method constant.
  expect(adeclick.parse('adeclick=a=3:m=a')).toMatchObject({arorder:3,method:0});
  expect(adeclick.parse('adeclick=method=s:window=30+5')).toMatchObject({method:1,window:35});
  expect(adeclip.parse('adeclip=hsize=1500.4:n=2000.5')).toMatchObject({histogramSize:2000});
  const refused:[string,RegExp][]=[
    ['adeclick=w=9',/Value 9\.000000 for parameter 'w' out of range \[10 - 100\]/],['adeclick=o=49.9',/out of range \[50 - 95\]/],
    ['adeclip=a=26',/out of range \[0 - 25\]/],['adeclick=t=0',/out of range \[1 - 100\]/],['adeclick=b=11',/out of range \[0 - 10\]/],
    ['adeclip=n=10000',/out of range \[100 - 9999\]/],['adeclick=m=2',/out of range \[0 - 1\]/],['adeclick=n=500',/Option not found/],
    ['adeclip=burst=1',/Option not found/],['adeclick=enable=1',/adeclick timeline enable is not implemented/],
    ['adeclip=w=20:enable=between(t\\,1\\,2)',/adeclip timeline enable is not implemented/],['adeclick=threads=2',/adeclick option threads is not implemented/],
    ['adeclickx',/Unsupported audio filter/]
  ];
  for(const [text,message]of refused){
    const parse=()=>(text.startsWith('adeclip')?adeclip:adeclick).parse(text);
    expect(parse,text).toThrow(AudioFilterError);expect(parse,text).toThrow(message);
  }
});
it('derives config_input geometry, packet spans and counts from the sample rate',()=>{
  const step=adeclick.parse('adeclick');
  expect(declickGeometry(step,44100)).toEqual({windowSize:2425,arOrder:48,burstSamples:4,hopSize:606,overlapSkip:0});
  expect(declickGeometry(adeclick.parse('adeclick=m=s'),44100)).toMatchObject({hopSize:606,overlapSkip:909});
  // The 100-sample floor, arorder 0 clamped to order 1, and a one-sample hop floor never reached (overlap <= 95%).
  expect(declickGeometry(adeclick.parse('adeclick=w=10:a=0:o=95'),8000)).toEqual({windowSize:100,arOrder:1,burstSamples:0,hopSize:5,overlapSkip:0});
  expect(declickGeometry(adeclip.parse('adeclip'),48000)).toMatchObject({windowSize:2640,arOrder:211,hopSize:660});
  expect(adeclick.packetSpan!(step,44100)).toBe(606n);
  expect(adeclick.count!(step,100000n,44100,{})).toEqual({samples:100000n,buffers:[2425],packets:{reframe:606n}});
  expect(()=>adeclick.count!(step,10n,undefined,{})).toThrow(/adeclick requires a valid sample rate/);
  expect(adeclick.formats!(step)).toEqual(['dblp']);expect(adeclip.formats!(adeclip.parse('adeclip'))).toEqual(['dblp']);
  const chain=compileAudioFilterChain('adeclick=w=20,adeclip',{outputSampleFormat:'s16'});
  expect(chain.steps.map(s=>s.name)).toEqual(['adeclick','adeclip']);
  expect(chain.outputPacketSamples(1024n,8000)).toBe(BigInt(declickGeometry(adeclip.parse('adeclip'),8000).hopSize));
});
it('builds the window table through the reference double RDFT (pinned digests) and it restates the trapezoid convolution',()=>{
  // SHA-256 of the little-endian doubles the pinned reference libavutil.a produces for config_input's window_func_lut.
  const pinned:[number,number,string][]=[
    [2425,606,'3b22e229925b4b88a0cd51c12cfd3563ab9e03da2278293797aa45e99e0c5565'],[100,25,'fc817123b6ed257b54e03fdff0ba62282deb99adedd9ec7ecce9a5fffcd18082'],
    [19200,960,'f0ea55c82148b0ab9e041e40485ce3e34be8b615634b127ba4a15f06d131b9f9'],[1210,605,'ebb38c0868b29d32e46fb54efda05e4c6058eb31c5a3e21f767ae7968c2bd3bf'],
    [4410,1102,'8f5d503006809b873be4b86d5a82181b578e0148ff826e7d2113a5c6a7a5d40f']
  ];
  for(const [w,h,digest]of pinned)expect(hex(declickWindow(w,h)),`${w}/${h}`).toBe(digest);
  // Naive linear convolution of the two rectangles (no wrap-around below tx_size), scaled by 1/(w-h).
  for(const [w,h]of [[2425,606],[330,82],[777,300]] as const){
    const lut=declickWindow(w,h);
    for(let n=0;n<w;n++){const overlap=Math.max(0,Math.min(n,w-h-1)-Math.max(0,n-h+1)+1);expect(Math.abs(lut[n]!-overlap/(w-h)),`${w}/${h}/${n}`).toBeLessThan(1e-12);}
  }
  // The RDFT pair inverts exactly enough to recover a real signal.
  const forward=new DoubleRdft(64,false,1),inverse=new DoubleRdft(64,true,1/64),signal=Float64Array.from({length:66},(_,i)=>i<64?Math.sin(i*0.7)+i/50:0);
  const spectrum=new Float64Array(66),back=new Float64Array(66);forward.forward(spectrum,signal);inverse.backward(back,spectrum);
  for(let i=0;i<64;i++)expect(Math.abs(back[i]!-signal[i]!)).toBeLessThan(1e-13);
  expect(()=>new DoubleRdft(96,false,1)).toThrow(RangeError);
});
it('evaluates reductions like af_adeclick.o: an unfused in-order prefix of count&~7 products, then fused terms',()=>{
  const x=Float64Array.from({length:11},(_,i)=>1+i*2**-30),y=Float64Array.from({length:11},(_,i)=>1-i*2**-29);
  let expected=0;for(let t=0;t<11;t++)expected=t<8?expected+x[t]!*y[t]!:fma(x[t]!,y[t]!,expected);
  expect(dotProduct(0,x,0,1,y,0,1,11)).toBe(expected);
  let reversed=0.5;for(let t=0;t<5;t++)reversed=fma(x[t]!,y[10-t]!,reversed);
  expect(dotProduct(0.5,x,0,1,y,10,-1,5)).toBe(reversed);
});
it('matches the independent restatement bit for bit on every path: both detectors, both methods, odd frame sizes, short and window-sized input',async()=>{
  const rate=8000,cases:[string,number,number,number[]][]=[
    ['adeclick',2,9000,[1000]],['adeclick=m=s',2,9000,[333,4096]],['adeclick=w=20:o=50:a=5:t=1.5:b=6',1,7000,[1]],
    ['adeclick=w=100:o=95:a=25:t=3:m=save',1,6000,[2048]],['adeclick=t=1',2,300,[77]],['adeclick=m=s:t=1',1,440,[440]],['adeclick=a=0:t=1',1,881,[5000]],
    ['adeclip',2,9000,[1024]],['adeclip=m=s:n=100:t=1.2',1,8000,[999]],['adeclip=w=20:a=0:t=1',1,160,[160]],['adeclip=t=1:n=100',2,1,[1]]
  ];
  for(const [text,channels,length,sizes]of cases){
    const step=(text.startsWith('adeclip')?adeclip:adeclick).parse(text),source=Array.from({length:channels},(_,c)=>damaged(length,c));
    const frames=await run(step,source,rate,sizes),expected=reference(step,source,rate);
    expect(frames.map(frame=>frame.samples),text).toEqual(expected.sizes);
    for(let c=0;c<channels;c++)expect(read(frames,c),`${text} channel ${c}`).toEqual(expected.out[c]);
    const hop=declickGeometry(step,rate).hopSize;
    expect(frames.map(frame=>frame.pts?.value),text).toEqual(expected.sizes.map((_,k)=>BigInt(k*hop)));
    expect(frames.every(frame=>frame.sampleFormat==='dblp'&&frame.sampleRate===rate),text).toBe(true);
  }
  // The restatement actually repairs: at least one impulse differs from the input after the default filter.
  const source=[damaged(9000,0)],frames=await run(adeclick.parse('adeclick'),source,rate,[1000]);
  expect(read(frames,0).some((value,i)=>Math.abs(value-source[0]![i]!)>0.3)).toBe(true);
  expect(await run(adeclick.parse('adeclick'),[[]],rate,[1])).toEqual([]);
});
it('rejects unstable formats, non-finite samples, oversized windows and cancellation explicitly',async()=>{
  const step=adeclick.parse('adeclick'),source=[damaged(2000,0)];
  const a=planar(source,0,1000,8000),b={...planar(source,1000,1000,8000),sampleRate:16000};
  await expect(collect(adeclick.stream!(step,input(a,b),options,undefined,()=>'dblp'))).rejects.toThrow(/Reframing requires stable format|adeclick requires a stable input format/);
  const bad=[damaged(1000,0)];bad[0]![10]=Number.NaN;
  await expect(collect(adeclick.stream!(step,input(planar(bad,0,1000,8000)),options,undefined,()=>'dblp'))).rejects.toThrow(/Non-finite adeclick input is not yet supported/);
  await expect(collect(adeclick.stream!(adeclick.parse('adeclick=w=100'),input(planar(source,0,1000,8000)),{maxFrameBytes:10000},undefined,()=>'dblp'))).rejects.toThrow(/adeclick window buffers exceed the allocation limit/);
  await expect(collect(adeclick.stream!(step,input(planar(source,0,1000,8000)),options,undefined,()=>'fltp'))).rejects.toThrow(/adeclick cannot run in fltp/);
  const controller=new AbortController();controller.abort();
  await expect(collect(adeclick.stream!(step,input(planar(source,0,1000,8000)),{...options,signal:controller.signal},undefined,()=>'dblp'))).rejects.toThrow();
  expect(adeclick.reserve!(step,{sampleRate:44100,channels:2,sampleFormat:'dblp'})).toMatchObject({frames:1,buffers:[{samples:2425,copies:3}]});
});
