// SPDX-License-Identifier: LGPL-2.1-or-later
// WSOLA tempo change adapted from pinned FFmpeg libavfilter/af_atempo.c (atempo_options, yae_reset, yae_downmix,
// yae_load_data, yae_load_frag, yae_advance_to_next_frag, yae_xcorr_via_rdft, yae_align, yae_adjust_position,
// yae_overlap_add, yae_apply, yae_flush, push_samples, filter_frame, request_frame), Copyright (c) 2012 Pavel Koshevoy,
// and the AV_OPT_TYPE_DOUBLE rules of libavutil/opt.c (set_string_number, write_number). See ../../NOTICE-ATEMPO.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {compileExpression,formatPrint} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {scanTrimOptions} from '../trim-options.js';
import {FloatRdft,fmaf} from './atempo-rdft.js';
import {AudioTimestampRefusal} from './asetpts.js';
import {AudioFilterError,defineAudioFilter,widths} from './descriptor.js';
export interface AudioTempoStep {readonly name:'atempo';readonly tempo:number}
const YAE_ATEMPO_MIN=0.5,YAE_ATEMPO_MAX=100;
/** The formats of af_atempo.c sample_fmts: interleaved only, because the ring buffer holds whole sample frames. */
export const atempoFormats:readonly AudioSampleFormat[]=['u8','s16','s32','flt','dbl'];
const generic=['enable','threads','thread_type','extra_hw_frames'];
const builtins=['E','PI','PHI','QP2LAMBDA'];
/** %g of a finite double for the range message (0.5, 100). */
const formatG=(value:number)=>String(Number(value.toPrecision(6)));
/**
 * set_string_number then write_number for the AV_OPT_TYPE_DOUBLE tempo: av_expr_parse_and_eval with the default/max/min/none/all
 * constants (EINVAL on a parse failure or NaN), then the range check with write_number's message. Function calls are refused: the
 * evaluator's libm is not the reference's, and the tempo reaches every fragment position.
 */
function tempoValue(text:string):number {
  const invalid=()=>new AudioFilterError("Error applying option 'tempo' to filter 'atempo': Invalid argument");
  if(text.trim()==='')throw invalid();
  if(/[A-Za-z_]\w*\s*\(/.test(text))throw new AudioFilterError(`atempo tempo expression ${JSON.stringify(text)} with function calls is not implemented`);
  let value:number;
  try{value=compileExpression(text,{numericProfile:'darwin-arm64',constants:['default','max','min','none','all']})(Float64Array.of(1,YAE_ATEMPO_MAX,YAE_ATEMPO_MIN,0,-1));}
  catch{
    if(/^\s*[A-Za-z_]\w*\s*$/.test(text)&&!builtins.includes(text.trim()))throw invalid();
    throw new AudioFilterError(`atempo tempo value ${JSON.stringify(text)} is not implemented`);
  }
  if(Number.isNaN(value))throw invalid();
  if(value<YAE_ATEMPO_MIN||value>YAE_ATEMPO_MAX)throw new AudioFilterError(`Value ${formatPrint(value).trim()} for parameter 'tempo' out of range [${formatG(YAE_ATEMPO_MIN)} - ${formatG(YAE_ATEMPO_MAX)}]; Error applying option 'tempo' to filter 'atempo': Result too large`);
  return value;
}
/** ff_filter_opt_parse with the single shorthand option tempo; generic options and the timeline are refused after Native's own errors. */
export function parseAudioTempo(text:string):AudioTempoStep {
  if(text!=='atempo'&&!text.startsWith('atempo='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  let tempo=1,refused:AudioFilterError|null=null;
  if(text!=='atempo'){
    const args=text.slice(7);
    if(/['"\\]/.test(args))throw new AudioFilterError('Quoted or escaped atempo options are not implemented');
    for(const {name,value}of scanTrimOptions(args,['tempo'],{noName:rest=>new AudioFilterError(`No option name near '${rest}'`)})){
      if(name==='tempo'){tempo=tempoValue(value);continue;}
      if(generic.includes(name)){refused??=new AudioFilterError(name==='enable'?"Timeline ('enable' option) not supported with filter 'atempo'":`atempo generic option ${name} is not implemented`);continue;}
      throw new AudioFilterError(`Error applying option '${name}' to filter 'atempo': Option not found`);
    }
  }
  if(refused)throw refused;
  return Object.freeze({name:'atempo',tempo});
}
/** yae_reset's window: sample_rate/24 raised to a power of two. */
export function atempoWindow(sampleRate:number):number {
  let window=Math.trunc(sampleRate/24);
  if(window<1)return 0;
  const pot=2**Math.floor(Math.log2(window));
  if(pot<window)window=pot*2;
  return window;
}
/** The windows whose RDFT (fft_sr_float_neon and the -cpuflags 0 C codelets) was compared with the reference: 64 to 16384 complex points. */
const minimumWindow=64,maximumWindow=16384;
/** Bytes af_atempo allocates for one window and stride: two fragments and the ring of samples, four fragment spectra, the correlation
 * buffers, the Hann window and the two RDFT contexts' tables and maps. */
export function atempoStateBytes(window:number,stride:number):{readonly samples:readonly number[];readonly floats:readonly number[]} {
  return {samples:[3*window*stride,window*stride,window*stride],floats:[...Array<number>(5).fill((window+1)*8),window*8,window*4,(8+window)*4*2,window*4*2]};
}
type Sample={read(view:DataView,at:number):number;write(view:DataView,at:number,value:number):void;readonly max:number;readonly size:number};
/** fcvtzs to a 32-bit register: truncation, saturation, NaN to 0. */
const fcvtzs=(value:number)=>Number.isNaN(value)?0:value>=2147483647?2147483647:value<=-2147483648?-2147483648:Math.trunc(value);
const sampleAccess:Readonly<Record<string,Sample>>={
  // uint8_t/int16_t stores keep the low bits of the saturated 32-bit conversion (strb, strh).
  u8:{size:1,max:127,read:(v,at)=>v.getUint8(at),write:(v,at,value)=>v.setUint8(at,fcvtzs(value)&0xff)},
  s16:{size:2,max:32767,read:(v,at)=>v.getInt16(at,true),write:(v,at,value)=>v.setInt16(at,fcvtzs(value)<<16>>16,true)},
  s32:{size:4,max:Math.fround(2147483647),read:(v,at)=>v.getInt32(at,true),write:(v,at,value)=>v.setInt32(at,fcvtzs(value),true)},
  flt:{size:4,max:1,read:(v,at)=>v.getFloat32(at,true),write:(v,at,value)=>v.setFloat32(at,value,true)},
  dbl:{size:8,max:1,read:(v,at)=>v.getFloat64(at,true),write:(v,at,value)=>v.setFloat64(at,value,true)}
};
interface Fragment {position:[number,number];readonly data:Uint8Array;readonly view:DataView;nsamples:number;readonly xdatIn:Float32Array;readonly xdat:Float32Array}
const LOAD_FRAGMENT=0,ADJUST_POSITION=1,RELOAD_FRAGMENT=2,OUTPUT_OVERLAP_ADD=3,FLUSH_OUTPUT=4;
const assertion=(what:string)=>new AudioFilterError(`atempo failed as in Native: av_assert0 in ${what} (the reference aborts)`);
/** Cursor into one packed sample buffer: the src/dst pointers of yae_apply. */
interface Cursor {readonly bytes:Uint8Array;at:number;readonly end:number}
/**
 * The ATempoContext state machine on packed samples, ported as written. Positions are int64 in C and stay exact doubles here
 * (they count samples). Float arithmetic follows af_atempo.o: (float) conversions round to nearest, the correlation products and
 * the overlap-add blend are fused multiply-adds (fmaf), the search metric is three float multiplications.
 */
export class ATempo {
  readonly window:number;readonly stride:number;readonly ring:number;
  private readonly sample:Sample;private readonly hann:Float32Array;
  private readonly buffer:Uint8Array;
  private size=0;private head=0;private tail=0;
  readonly position:[number,number]=[0,0];
  private readonly origin:[number,number]=[0,0];
  private readonly frag:[Fragment,Fragment];
  private nfrag=0;private state=LOAD_FRAGMENT;
  private readonly r2c:FloatRdft;private readonly c2r:FloatRdft;
  private readonly correlationIn:Float32Array;private readonly correlation:Float32Array;
  constructor(readonly format:AudioSampleFormat,readonly channels:number,sampleRate:number,public tempo:number,scalar=false){
    const sample=sampleAccess[format];
    if(!sample)throw new AudioFilterError(`atempo cannot work in ${format}`);
    this.sample=sample;this.stride=sample.size*channels;
    this.window=atempoWindow(sampleRate);
    if(this.window<minimumWindow||this.window>maximumWindow)throw new AudioFilterError(`atempo at ${sampleRate} Hz (a ${this.window}-sample window outside the verified 64 to 16384) is not implemented`);
    const w=this.window,fragment=():Fragment=>{const data=new Uint8Array(w*this.stride);return {position:[0,0],data,view:new DataView(data.buffer),nsamples:0,xdatIn:new Float32Array(2*(w+1)),xdat:new Float32Array(2*(w+1))};};
    this.frag=[fragment(),fragment()];
    this.r2c=new FloatRdft(w,false,scalar);this.c2r=new FloatRdft(w,true,scalar);
    this.correlationIn=new Float32Array(2*(w+1));this.correlation=new Float32Array(2*w);
    this.ring=w*3;this.buffer=new Uint8Array(this.ring*this.stride);
    this.hann=new Float32Array(w);
    for(let i=0;i<w;i++)this.hann[i]=0.5*(1-Math.cos(2*Math.PI*(i/(w-1))));
    // yae_clear: the first fragment starts half a window early, so its left half needs no normalisation.
    this.frag[0].position=[-Math.trunc(w/2),-Math.trunc(w/2)];
  }
  private curr(){return this.frag[this.nfrag%2]!;}
  private prev(){return this.frag[(this.nfrag+1)%2]!;}
  private downmix(frag:Fragment){
    const xdat=frag.xdatIn,view=frag.view,{read,size,max}=this.sample,channels=this.channels;
    xdat.fill(0);
    if(channels===1){for(let i=0,at=0;i<frag.nsamples;i++,at+=size)xdat[i]=read(view,at);return;}
    for(let i=0,at=0;i<frag.nsamples;i++){
      let best=Math.fround(read(view,at));at+=size;
      const first=Math.abs(best);let s=max>first?first:max;
      for(let c=1;c<channels;c++){
        const ti=Math.fround(read(view,at));at+=size;
        const magnitude=Math.abs(ti),si=max>magnitude?magnitude:max;
        if(s<si){s=si;best=ti;}
      }
      xdat[i]=best;
    }
  }
  private transform(frag:Fragment){this.downmix(frag);this.r2c.forward(frag.xdat,frag.xdatIn);}
  private loadData(src:Cursor,stopHere:number):boolean{
    const readSize=stopHere-this.position[0],stride=this.stride,ring=this.ring;
    if(stopHere<=this.position[0])return true;
    if(!(readSize<=ring||this.tempo>2))throw assertion('yae_load_data');
    while(this.position[0]<stopHere&&src.at<src.end){
      const srcSamples=Math.trunc((src.end-src.at)/stride);
      let nsamples=Math.min(readSize,srcSamples);
      nsamples=Math.min(nsamples,ring);
      const na=Math.min(nsamples,ring-this.tail),nb=Math.min(nsamples-na,ring);
      for(const [count,target]of [[na,-1],[nb,0]] as const){
        if(!count)continue;
        const offset=target<0?this.tail:0;
        this.buffer.set(src.bytes.subarray(src.at,src.at+count*stride),offset*stride);
        src.at+=count*stride;this.position[0]+=count;
        this.size=Math.min(this.size+count,ring);this.tail=(this.tail+count)%ring;
        this.head=this.size<ring?this.tail-this.size:this.tail;
      }
    }
    if(!(this.position[0]<=stopHere))throw assertion('yae_load_data');
    return this.position[0]===stopHere;
  }
  private loadFrag(src:Cursor|null):boolean{
    const frag=this.curr(),w=this.window,stride=this.stride;
    const stopHere=frag.position[0]+w;
    if(src&&!this.loadData(src,stopHere))return false;
    const missing=stopHere>this.position[0]?stopHere-this.position[0]:0;
    const nsamples=missing<w?w-missing:0;
    frag.nsamples=nsamples;
    const start=this.position[0]-this.size;
    const zeros=frag.position[0]<start?Math.min(start-frag.position[0],nsamples):0;
    if(zeros===nsamples)return true;
    let dst=0;
    if(frag.position[0]<start){frag.data.fill(0,0,zeros*stride);dst+=zeros*stride;}
    const na=this.head<this.tail?this.tail-this.head:this.ring-this.head;
    const nb=this.head<this.tail?0:this.tail;
    if(!(nsamples<=zeros+na+nb))throw assertion('yae_load_frag');
    const a=this.head*stride;
    const i0=frag.position[0]+zeros-start,i1=i0<na?0:i0-na;
    const n0=i0<na?Math.min(na-i0,nsamples-zeros):0,n1=nsamples-zeros-n0;
    if(n0){frag.data.set(this.buffer.subarray(a+i0*stride,a+(i0+n0)*stride),dst);dst+=n0*stride;}
    if(n1)frag.data.set(this.buffer.subarray(i1*stride,(i1+n1)*stride),dst);
    return true;
  }
  private advance(){
    const fragmentStep=this.tempo*Math.trunc(this.window/2);
    this.nfrag++;
    const prev=this.prev(),frag=this.curr();
    // (int64_t)fragment_step truncates toward zero.
    frag.position[0]=prev.position[0]+Math.trunc(fragmentStep);
    frag.position[1]=prev.position[1]+Math.trunc(this.window/2);
    frag.nsamples=0;
  }
  /** yae_align after yae_xcorr_via_rdft: xc = prev * conj(frag) with fused products, the inverse RDFT, then the windowed search. */
  private align(frag:Fragment,prev:Fragment,deltaMax:number,drift:number):number{
    const w=this.window,xa=prev.xdat,xb=frag.xdat,xc=this.correlationIn;
    for(let i=0;i<=w;i++){
      const are=xa[2*i]!,aim=xa[2*i+1]!,bre=xb[2*i]!,bim=xb[2*i+1]!;
      xc[2*i]=fmaf(bre,are,Math.fround(aim*bim));
      xc[2*i+1]=fmaf(bre,aim,-Math.fround(are*bim));
    }
    this.c2r.backward(this.correlation,xc);
    let bestOffset=-drift,bestMetric=-3.4028234663852886e38;
    const half=Math.trunc(w/2);
    let i0=Math.max(half-deltaMax-drift,0);i0=Math.min(i0,w);
    let i1=Math.min(half+deltaMax-drift,w-Math.trunc(w/16));i1=Math.max(i1,0);
    const correlation=this.correlation;
    for(let i=i0;i<i1;i++){
      const drifti=Math.fround(drift+i);
      const metric=Math.fround(correlation[i]!*Math.fround(Math.fround(drifti*Math.fround(i-i0))*Math.fround(i1-i)));
      if(metric>bestMetric){bestMetric=metric;bestOffset=i-half;}
    }
    return bestOffset;
  }
  private adjustPosition():number{
    const prev=this.prev(),frag=this.curr(),half=Math.trunc(this.window/2);
    const prevOutput=(prev.position[1]-this.origin[1]+half)*this.tempo;
    const idealOutput=prev.position[0]-this.origin[0]+half;
    const drift=fcvtzs(prevOutput-idealOutput);
    const correction=this.align(frag,prev,half,drift);
    if(correction){frag.position[0]-=correction;frag.nsamples=0;}
    return correction;
  }
  private overlapAdd(dst:Cursor):boolean{
    const prev=this.prev(),frag=this.curr(),stride=this.stride,channels=this.channels,{read,write,size}=this.sample;
    const startHere=Math.max(this.position[1],frag.position[1]);
    const stopHere=Math.min(prev.position[1]+prev.nsamples,frag.position[1]+frag.nsamples);
    const overlap=stopHere-startHere;
    const ia=startHere-prev.position[1],ib=startHere-frag.position[1];
    if(!(startHere<=stopHere&&frag.position[1]<=startHere&&overlap<=frag.nsamples))throw assertion('yae_overlap_add');
    const out=new DataView(dst.bytes.buffer,dst.bytes.byteOffset,dst.bytes.byteLength),hann=this.hann;
    let a=ia*stride,b=ib*stride;
    for(let i=0;i<overlap&&dst.at<dst.end;i++,this.position[1]++){
      const w0=hann[ia+i]!,w1=hann[ib+i]!,copy=frag.position[0]+i<0;
      for(let j=0;j<channels;j++,a+=size,b+=size,dst.at+=size){
        if(copy){dst.bytes.set(prev.data.subarray(a,a+size),dst.at);continue;}
        const t0=Math.fround(read(prev.view,a)),t1=Math.fround(read(frag.view,b));
        write(out,dst.at,fmaf(t0,w0,Math.fround(t1*w1)));
      }
    }
    return this.position[1]===stopHere;
  }
  /** yae_apply: feed the source, produce into the destination, until either runs out. */
  apply(src:Cursor,dst:Cursor){
    for(;;){
      if(this.state===LOAD_FRAGMENT){
        if(!this.loadFrag(src))break;
        this.transform(this.curr());
        if(!this.nfrag){this.advance();continue;}
        this.state=ADJUST_POSITION;
      }
      if(this.state===ADJUST_POSITION)this.state=this.adjustPosition()?RELOAD_FRAGMENT:OUTPUT_OVERLAP_ADD;
      if(this.state===RELOAD_FRAGMENT){
        if(!this.loadFrag(src))break;
        this.transform(this.curr());
        this.state=OUTPUT_OVERLAP_ADD;
      }
      if(this.state===OUTPUT_OVERLAP_ADD){
        if(!this.overlapAdd(dst))break;
        this.advance();
        this.state=LOAD_FRAGMENT;
      }
    }
  }
  /** yae_flush: true when everything is out, false when the destination is full or another fragment follows. */
  flush(dst:Cursor):boolean{
    const frag=this.curr(),stride=this.stride;
    this.state=FLUSH_OUTPUT;
    if(!this.nfrag)return true;
    if(this.position[0]===frag.position[0]+frag.nsamples&&this.position[1]===frag.position[1]+frag.nsamples)return true;
    if(frag.position[0]+frag.nsamples<this.position[0]){
      this.loadFrag(null);
      if(this.nfrag){
        this.transform(frag);
        if(this.adjustPosition())this.loadFrag(null);
      }
    }
    const overlapEnd=frag.position[1]+Math.min(Math.trunc(this.window/2),frag.nsamples);
    while(this.position[1]<overlapEnd)if(!this.overlapAdd(dst))return false;
    if(frag.position[0]+frag.nsamples<this.position[0]){this.advance();return false;}
    const startHere=Math.max(this.position[1],overlapEnd),stopHere=frag.position[1]+frag.nsamples,offset=startHere-frag.position[1];
    if(!(startHere<=stopHere&&frag.position[1]<=startHere))throw assertion('yae_flush');
    const srcSize=(stopHere-startHere)*stride,dstSize=dst.end-dst.at,nbytes=Math.min(srcSize,dstSize);
    dst.bytes.set(frag.data.subarray(offset*stride,offset*stride+nbytes),dst.at);
    dst.at+=nbytes;
    this.position[1]+=Math.trunc(nbytes/stride);
    return this.position[1]===stopHere;
  }
  /** Resident bytes: what atempoStateBytes declares. */
  get bytes(){const {samples,floats}=atempoStateBytes(this.window,this.stride);return [...samples,...floats].reduce((a,b)=>a+b,0);}
}
/**
 * filter_frame, push_samples and request_frame on the 1/sample_rate link: each input frame of n_in samples asks for output frames of
 * n_out = (int)(0.5 + n_in / tempo) samples, a partly filled output frame carries over to the next input frame, and at EOF the flush
 * completes it and continues in frames of ring = 3 * window samples. Output pts = first input pts + samples already output.
 */
export async function* tempoAudio(step:AudioTempoStep,frames:AsyncIterable<AudioFrameData>,options:{readonly signal?:AbortSignal|undefined;readonly maxStateBytes?:number|undefined;readonly maxFrameBytes?:number;readonly scalar?:boolean|undefined},negotiated:(input:AudioSampleFormat)=>AudioSampleFormat=input=>input):AsyncIterable<AudioFrameData> {
  const signal=options.signal;
  let engine:ATempo|null=null,template:AudioFrameData|null=null,startPts:bigint|null=null,samplesOut=0n;
  let dst:{bytes:Uint8Array;at:number;end:number}|null=null;
  const push=(count:number):AudioFrameData=>{
    const frame:AudioFrameData={...template!,samples:count,planes:[dst!.bytes.subarray(0,count*engine!.stride)],pts:{value:startPts!+samplesOut,timeBase:{num:1n,den:BigInt(template!.sampleRate)}}};
    dst=null;samplesOut+=BigInt(count);
    return frame;
  };
  const allocate=(samples:number)=>{
    if(samples<=0)throw new AudioFilterError('atempo failed as in Native: ff_get_audio_buffer of zero samples (ENOMEM)');
    const bytes=samples*engine!.stride;
    if(options.maxFrameBytes!==undefined&&bytes>options.maxFrameBytes)throw new AudioFilterError(`atempo output frame of ${samples} samples exceeds the frame allocation limit`);
    dst={bytes:new Uint8Array(bytes),at:0,end:bytes};
  };
  for await(const input of frames){
    signal?.throwIfAborted();
    const format=negotiated(input.sampleFormat as AudioSampleFormat);
    if(!atempoFormats.includes(format))throw new AudioFilterError(`atempo cannot work in ${format}`);
    const frame=input.sampleFormat===format?input:convertAudioFrame(input,format,{maxFrameBytes:options.maxFrameBytes??Number.MAX_SAFE_INTEGER,...(signal?{signal}:{})});
    if(!Number.isSafeInteger(frame.samples)||frame.samples<1)throw new AudioFilterError('Invalid atempo frame');
    if(!frame.pts)throw new AudioTimestampRefusal('atempo of frames without timestamps is not implemented');
    if(frame.pts.timeBase.num!==1n||frame.pts.timeBase.den!==BigInt(frame.sampleRate))throw new AudioTimestampRefusal('atempo on a time base other than 1/sample_rate is not implemented');
    if(!engine){
      engine=new ATempo(format,frame.channels,frame.sampleRate,step.tempo,options.scalar===true);
      if(options.maxStateBytes!==undefined&&engine.bytes>options.maxStateBytes)throw new AudioFilterError(`atempo state of ${engine.bytes} bytes exceeds the ${options.maxStateBytes}-byte state budget`);
      template={...frame,planes:[],samples:0,pts:null};
    }else if(frame.sampleRate!==template!.sampleRate||frame.channels!==template!.channels||format!==engine.format)throw new AudioFilterError('Changing atempo input format');
    const nOut=Math.trunc(0.5+frame.samples/engine.tempo);
    startPts??=frame.pts.value;
    const plane=frame.planes[0]!,src={bytes:plane,at:0,end:frame.samples*engine.stride};
    while(src.at<src.end){
      if(!dst)allocate(nOut);
      engine.apply(src,dst!);
      if(dst!.at===dst!.end){const out=push(dst!.at/engine.stride);yield out;}
    }
  }
  if(!engine)return;
  // request_frame at EOF: flush into the pending frame, then into ring-sized frames.
  let done=false;
  while(!done){
    if(!dst)allocate(engine.ring);
    done=engine.flush(dst!);
    const count=dst!.at/engine.stride;
    if(count){yield push(count);}
  }
}
/** atempo: WSOLA tempo change on interleaved u8, s16, s32, flt or dbl, on Native frame boundaries and timestamps. */
export const atempo=defineAudioFilter<AudioTempoStep>({
  name:'atempo',
  examples:['atempo','atempo=2','atempo=tempo=0.5','atempo=1.25'],
  clock:true,
  retime:true,
  contentTiming:true,
  parse:parseAudioTempo,
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false,flacInput:false}),
  formats:()=>atempoFormats,
  // An upper bound: n_out per input frame rounds up by at most half a sample, and the flush adds at most a ring of samples.
  count:(step,samples,rate)=>({samples:BigInt(Math.ceil(Number(samples)/step.tempo))+(rate===undefined?0n:BigInt(3*atempoWindow(rate)))+1n,buffers:[]}),
  constraint:()=>format=>{
    const window=atempoWindow(format.sampleRate);
    if(window<minimumWindow||window>maximumWindow)throw new AudioFilterError(`atempo at ${format.sampleRate} Hz (a ${window}-sample window outside the verified 64 to 16384) is not implemented`);
  },
  stream:(step,frames,options,_configured,negotiated)=>tempoAudio(step,frames,options,negotiated),
  // The ring, the two fragments and every float workspace, as buffers of whole samples at the working stride; one output frame in flight.
  reserve(step,{sampleRate,channels,sampleFormat,workingFormat}){
    void step;
    const window=atempoWindow(sampleRate),format=workingFormat??sampleFormat,width=widths[format.endsWith('p')?format.slice(0,-1):format]??8,stride=width*channels;
    if(window<minimumWindow||window>maximumWindow)return {frames:1,buffers:[],stateBytes:0n};
    const {samples,floats}=atempoStateBytes(window,stride);
    return {frames:2,buffers:[...samples,...floats].map(bytes=>({samples:Math.ceil(bytes/stride),copies:1})),stateBytes:256n};
  }
});
