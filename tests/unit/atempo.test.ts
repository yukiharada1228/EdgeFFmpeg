import {describe,expect,it} from 'vitest';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import {atempo,atempoFormats,atempoWindow,parseAudioTempo,tempoAudio} from '../../packages/avfilter/src/audio/atempo.js';
import {FloatRdft} from '../../packages/avfilter/src/audio/atempo-rdft.js';
// atempo (packages/avfilter/src/audio/atempo.ts): option parsing, the frame and timestamp schedule of filter_frame/request_frame, and the
// WSOLA engine against an independent restatement of af_atempo.c in double precision over the whole input.
async function collect(iterable:AsyncIterable<AudioFrameData>){const frames:AudioFrameData[]=[];for await(const frame of iterable)frames.push(frame);return frames;}
function floatFrames(samples:Float32Array,rate:number,sizes:readonly number[],start=0n):AudioFrameData[]{
  const frames:AudioFrameData[]=[];let at=0,k=0;
  while(at<samples.length){const count=Math.min(sizes[k++%sizes.length]!,samples.length-at),part=samples.slice(at,at+count);frames.push({sampleRate:rate,channels:1,channelLayout:'mono',sampleFormat:'flt',samples:count,planes:[new Uint8Array(part.buffer)],pts:{value:start+BigInt(at),timeBase:{num:1n,den:BigInt(rate)}}});at+=count;}
  return frames;
}
async function* from(frames:readonly AudioFrameData[]){for(const frame of frames)yield frame;}
const floats=(frames:readonly AudioFrameData[])=>{const out:number[]=[];for(const f of frames){const p=f.planes[0]!;out.push(...new Float32Array(p.buffer.slice(p.byteOffset,p.byteOffset+p.byteLength)));}return out;};
function signal(length:number,seed:number){let s=seed;const rnd=()=>{s=(s*1103515245+12345)>>>0;return s/4294967296;};return Float32Array.from({length},(_,i)=>0.5*Math.sin(i*2*Math.PI*440/44100)+0.25*Math.sin(i*2*Math.PI*1234/44100)+0.2*(rnd()-0.5));}
/**
 * A naive restatement of the WSOLA core: whole-input fragments with zeros outside the input, the drift, the search window, the normalised
 * metric over a directly summed circular cross-correlation (in double), and the Hann overlap-add, for every fragment whose (corrected)
 * window lies inside the input. It stops where the reference starts waiting for input that never comes (the EOF flush is not restated).
 */
function naive(x:Float32Array,rate:number,tempo:number):number[]{
  const w=atempoWindow(rate),half=w/2,hann=Float64Array.from({length:w},(_,i)=>0.5*(1-Math.cos(2*Math.PI*(i/(w-1)))));
  const at=(i:number)=>i>=0&&i<x.length?x[i]!:0;
  let prev={p0:-half,p1:-half};const out:number[]=[];
  for(;;){
    const frag={p0:prev.p0+Math.trunc(tempo*half),p1:prev.p1+half};
    if(frag.p0+w>x.length)break;
    const drift=Math.trunc((prev.p1+half)*tempo-(prev.p0+half));
    const i0=Math.min(Math.max(-drift,0),w),i1=Math.max(Math.min(w-drift,w-w/16),0);
    let best=-drift,metric=-3.4028234663852886e38;
    for(let i=i0;i<i1;i++){
      let c=0;for(let n=0;n<2*w;n++){const k=(n+i)%(2*w);c+=(k<w?at(prev.p0+k):0)*(n<w?at(frag.p0+n):0);}
      const m=c*(drift+i)*(i-i0)*(i1-i);if(m>metric){metric=m;best=i-half;}
    }
    frag.p0-=best;
    if(frag.p0+w>x.length)break;
    const start=Math.max(out.length,frag.p1);
    // The reference copies the previous fragment while frag.position[0] + i < 0, i counting from the start of the overlap.
    for(let o=start;o<prev.p1+w;o++){const ia=o-prev.p1,ib=o-frag.p1;out.push(frag.p0+(o-start)<0?at(prev.p0+ia):at(prev.p0+ia)*hann[ia]!+at(frag.p0+ib)*hann[ib]!);}
    prev=frag;
  }
  return out;
}
describe('atempo options',()=>{
  it('parses the tempo like set_string_number: default, shorthand, named, expressions, constants and surrounding whitespace',()=>{
    expect(parseAudioTempo('atempo').tempo).toBe(1);expect(parseAudioTempo('atempo=').tempo).toBe(1);
    expect(parseAudioTempo('atempo=2').tempo).toBe(2);expect(parseAudioTempo('atempo=tempo=0.5').tempo).toBe(0.5);
    expect(parseAudioTempo('atempo=1+1').tempo).toBe(2);expect(parseAudioTempo('atempo=tempo=max/50').tempo).toBe(2);expect(parseAudioTempo('atempo=min').tempo).toBe(0.5);
    expect(parseAudioTempo('atempo= 1.5 ').tempo).toBe(1.5);expect(parseAudioTempo('atempo=100').tempo).toBe(100);expect(Object.isFrozen(parseAudioTempo('atempo=3'))).toBe(true);
  });
  it('refuses out-of-range values with write_number\'s text and Native\'s option errors, and unimplemented forms',()=>{
    expect(()=>parseAudioTempo('atempo=0.4')).toThrow("Value 0.400000 for parameter 'tempo' out of range [0.5 - 100]; Error applying option 'tempo' to filter 'atempo': Result too large");
    expect(()=>parseAudioTempo('atempo=100.5')).toThrow("Value 100.500000 for parameter 'tempo' out of range [0.5 - 100]");
    expect(()=>parseAudioTempo('atempo=-1')).toThrow("Value -1.000000 for parameter 'tempo' out of range");
    for(const text of ['atempo=abc','atempo=tempo=nan','atempo=tempo='])expect(()=>parseAudioTempo(text),text).toThrow("Error applying option 'tempo' to filter 'atempo': Invalid argument");
    expect(()=>parseAudioTempo('atempo=foo=1')).toThrow("Error applying option 'foo' to filter 'atempo': Option not found");
    expect(()=>parseAudioTempo('atempo=1:2')).toThrow("No option name near '2'");
    expect(()=>parseAudioTempo('atempo=enable=1')).toThrow("Timeline ('enable' option) not supported with filter 'atempo'");
    expect(()=>parseAudioTempo('atempo=threads=2')).toThrow('atempo generic option threads is not implemented');
    expect(()=>parseAudioTempo('atempo=exp(1)')).toThrow('with function calls is not implemented');
    expect(()=>parseAudioTempo("atempo='2'")).toThrow('Quoted or escaped atempo options are not implemented');
    expect(()=>parseAudioTempo('atempox=2')).toThrow('Unsupported audio filter: atempox=2');
  });
  it('sizes the window like yae_reset: sample_rate / 24 raised to a power of two',()=>{
    expect([8000,11025,16000,22050,44100,48000,96000,192000,700].map(atempoWindow)).toEqual([512,512,1024,1024,2048,2048,4096,8192,32]);
  });
});
describe('atempo chain step',()=>{
  it('registers as a clocked, retimed, content-timed step with the interleaved native list',()=>{
    const chain=compileAudioFilterChain('atempo=2,atempo=0.5',{outputSampleFormat:'s16'});
    expect(chain.clocked).toBe(true);expect(chain.retimes).toBe(true);expect(chain.contentTiming).toBe(true);expect(chain.retimingStep).toBe('atempo');
    expect(atempo.formats!(parseAudioTempo('atempo'))).toEqual(atempoFormats);expect(atempoFormats).toEqual(['u8','s16','s32','flt','dbl']);
    expect(chain.negotiatedSampleFormats('s16')).toEqual(['s16','s16']);expect(chain.negotiatedSampleFormats('s16p')).toEqual(['s16','s16']);
    expect(()=>compileAudioFilterChain('atempo=2,apad=pad_len=10',{outputSampleFormat:'s16'})).toThrow('atempo with the apad filter is not implemented');
    expect(()=>chain.validateInputFormat({sampleRate:700,channels:1,channelLayout:'mono'})).toThrow('atempo at 700 Hz (a 32-sample window outside the verified 64 to 16384) is not implemented');
  });
  it('reserves the ring, both fragments and the float workspace at the working stride',()=>{
    const reservation=atempo.reserve!(parseAudioTempo('atempo=2'),{sampleRate:44100,channels:2,sampleFormat:'s16'})!;
    expect(reservation.frames).toBe(2);
    expect(reservation.buffers.map(buffer=>buffer.samples)).toEqual([6144,2048,2048,4098,4098,4098,4098,4098,4096,2048,4112,4096]);
  });
});
describe('atempo frame schedule',()=>{
  it('asks round(n_in / tempo) samples per input frame, carries a partly filled frame over, then flushes in ring-sized frames on the first timestamp',async()=>{
    const x=signal(44100,3),sizes=[4096,1000,333],frames=await collect(tempoAudio(parseAudioTempo('atempo=1.25'),from(floatFrames(x,44100,sizes,7000n)),{}));
    let pts=7000n;
    for(const frame of frames){expect(frame.pts!.value).toBe(pts);pts+=BigInt(frame.samples);}
    // Every frame before the flush has a size that some input frame asked for; the flush ends with at most a ring of samples.
    const asked=new Set(sizes.map(n=>Math.trunc(0.5+n/1.25)));
    expect(frames.slice(0,-2).every(frame=>asked.has(frame.samples))).toBe(true);
    expect(frames.at(-1)!.samples).toBeLessThanOrEqual(3*2048);
    expect(Math.abs(floats(frames).length-44100/1.25)).toBeLessThan(2048);
  });
  it('emits nothing for an input shorter than half a window, like Native',async()=>{
    expect(await collect(tempoAudio(parseAudioTempo('atempo'),from(floatFrames(signal(1000,1),44100,[1000])),{}))).toEqual([]);
    expect(await collect(tempoAudio(parseAudioTempo('atempo'),from([]),{}))).toEqual([]);
  });
  it('fails like Native where an input frame asks for a zero-sample output frame',async()=>{
    // 20 samples at tempo 100 ask for (int)(0.5 + 0.2) = 0 samples: ff_get_audio_buffer fails with ENOMEM.
    await expect(collect(tempoAudio(parseAudioTempo('atempo=100'),from(floatFrames(signal(20,1),44100,[20])),{}))).rejects.toThrow('ff_get_audio_buffer of zero samples (ENOMEM)');
  });
  it('refuses state beyond maxStateBytes, missing timestamps and other time bases',async()=>{
    const frames=floatFrames(signal(4096,1),44100,[4096]);
    await expect(collect(tempoAudio(parseAudioTempo('atempo=2'),from(frames),{maxStateBytes:1000}))).rejects.toThrow('exceeds the 1000-byte state budget');
    await expect(collect(tempoAudio(parseAudioTempo('atempo=2'),from([{...frames[0]!,pts:null}]),{}))).rejects.toThrow('without timestamps');
    await expect(collect(tempoAudio(parseAudioTempo('atempo=2'),from([{...frames[0]!,pts:{value:0n,timeBase:{num:1n,den:1000n}}}]),{}))).rejects.toThrow('time base other than 1/sample_rate');
  });
});
describe('atempo engine against a naive restatement',()=>{
  it('computes the RDFT cross-correlation as 2 * window times the circular correlation',()=>{
    const w=64,a=new Float32Array(2*w),b=new Float32Array(2*w);
    for(let i=0;i<w;i++){a[i]=Math.sin(i*0.7)+Math.cos(i*0.13);b[i]=Math.sin(i*0.3)-0.2*i/w;}
    const forward=new FloatRdft(w,false),inverse=new FloatRdft(w,true),A=new Float32Array(2*w+2),B=new Float32Array(2*w+2),C=new Float32Array(2*w+2),c=new Float32Array(2*w);
    forward.forward(A,a);forward.forward(B,b);
    for(let k=0;k<=w;k++){C[2*k]=A[2*k]!*B[2*k]!+A[2*k+1]!*B[2*k+1]!;C[2*k+1]=A[2*k+1]!*B[2*k]!-A[2*k]!*B[2*k+1]!;}
    inverse.backward(c,C);
    for(let i=0;i<2*w;i++){let s=0;for(let k=0;k<2*w;k++)s+=a[(k+i)%(2*w)]!*b[k]!;expect(Math.abs(c[i]!-2*w*s),String(i)).toBeLessThan(1e-3);}
  });
  it.each([[0.5,1],[0.8,2],[1.25,3],[2,4],[3,5]])('produces the restated WSOLA output at tempo %s (seed %i) before the flush',async(tempo,seed)=>{
    const x=signal(22050,seed),expected=naive(x,22050,tempo);
    const actual=floats(await collect(tempoAudio(parseAudioTempo(`atempo=${tempo}`),from(floatFrames(x,22050,[4096])),{})));
    expect(expected.length).toBeGreaterThan(4000);expect(actual.length).toBeGreaterThanOrEqual(expected.length);
    let worst=0;for(let i=0;i<expected.length;i++)worst=Math.max(worst,Math.abs(actual[i]!-expected[i]!));
    expect(worst).toBeLessThan(1e-5);
  });
});
