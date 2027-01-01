import {expect,it} from 'vitest';
import {AudioFilterError,audioFilterCapabilities,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {SwrContext,SwrError,avReduce,besselI0,fma32,fma64,fusedMultiplyAdd,swrDitherScale,swrFilterBankBytes,swrFilterGeometry,swrInternalFormat} from '@edge-ffmpeg/swresample';
import type {SwrConfig,SwrSampleFormat} from '@edge-ffmpeg/swresample';
import {aresampleReservation,resampledAudioSamples} from '../../packages/avfilter/src/audio/aresample.js';
import type {AudioResampleStep} from '../../packages/avfilter/src/audio/aresample.js';
const step=(text:string)=>compileAudioFilterChain(text).steps[0] as unknown as AudioResampleStep;
const refuse=(text:string,message:string|RegExp)=>{expect(()=>compileAudioFilterChain(text),text).toThrow(AudioFilterError);expect(()=>compileAudioFilterChain(text),text).toThrow(message);};
let seed=0x13579bd;const random=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed/2**32;};
const defaults={name:'aresample',sampleRate:0,outSampleRate:0,outSampleFormat:null,outLayout:null,filterSize:32,phaseShift:10,linearInterp:true,exactRational:true,cutoff:0,internalFormat:null,dither:'none'};
it('parses the sample_rate shorthand and the swr child options like ff_filter_opt_parse with the swresample class',()=>{
 expect(step('aresample')).toEqual(defaults);
 expect(step('aresample=22050')).toEqual({...defaults,sampleRate:22050});
 expect(step('aresample=48000:filter_size=32:phase_shift=8')).toEqual({...defaults,sampleRate:48000,phaseShift:8});
 expect(step('aresample=osf=s16:ochl=mono')).toEqual({...defaults,outSampleFormat:'s16',outLayout:'mono'});
 // Aliases share a field, so the last value wins; sample_rate keeps priority over osr in query_formats.
 expect(step('aresample=out_sample_rate=8000:osr=16000:sample_rate=22050')).toMatchObject({sampleRate:22050,outSampleRate:16000});
 expect(step('aresample=out_sample_fmt=dbl:osf=1:out_chlayout=stereo')).toMatchObject({outSampleFormat:'s16',outLayout:'stereo'});
 expect(step('aresample=osf=-1')).toMatchObject({outSampleFormat:null});
 expect(step('aresample=linear_interp=off:exact_rational=no')).toMatchObject({linearInterp:false,exactRational:false});
 expect(step('aresample=linear_interp=1:exact_rational=enabled:cutoff=.8:resample_cutoff=0.9')).toMatchObject({linearInterp:true,exactRational:true,cutoff:0.9});
 expect(step('aresample=tsf=dblp:dither_method=triangular')).toMatchObject({internalFormat:'dblp',dither:'triangular'});
 expect(step('aresample=internal_sample_fmt=s16p:dither_method=1')).toMatchObject({internalFormat:'s16p',dither:'rectangular'});
 expect(step('aresample=22050:resampler=swr:matrix_encoding=none:filter_type=kaiser:dither_method=0')).toMatchObject({sampleRate:22050,dither:'none'});
 expect(step('aresample= 44100 ')).toMatchObject({sampleRate:44100});
 expect(Object.isFrozen(step('aresample=22050'))).toBe(true);
});
it('refuses native option errors and every form this port does not implement, before any output',()=>{
 refuse('aresample=22050:16000',"No option name near '16000'");
 refuse('aresample=3000000000',"Value 3000000000 for parameter 'sample_rate' out of range [0 - 2147483647]");
 refuse('aresample=phase_shift=25',/parameter 'phase_shift' out of range \[0 - 24\]/);
 refuse('aresample=cutoff=1.5',/parameter 'cutoff' out of range/);
 refuse('aresample=osf=foo','Unable to parse option value "foo" as sample format');
 refuse('aresample=resampler=soxr','Requested resampling engine is unavailable (soxr is not in the reference build)');
 refuse('aresample=enable=1',"Timeline ('enable' option) not supported with filter 'aresample'");
 for(const option of ['precision=20','cheby=1','async=1','min_comp=0.1','first_pts=0','comp_duration=1','max_soft_comp=1','min_hard_comp=1','isr=8000','ichl=mono','clev=1','rmvol=2','flags=res','dither_scale=2','kaiser_beta=9','output_sample_bits=16','threads=2'])refuse(`aresample=${option}`,/aresample option \w+ \(.*\) is not implemented/);
 refuse('aresample=ochl=5.1',"aresample output channel layout '5.1' is not implemented (mono or stereo only)");
 refuse('aresample=osf=s64',"aresample output sample format s64 is not implemented");
 refuse('aresample=tsf=s32p','aresample internal sample format s32p is not implemented (s16p, fltp or dblp)');
 refuse('aresample=dither_method=shibata','aresample dither_method shibata is not implemented (rectangular or triangular only)');
 refuse('aresample=matrix_encoding=dolby','aresample matrix_encoding dolby is not implemented (none only)');
 refuse('aresample=filter_type=cubic','aresample filter_type cubic is not implemented (kaiser only)');
 refuse('aresample=filter_size=1e2',"aresample option filter_size value '1e2' is not implemented (decimal integers only)");
 refuse("aresample='22050'",'Quoted or escaped aresample options are not implemented');
 refuse('aresample=foo=1','Unsupported aresample option: foo');
 // The one-tap nearest-sample path (filter_size 0 with a phase count of 1) is refused when the context is built.
 expect(()=>new SwrContext(config({inRate:44100,outRate:22050,filterSize:0}))).toThrow('nearest-sample');
 // Without an exact reduction resample_init fails, as Native's "Failed to initialize resampler".
 expect(()=>new SwrContext(config({inRate:44100,outRate:2147483647,phaseShift:24,exactRational:false,maxStateBytes:1}))).toThrow(SwrError);
});
function config(overrides:Partial<SwrConfig>):SwrConfig{return {inFormat:'dbl',outFormat:'dbl',inRate:44100,outRate:48000,inChannels:1,outChannels:1,inMask:4n,outMask:4n,profile:'scalar',maxStateBytes:1<<26,...overrides};}
it('emulates fused multiply-adds with one rounding, checked against the exact BigInt FMA',()=>{
 const samples:[number,number,number][]=[[1,2,3],[0.1,0.2,0.3],[1+2**-52,1-2**-53,-1],[2**-600,2**-600,2**-1100],[3,-0,0],[-0,5,-0],[1e300,1e10,-1e308]];
 for(let i=0;i<20000;i++){const e=()=>2**Math.floor(random()*80-40);samples.push([(random()-0.5)*e(),(random()-0.5)*e(),(random()-0.5)*e()]);}
 for(const [a,b,c]of samples){
  expect(Object.is(fma64(a,b,c),fusedMultiplyAdd(a,b,c,53)),`${a} ${b} ${c}`).toBe(true);
  const [fa,fb,fc]=[Math.fround(a),Math.fround(b),Math.fround(c)];
  if([fa,fb,fc].every(Number.isFinite))expect(Object.is(fma32(fa,fb,fc),fusedMultiplyAdd(fa,fb,fc,24)),`${fa} ${fb} ${fc}`).toBe(true);
 }
 // Midpoint cases where a plain double sum would double-round on the way to float.
 expect(fma32(1+2**-23,1+2**-23,-(2**-46)+2**-24)).toBe(fusedMultiplyAdd(1+2**-23,1+2**-23,-(2**-46)+2**-24,24));
});
it('evaluates av_bessel_i0, av_reduce and the resample_init geometry like their definitions',()=>{
 const series=(x:number)=>{let sum=1,term=1;for(let k=1;k<200;k++){term*=(x/2)**2/(k*k);sum+=term;}return sum;};
 for(const x of [0,1e-9,0.5,1,3.3,8.999,9,-4,15])expect(Math.abs(besselI0(x)-series(x))/series(x)).toBeLessThan(1e-14);
 expect(()=>besselI0(15.5)).toThrow('av_bessel_i0 beyond 15');
 expect(avReduce(48000n,44100n,2147483647n)).toEqual({num:160n,den:147n,exact:true});
 expect(avReduce(-6n,4n,100n)).toEqual({num:-3n,den:2n,exact:true});
 // Continued-fraction approximation when either term exceeds max: 355/113 for pi's digits.
 expect(avReduce(3141592653n,1000000000n,1000n)).toEqual({num:355n,den:113n,exact:false});
 const options={filterSize:32,phaseShift:10,exactRational:true,cutoff:0};
 // factor = min(out*0.97/in, 1); filter_length = ceil(32/factor) rounded up to even; phase_count = out/gcd when at most 1<<phase_shift.
 expect(swrFilterGeometry(options,48000,44100)).toEqual({factor:1,filterLength:32,filterAlloc:32,phaseCount:160});
 expect(swrFilterGeometry(options,22050,44100)).toEqual({factor:22050*0.97/44100,filterLength:66,filterAlloc:72,phaseCount:1});
 expect(swrFilterGeometry(options,44101,44100)).toMatchObject({filterLength:34,phaseCount:1024});
 expect(swrFilterGeometry({...options,exactRational:false,phaseShift:8},48000,44100)).toMatchObject({phaseCount:256});
 expect(swrFilterBankBytes(options,48000,44100,'fltp')).toBe(32*161*4);
 expect(swrFilterBankBytes(options,8000,44100,'dblp')).toBe(184*81*8);
 // swr_init's int_sample_fmt and swri_dither_init's scale.
 expect(['s16,s16,false','s16,s16,true','u8,s16,true','s16,flt,false','s32,s32,false','s32,s16,true','flt,s16,true','dbl,s16,true'].map(entry=>{const [a,b,r]=entry.split(',');return swrInternalFormat(a as SwrSampleFormat,b as SwrSampleFormat,r==='true',false);})).toEqual(['s16p','fltp','s16p','s16p','s32p','fltp','fltp','dblp']);
 expect([swrDitherScale('fltp','s16'),swrDitherScale('dblp','u8'),swrDitherScale('fltp','s32'),swrDitherScale('s16p','u8'),swrDitherScale('fltp','flt'),swrDitherScale('s16p','s16')]).toEqual([2**-15,2**-7,2**-31,256,0,0]);
});
/** An independent restatement of the default Kaiser-windowed sinc polyphase resampler in plain double arithmetic: output k sits at input
 * position k*in/out, taps straddle it from -center, the start mirrors around sample zero, and every phase is normalized by phase zero's sum. */
function naiveResample(x:Float64Array,inRate:number,outRate:number,count:number):Float64Array{
 let a=inRate,b=outRate;while(b){[a,b]=[b,a%b];}
 const factor=Math.min(outRate*0.97/inRate,1),minimum=Math.ceil(32/factor),taps=minimum+(minimum%2),center=Math.floor((taps-1)/2),phases=outRate/a;
 const i0=(v:number)=>{let sum=1,term=1;for(let k=1;k<200;k++){term*=(v/2)**2/(k*k);sum+=term;}return sum;};
 const h=(phase:number,tap:number)=>{const d=tap-center-phase/phases,arg=Math.PI*factor*d,w=2*d/taps;return (arg===0?1:Math.sin(arg)/arg)*i0(9*Math.sqrt(Math.max(0,1-w*w)));};
 let norm=0;for(let tap=0;tap<taps;tap++)norm+=h(0,tap);
 const out=new Float64Array(count);
 for(let k=0;k<count;k++){
  const position=k*inRate/a,start=Math.floor(position/(outRate/a)),phase=position%(outRate/a);
  let sum=0;for(let tap=0;tap<taps;tap++){const n=Math.abs(start+tap-center);sum+=x[n]!*h(phase,tap)/norm;}
  out[k]=sum;
 }
 return out;
}
function run(swr:SwrContext,input:Float64Array|Float32Array,format:SwrSampleFormat,frame:number):number[]{
 const out:number[]=[],width=format==='dbl'?8:4;
 const push=(bytes:Uint8Array|null,n:number)=>{
  const capacity=Math.trunc(n*swr.outRate/swr.inRate)+4096,o=new Uint8Array(capacity*width);
  const count=swr.convert({planes:[o],offset:0},capacity,bytes?{planes:[bytes],offset:0}:null,n),view=new DataView(o.buffer);
  for(let i=0;i<count;i++)out.push(width===8?view.getFloat64(i*8,true):view.getFloat32(i*4,true));
  return count;
 };
 for(let at=0;at<input.length;at+=frame){const n=Math.min(frame,input.length-at),bytes=new Uint8Array(input.buffer,input.byteOffset+at*width,n*width);push(bytes.slice(),n);}
 while(push(null,0)>0);
 return out;
}
it('matches the independent polyphase restatement away from the reflected tail, for double and float processing and every partition',()=>{
 const x=Float64Array.from({length:3000},(_,i)=>Math.sin(i*0.05)*0.6+(random()-0.5)*0.3);
 for(const [inRate,outRate]of [[44100,48000],[48000,44100],[44100,22050],[8000,44100],[44100,8000]] as const){
  const expected=naiveResample(x,inRate,outRate,Math.floor(2500*outRate/inRate));
  let previous:number[]|undefined;
  for(const frame of [1,7,1024,3000]){
   const got=run(new SwrContext(config({inRate,outRate})),x,'dbl',frame);
   for(let k=0;k<expected.length;k++)expect(Math.abs(got[k]!-expected[k]!),`${inRate}->${outRate} frame ${frame} sample ${k}`).toBeLessThan(1e-12);
   // Output values and counts never depend on the input partition.
   if(previous)expect(got).toEqual(previous);previous=got;
   expect(BigInt(got.length)).toBe(resampledAudioSamples({...step('aresample'),sampleRate:outRate},3000n,inRate));
  }
  const single=Float32Array.from(x),got=run(new SwrContext(config({inFormat:'flt',outFormat:'flt',inRate,outRate,profile:'aarch64'})),single,'flt',1024);
  for(let k=0;k<expected.length;k++)expect(Math.abs(got[k]!-expected[k]!)).toBeLessThan(2e-6);
 }
});
it('converts like audioconvert.c: NEON rounding on the first len & ~15 samples, C lrintf on the rest, and the integer expressions',()=>{
 const values=Float32Array.from({length:37},(_,i)=>i===0?0.5/32768:i===1?1.5/32768:i===2?-0.5/32768:i===3?2:i===4?-2:(random()-0.5)*2.2);
 const convert=(profile:'aarch64'|'scalar')=>{const out=new Uint8Array(values.length*2),swr=new SwrContext(config({inFormat:'flt',outFormat:'s16',inRate:8000,outRate:8000,profile}));expect(swr.convert({planes:[out],offset:0},values.length,{planes:[new Uint8Array(values.buffer)],offset:0},values.length)).toBe(values.length);return Array.from(new Int16Array(out.buffer));};
 const clip=(v:number)=>Math.max(-32768,Math.min(32767,v)),even=(v:number)=>{const l=Math.floor(v),f=v-l;return f<0.5?l:f>0.5?l+1:l%2?l+1:l;};
 const neon=(v:number)=>{const q=Math.max(-2147483648,Math.min(2147483647,Math.trunc(v*2147483648)));return clip(Math.floor((q+32768)/65536));};
 expect(convert('scalar')).toEqual(Array.from(values,v=>clip(even(v*32768))));
 expect(convert('aarch64')).toEqual(Array.from(values,(v,i)=>i<32?neon(v):clip(even(v*32768))));
 // Ties: NEON rounds half up (sqrshrn), lrintf to even.
 expect(convert('aarch64').slice(0,3)).toEqual([1,2,0]);expect(convert('scalar').slice(0,3)).toEqual([0,2,0]);
 // s32 to float rounds the integer to float before the 2^-31 scaling; u8/s16 expressions are exact.
 const s32=new Int32Array([2147483647,-2147483648,16777217,-3]),f=new Uint8Array(16);
 new SwrContext(config({inFormat:'s32',outFormat:'flt',inRate:8000,outRate:8000})).convert({planes:[f],offset:0},4,{planes:[new Uint8Array(s32.buffer)],offset:0},4);
 expect(Array.from(new Float32Array(f.buffer))).toEqual(Array.from(s32,v=>Math.fround(v)*2**-31));
});
it('rematrixes mono and stereo with the automatic matrices and negotiates the converter output like a native converter',()=>{
 // Stereo to mono: sqrt(1/2) gains, normalized to 0.5 for integer output or internal formats.
 const stereo=new Float64Array([0.25,-0.5,1,1]),mono=new Uint8Array(16);
 new SwrContext(config({inChannels:2,inMask:3n,outFormat:'dbl',inRate:8000,outRate:8000})).convert({planes:[mono],offset:0},2,{planes:[new Uint8Array(stereo.buffer)],offset:0},2);
 expect(Array.from(new Float64Array(mono.buffer))).toEqual([fma64(Math.SQRT1_2,0.25,Math.SQRT1_2*-0.5),fma64(Math.SQRT1_2,1,Math.SQRT1_2)]);
 const s16=new Int16Array([1000,3001,-32768,-32768]),m16=new Uint8Array(4);
 new SwrContext(config({inFormat:'s16',outFormat:'s16',inChannels:2,inMask:3n,inRate:8000,outRate:8000})).convert({planes:[m16],offset:0},2,{planes:[new Uint8Array(s16.buffer)],offset:0},2);
 expect(Array.from(new Int16Array(m16.buffer))).toEqual([(16384*1000+16384*3001+16384)>>15,-32768]);
 expect(()=>new SwrContext(config({inChannels:6,inMask:0x3fn,outChannels:2,outMask:3n}))).toThrow('Only mono and stereo rematrixing is implemented');
 // Converter negotiation: the output link merges with the encoder, later lists and osf; a later -ac is refused.
 expect(compileAudioFilterChain('aresample=22050',{outputSampleFormat:'flt'}).negotiatedSampleFormats('s16')).toEqual(['flt']);
 expect(compileAudioFilterChain('aresample=osf=s32',{outputSampleFormat:'flt'}).negotiatedSampleFormats('s16')).toEqual(['s32']);
 expect(compileAudioFilterChain('aresample,volume=0.5',{outputSampleFormat:'s16'}).negotiatedSampleFormats('s16')).toEqual(['flt','flt']);
 expect(compileAudioFilterChain('aresample=48000,aresample=44100',{outputSampleFormat:'s16'}).negotiatedSampleFormats('dbl')).toEqual(['dbl','s16']);
 // aresample rounds its own float-to-integer output, so only later conversions need the scalar profile.
 expect(compileAudioFilterChain('aresample=22050',{outputSampleFormat:'s16'}).requiresScalarRounding('flt')).toBe(false);
 expect(compileAudioFilterChain('aresample=osf=flt',{outputSampleFormat:'s16'}).requiresScalarRounding('s16')).toBe(true);
 expect(()=>compileAudioFilterChain('aresample',{outputSampleFormat:'flt',outputConversion:true}).negotiatedSampleFormats('s16')).toThrow('aresample with s16 input requires unimplemented format negotiation');
 const chain=compileAudioFilterChain('volume=0.5,aresample=16000:ochl=mono');
 expect([chain.converter,chain.outputSampleRate(44100),chain.outputLayout,chain.retimes,chain.clocked]).toEqual(['aresample',16000,{channels:1,channelLayout:'mono',mask:4n},true,true]);
 expect(compileAudioFilterChain('aresample').outputSampleRate(44100)).toBe(44100);
 expect(audioFilterCapabilities(chain.steps[1]!)).toMatchObject({stateless:false,changesRate:true,rateConversion:false,flacInput:true,allocatesFrames:true});
 // Stream steps that emit only their input's samples may sit beside aresample; generated tails may not.
 expect(()=>compileAudioFilterChain('aresample=22050,lowpass=f=3000,asetnsamples=100')).not.toThrow();
 refuse('aresample=22050,aecho','aresample with the aecho filter is not implemented');
 refuse('atrim=0:1,aresample=22050,lowpass','atrim with the lowpass filter is not implemented');
 expect(()=>compileAudioFilterChain('aresample=ochl=mono').validateInputFormat({sampleRate:8000,channels:6,channelLayout:'5.1'})).toThrow('aresample from the 5.1 layout to mono is not implemented');
});
async function* source(frames:AudioFrameData[]){for(const frame of frames)yield frame;}
it('frames output like af_aresample.c: n_in*ratio + 32 plus the delay, timestamps from swr_next_pts, 4096-sample flushes, and cancellation',async()=>{
 const frame=(samples:number,pts:bigint):AudioFrameData=>({sampleRate:44100,channels:1,channelLayout:'mono',sampleFormat:'s16',samples,planes:[new Uint8Array(samples*2).map((_,i)=>i*37)],pts:{value:pts,timeBase:{num:1n,den:44100n}}});
 const chain=compileAudioFilterChain('aresample=22050',{outputSampleFormat:'s16'}),frames:AudioFrameData[]=[];
 for await(const out of chain.process(source([frame(4096,0n),frame(4096,4096n),frame(100,8192n)]),{maxFrameBytes:1<<20,maxStateBytes:1<<24}))frames.push(out);
 // The first frame waits for half the 66 taps; every pts is ROUNDED_DIV((in_pts*22050 - delay)/44100); the flush reflects the tail.
 expect(frames.map(out=>[out.samples,out.pts!.value,out.sampleRate,out.sampleFormat])).toEqual([[2032,0n,22050,'s16'],[2048,2032n,22050,'s16'],[50,4080n,22050,'s16'],[16,4130n,22050,'s16']]);
 expect(frames.reduce((sum,out)=>sum+out.samples,0)).toBe(Number(resampledAudioSamples(step('aresample=22050'),8292n,44100)));
 // No input and no configured format: nothing. A configured empty input flushes nothing either.
 const empty:AudioFrameData[]=[];for await(const out of chain.process(source([]),{maxFrameBytes:1<<20,inputFormat:{sampleRate:44100,channels:1,channelLayout:'mono',sampleFormat:'s16',pts:null}}))empty.push(out);
 expect(empty).toEqual([]);
 const controller=new AbortController();controller.abort();
 await expect((async()=>{for await(const out of chain.process(source([frame(10,0n)]),{maxFrameBytes:1<<20,signal:controller.signal}))void out;})()).rejects.toThrow();
 await expect((async()=>{for await(const out of chain.process(source([frame(4096,0n)]),{maxFrameBytes:1000}))void out;})()).rejects.toThrow('aresample output frame exceeds allocation limit');
 // The reservation declares the filter bank and dither noise as resident state.
 expect(aresampleReservation(step('aresample=48000'),{sampleRate:44100,channels:2,sampleFormat:'s16',workingFormat:'s16'})).toEqual({frames:5,buffers:[],stateBytes:BigInt(32*161*4)});
 expect(aresampleReservation(step('aresample=dither_method=triangular'),{sampleRate:44100,channels:2,sampleFormat:'flt',workingFormat:'s16'}).stateBytes).toBe(BigInt(2*65536*2*4));
 expect(aresampleReservation(step('aresample'),{sampleRate:44100,channels:2,sampleFormat:'s16',workingFormat:'s16'}).stateBytes).toBe(0n);
});
