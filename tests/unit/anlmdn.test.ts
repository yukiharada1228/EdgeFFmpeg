import {expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {AudioFilterError,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {anlmdn,nlMeansGeometry,nlMeansWeights} from '../../packages/avfilter/src/audio/anlmdn.js';
import type {AudioNlMeansStep} from '../../packages/avfilter/src/audio/anlmdn.js';
import {fmaf} from '../../packages/avfilter/src/audio/normalizer-math.js';
async function* input(...frames:AudioFrameData[]){yield*frames;}
async function collect(frames:AsyncIterable<AudioFrameData>){const result:AudioFrameData[]=[];for await(const value of frames)result.push(value);return result;}
const options={maxFrameBytes:1<<26,maxStateBytes:1<<26};
const fr=Math.fround;
function noisy(length:number,channel:number):number[] {
  let seed=0xabcdef+channel;const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
  return Array.from({length},(_,i)=>fr(0.5*Math.sin(i*(0.05+channel*0.02))+(random()-0.5)*0.15));
}
function planar(channels:number[][],offset:number,samples:number,rate:number):AudioFrameData {
  return {sampleRate:rate,channels:channels.length,channelLayout:channels.length===1?'mono':'stereo',sampleFormat:'fltp',samples,
    planes:channels.map(values=>{const plane=new Uint8Array(samples*4),view=new DataView(plane.buffer);for(let n=0;n<samples;n++)view.setFloat32(n*4,values[offset+n]!,true);return plane;}),pts:{value:BigInt(offset),timeBase:{num:1n,den:BigInt(rate)}}};
}
const read=(frames:AudioFrameData[],channel:number)=>frames.flatMap(frame=>{const plane=frame.planes[channel]!,view=new DataView(plane.buffer,plane.byteOffset,plane.byteLength);return Array.from({length:frame.samples},(_,n)=>view.getFloat32(n*4,true));});
async function run(step:AudioNlMeansStep,source:number[][],rate:number,sizes:number[]):Promise<AudioFrameData[]> {
  const frames:AudioFrameData[]=[];let offset=0,k=0;
  while(offset<source[0]!.length){const size=Math.min(sizes[k++%sizes.length]!,source[0]!.length-offset);frames.push(planar(source,offset,size,rate));offset+=size;}
  return collect(anlmdn.stream!(step,input(...frames),options,undefined,()=>'fltp'));
}
/**
 * Independent restatement of af_anlmdn.c over whole channels: the stream is N - H zeros, the input and H zeros of padding, and
 * frame t's window is stream[t*H, t*H + N); the distance cache, the clamp, the weight lookup and the output modes follow the C loops.
 * Only the weight table (pinned separately by digest) and normalizer-math's fused multiply-add come from elsewhere.
 */
function reference(step:AudioNlMeansStep,source:number[][],rate:number,lut:Float32Array,scale:number):number[][] {
  const K=Math.floor((Number(step.patch)*rate+500000)/1000000),S=Math.floor((Number(step.research)*rate+500000)/1000000),H=2*K+1,N=H+2*(K+S);
  const sw=fr(fr(65536/(4*K+2))/fr(Math.sqrt(step.strength))),smooth=Math.min(step.smooth,fr((1<<20)/scale));
  const sq=(x:number,y:number)=>{const d=fr(x-y);return fr(d*d);};
  return source.map(channel=>{
    const stream=[...new Array(N-H).fill(0),...channel,...new Array(H).fill(0)],out:number[]=[],cache=new Float32Array(2*S);
    for(let t=0;t*H<channel.length;t++){
      const f=(k:number)=>stream[t*H+K+k]!,count=Math.min(H,channel.length-t*H);
      for(let i=S;i<H+S;i++){
        if(i===S){let v=0;for(let j=0;j<=2*S;j++){if(j===S)continue;let d=0;for(let k=-K;k<=K;k++)d=fr(d+sq(f(i+k),f(j+k)));cache[v++]=d;}}
        else for(let v=0;v<2*S;v++){const j=v<S?i-S+v:i+1+v-S;cache[v]=fr(cache[v]!+fr(sq(f(i+K),f(j+K))-sq(f(i-K-1),f(j-K-1))));}
        let P=0,Q=0;
        for(let j=0;j<2*S;j++){
          if(cache[j]!<0)cache[j]=0;
          const w=fr(cache[j]!*sw);if(w>=smooth)continue;
          const weight=lut[Math.trunc(fr(w*scale))]!;P=fmaf(weight,f(i-S+j+(j>=S?1:0)),P);Q=fr(Q+weight);
        }
        P=fr(P+f(i));Q=fr(Q+1);
        if(i-S<count)out.push(step.output===0?f(i):step.output===1?fr(P/Q):fr(f(i)-fr(P/Q)));
      }
    }
    return out;
  });
}
it('parses the anlmdn AVOptions: defaults, aliases, durations, output constants, binary32 storage and refusals',()=>{
  expect(anlmdn.parse('anlmdn')).toEqual({name:'anlmdn',strength:fr(0.00001),patch:2000n,research:6000n,output:1,smooth:11});
  expect(anlmdn.parse('anlmdn=0.002:3ms:9ms:n:20.5')).toEqual({name:'anlmdn',strength:fr(0.002),patch:3000n,research:9000n,output:2,smooth:20.5});
  expect(anlmdn.parse('anlmdn=strength=1:patch=0.004:research=0.03:output=i:smooth=7.3')).toMatchObject({strength:1,patch:4000n,research:30000n,output:0,smooth:fr(7.3)});
  expect(anlmdn.parse('anlmdn=o=o:s=10000:m=1000:p=100ms:r=300ms')).toMatchObject({output:1,strength:10000,smooth:1000,patch:100000n,research:300000n});
  expect(anlmdn.parse('anlmdn=o=2:p=1000us')).toMatchObject({output:2,patch:1000n});
  const refused:[string,RegExp][]=[
    ['anlmdn=s=0',/out of range \[1e-05 - 10000\]/],['anlmdn=p=0.5ms',/for parameter 'p' out of range \[0\.001 - 0\.1\]/],['anlmdn=r=1ms',/out of range \[0\.002 - 0\.3\]/],
    ['anlmdn=o=3',/out of range \[0 - 2\]/],['anlmdn=m=1001',/out of range \[1 - 1000\]/],['anlmdn=p=abc',/as duration/],['anlmdn=x=1',/Option not found/],
    ['anlmdn=enable=1',/anlmdn timeline enable is not implemented/],['anlmdn=s=1:enable=gt(t\\,1)',/anlmdn timeline enable is not implemented/],
    ['anlmdn=threads=2',/anlmdn option threads is not implemented/],['anlmdnx',/Unsupported audio filter/]
  ];
  for(const [text,message]of refused){expect(()=>anlmdn.parse(text),text).toThrow(AudioFilterError);expect(()=>anlmdn.parse(text),text).toThrow(message);}
});
it('derives config_filter geometry (av_rescale to nearest), packet spans and counts from the sample rate',()=>{
  const step=anlmdn.parse('anlmdn');
  expect(nlMeansGeometry(step,44100)).toEqual({K:88,S:265,H:177,N:883});
  expect(nlMeansGeometry(step,48000)).toEqual({K:96,S:288,H:193,N:961});
  // 0.0025 * 8000 = 20 exactly; 0.0015 * 22050 = 33.075 -> 33; halves round away from zero.
  expect(nlMeansGeometry(anlmdn.parse('anlmdn=p=2.5ms:r=2ms'),8000)).toEqual({K:20,S:16,H:41,N:113});
  expect(nlMeansGeometry(anlmdn.parse('anlmdn=p=1.5ms'),22050).K).toBe(33);
  expect(nlMeansGeometry(anlmdn.parse('anlmdn=p=1.25ms'),2000).K).toBe(3);
  expect(anlmdn.packetSpan!(step,44100)).toBe(177n);
  expect(anlmdn.count!(step,1000n,44100,{})).toEqual({samples:1000n,buffers:[177],packets:{reframe:177n}});
  expect(anlmdn.formats!(step)).toEqual(['fltp']);
  expect(compileAudioFilterChain('anlmdn,anlmdn=o=n',{outputSampleFormat:'flt'}).steps.map(s=>s.name)).toEqual(['anlmdn','anlmdn']);
});
it('builds the weight table with libsystem_m expf: pinned digests and agreement with exp to within one binary32 ulp',()=>{
  // SHA-256 of the 2^20 little-endian binary32 values the reference host's expf returns for expf(-i / pdiff_lut_scale).
  const pinned:[number,string][]=[[11,'b1c8953a6ef3266dc3ec871c0956648fa64713ab4f8487c4813b351889dcd5fd'],[1,'dd03beb693ad132634cd80f79af72dcfa8e4b99eb56f39487d274f85e6ecff4c'],
    [1000,'9ce41789f43bd6e2692f4f661d06017b9772a1fe1b2e9e66450dff9f3f1fd897'],[fr(7.3),'bc891b34ed4ede33bd0287b0d6d59ba2d72c7c8b3b2548891b30a99c19a5e9b3']];
  for(const [smooth,digest]of pinned){
    const {lut,scale}=nlMeansWeights(smooth);
    expect(createHash('sha256').update(new Uint8Array(lut.buffer)).digest('hex'),String(smooth)).toBe(digest);
    expect(scale).toBe(fr(fr(1/smooth)*2**20));
    for(let i=0;i<lut.length;i+=997){const exact=Math.exp(fr(-i/scale));expect(Math.abs(lut[i]!-exact),`${smooth}/${i}`).toBeLessThanOrEqual(Math.max(2**-24*exact,1e-45));}
  }
});
it('matches the independent restatement bit for bit for every output mode, strength, smooth and frame split',async()=>{
  const rate=8000,cases:[string,number,number,number[]][]=[
    ['anlmdn',2,41*20,[41]],['anlmdn=o=n:s=0.01',1,1000,[333]],['anlmdn=o=i',1,500,[7]],['anlmdn=s=1:m=1000',2,700,[4096]],
    ['anlmdn=s=10000:m=1:p=1ms:r=2ms',1,600,[50]],['anlmdn=s=0.3:p=4ms:r=10ms:m=3',2,900,[900]],['anlmdn=s=0.05',1,10,[10]]
  ];
  for(const [text,channels,length,sizes]of cases){
    const step=anlmdn.parse(text),source=Array.from({length:channels},(_,c)=>noisy(length,c)),{lut,scale}=nlMeansWeights(step.smooth);
    const frames=await run(step,source,rate,sizes),expected=reference(step,source,rate,lut,scale),H=nlMeansGeometry(step,rate).H;
    expect(frames.map(frame=>frame.samples),text).toEqual(Array.from({length:Math.ceil(length/H)},(_,t)=>Math.min(H,length-t*H)));
    expect(frames.map(frame=>frame.pts?.value),text).toEqual(frames.map((_,t)=>BigInt(t*H)));
    for(let c=0;c<channels;c++)expect(read(frames,c),`${text} channel ${c}`).toEqual(expected[c]);
  }
  // Input mode delays the input by K + S samples; the denoised output moves toward the clean tone.
  const step=anlmdn.parse('anlmdn=o=i'),source=[noisy(2000,0)],{K,S}=nlMeansGeometry(step,rate),frames=await run(step,source,rate,[100]);
  expect(read(frames,0).slice(K+S)).toEqual(source[0]!.slice(0,2000-K-S));
  expect(read(frames,0).slice(0,K+S).every(value=>value===0)).toBe(true);
  expect(await run(anlmdn.parse('anlmdn'),[[]],rate,[1])).toEqual([]);
});
it('rejects unstable formats, oversized windows, other working formats and cancellation explicitly',async()=>{
  const step=anlmdn.parse('anlmdn'),source=[noisy(400,0)];
  const a=planar(source,0,200,8000),b={...planar(source,200,200,8000),channels:2,channelLayout:'stereo',planes:[planar(source,200,200,8000).planes[0]!,planar(source,200,200,8000).planes[0]!]};
  await expect(collect(anlmdn.stream!(step,input(a,b),options,undefined,()=>'fltp'))).rejects.toThrow(/Reframing requires stable format|anlmdn requires a stable input format/);
  await expect(collect(anlmdn.stream!(anlmdn.parse('anlmdn=r=300ms:p=100ms'),input(planar(source,0,200,48000)),{maxFrameBytes:100000},undefined,()=>'fltp'))).rejects.toThrow(/anlmdn window exceeds the allocation limit/);
  await expect(collect(anlmdn.stream!(step,input(a),options,undefined,()=>'dblp'))).rejects.toThrow(/anlmdn cannot run in dblp/);
  const controller=new AbortController();controller.abort();
  await expect(collect(anlmdn.stream!(step,input(a),{...options,signal:controller.signal},undefined,()=>'fltp'))).rejects.toThrow();
  expect(anlmdn.reserve!(step,{sampleRate:44100,channels:2,sampleFormat:'fltp'})).toEqual({frames:1,buffers:[{samples:177,copies:1}],stateBytes:2n*(883n+530n)*4n+4194304n});
});
