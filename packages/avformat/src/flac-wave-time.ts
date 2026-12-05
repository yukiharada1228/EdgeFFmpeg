import type {Option,ParsedCommand} from '@edge-ffmpeg/cli';
import {parseTimeDuration} from '@edge-ffmpeg/cli';
import {ExecutionError} from '@edge-ffmpeg/core';

/** Integer microseconds; -t wins over -to independently in each file scope. */
export interface FlacTimeScope {
 readonly seek:bigint;
 readonly seekSpecified?:true;
 readonly duration:bigint|null;
 readonly stop:bigint|null;
}
export interface FlacTimePolicy {
 readonly copyTimestamps?:true;readonly startAtZero?:true;
 readonly input:Readonly<FlacTimeScope>;
 readonly output:Readonly<FlacTimeScope>;
}
export interface ResolvedFlacTimePolicy {
 readonly startSample:bigint;
 /** null means decode until EOF; STREAMINFO zero/unknown must be passed as null. */
 readonly endSampleExclusive:bigint|null;
 /** PTS of the first emitted sample, in the unchanged source sample-rate time base. */
 readonly outputPtsSamples:bigint;
 /** Sub-sample recording time admits one actual frame, never an invented block size. */
 readonly maxFrames?:1;
 readonly recordingTimeUs?:bigint;
}
const invalid=(message:string):never=>{throw new ExecutionError('invalid-time',message);};
const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message);};
const maxTime=(1n<<63n)-1n;

function scope(options:readonly Option[],label:string):Readonly<FlacTimeScope>{
 let seek=0n,seekSpecified=false,duration:bigint|null=null,stop:bigint|null=null;
 for(const option of options){
  if(!['-ss','-t','-to'].includes(option.name)){
   if(/^-(?:ss|t|to):/.test(option.name)||['-sseof','-itsoffset','-itsscale','-noaccurate_seek','-seek_timestamp'].includes(option.name))unsupported('Unsupported FLAC time option: '+option.name);
   continue;
  }
  let value:bigint;
  try{value=parseTimeDuration(option.value??'');}
  catch(error){return invalid(error instanceof Error?error.message:String(error));}
  // Native reserves INT64_MAX for unlimited duration / absent stop, and INT64_MIN
  // for AV_NOPTS_VALUE. Do not accidentally treat either sentinel as an ordinary time.
  if(value===maxTime||value===-(1n<<63n))unsupported('FLAC time sentinel values are not implemented');
  if(option.name==='-ss'){seek=value;seekSpecified=true;}
  else if(option.name==='-t')duration=value;
  else stop=value;
 }
 // Validate final values, not overwritten occurrences. Every token was still parsed.
 if(duration!==null&&duration<0n)invalid(label+' -t must be non-negative');
 if(duration===null&&stop!==null){
  if(stop<=seek)invalid(label+' -to must be greater than -ss');
  duration=stop-seek;
  if(duration>maxTime)unsupported('FLAC scoped duration exceeds signed 64-bit microseconds');
 }
 return Object.freeze({seek,duration,stop,...(seekSpecified?{seekSpecified:true as const}:{})});
}

/**
 * Snapshot time scopes for a single decoded FLAC command before awaiting I/O.
 * Resolve each scope at its actual sample rate; the caller owns filter/resampler
 * placement. Timestamp flags are captured here; resolving them requires the
 * original source clock in the prepared decode path. Stream copy has its own gates.
 * Only fixed-size scalar state is retained: no media buffers, handles or reservations.
 */
export function compileFlacTimePolicy(command:ParsedCommand):Readonly<FlacTimePolicy>{
 if(command.inputs.length!==1||command.outputs.length!==1)unsupported('FLAC time policy requires one input and one output');
 let copyts=false,startAtZero=false;
 for(const option of command.global){
  if(option.name==='-copyts')copyts=true;
  else if(option.name==='-nocopyts')copyts=false;
  else if(option.name==='-start_at_zero')startAtZero=true;
  else if(option.name==='-nostart_at_zero')startAtZero=false;
  else if(['-ss','-t','-to'].includes(option.name))invalid('FLAC time options require an input or output file scope');
 }
 const input=scope(command.inputs[0]!.options,'Input'),output=scope(command.outputs[0]!.options,'Output');
 return Object.freeze({input,output,...(copyts?{copyTimestamps:true as const}:{}),...(startAtZero?{startAtZero:true as const}:{})});
}

/**
 * Resolve using av_rescale_q's nearest/ties-away-from-zero rounding, including negative
 * output seeks. No Number conversion of sample positions or media allocation.
 * Caller must intersect every decoded frame with [startSample,endSampleExclusive),
 * preserve frame boundaries, and stamp outputPtsSamples + emittedSampleCount.
 */
export function resolveFlacTimePolicy(policy:Readonly<FlacTimePolicy>,sampleRate:number,totalSamples:bigint|null,sourceOriginSamples=0n):Readonly<ResolvedFlacTimePolicy>{
 if(policy.copyTimestamps||policy.startAtZero)unsupported('Resolving FLAC timestamp flags requires the prepared source clock');
 if(typeof sourceOriginSamples!=='bigint'||sourceOriginSamples<0n)throw new ExecutionError('invalid-arguments','Invalid FLAC source timestamp origin');
 if(!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>655350)throw new ExecutionError('invalid-arguments','Invalid FLAC sample rate');
 if(totalSamples!==null&&(typeof totalSamples!=='bigint'||totalSamples<0n))throw new ExecutionError('invalid-arguments','Invalid FLAC total sample count');
 const rate=BigInt(sampleRate),near=(time:bigint)=>time<0n?-((-time*rate+500000n)/1000000n):(time*rate+500000n)/1000000n;
 // Recheck the essential domain even for manually constructed policies.
 if(policy.input.seek!==0n)unsupported('Unimplemented FLAC input seek policy');
 if((policy.input.duration!==null&&policy.input.duration<0n)||(policy.output.duration!==null&&policy.output.duration<0n))invalid('FLAC duration must be non-negative');
 const seek=near(policy.output.seek)-sourceOriginSamples,offset=seek<0n?-seek:0n;
 let start=seek>0n?seek:0n,end=totalSamples,maxFrames:1|undefined,recordingTimeUs:bigint|undefined;
 const limit=(stop:bigint)=>{if(end===null||stop<end)end=stop;};
 if(policy.input.duration!==null){
  const count=near(policy.input.duration);
  // libavfilter/trim.c: duration_tb == 0 disables the INPUT duration trim.
  if(count>0n)limit(count);
 }
 if(policy.output.duration!==null){
  const count=near(policy.output.duration);
  // atrim disables a duration rounded to zero. Encoder recording time then
  // admits the first surviving frame only when its shifted timestamp is zero.
  // Actual frame boundaries are retained by the iterator, not guessed here.
  if(policy.output.duration>0n&&count===0n&&offset===0n)maxFrames=1;
  else if(sourceOriginSamples>0n&&!policy.output.seekSpecified&&policy.output.seek===0n&&count>0n){limit(start+count);recordingTimeUs=policy.output.duration;}
  else limit(start+(count>offset?count-offset:0n));
 }
 if(end!==null&&start>end)start=end;
 return Object.freeze({startSample:start,endSampleExclusive:end,outputPtsSamples:offset,...(maxFrames?{maxFrames}:{}),...(recordingTimeUs===undefined?{}:{recordingTimeUs})});
}
