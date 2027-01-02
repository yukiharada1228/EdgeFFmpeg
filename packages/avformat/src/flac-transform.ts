import {fenceFlacSource} from './flac-source-fence.js';
import {ExecutionError} from '@edge-ffmpeg/core';
import {negotiateFilterRate} from './filter-rate-refusal.js';
import type {BackendContext,ReadHandle,ResourceContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import type {AudioFrameData,MediaPacket} from '@edge-ffmpeg/avutil';
import {getPcmFormat} from '@edge-ffmpeg/avcodec';
import {decodeFlacAudioFrames} from './flac-wave-frames.js';
import type {DecodedAudioMetadata,DecodedAudioSource,DecodedAudioSourceOptions} from './decoded-audio-source.js';
import type {RemixArithmetic} from '@edge-ffmpeg/swresample';
import {compileFlacTimePolicy,resolveFlacTimePolicy} from './flac-wave-time.js';
import type {FlacTimePolicy} from './flac-wave-time.js';
import {prependFlacFrame,selectFlacSeekFrames} from './flac-seek-frames.js';
import {trimFlacAudio} from './flac-wave-trim.js';
import type {FlacAudioTrimRange} from './flac-wave-trim.js';
import {remixFlacAudio} from './flac-wave-remix.js';
import {resampleFlacAudio} from './flac-wave-resample.js';
import {processFlacFilterRate} from './flac-filter-rate.js';
import {processTimedBufferedFlac} from './flac-timed-buffered.js';
import {planAudioResample,resampleInternalFormat,remixInternalFormat} from '@edge-ffmpeg/swresample';
import {compileFlacAudioFilters,processFlacAudioFilters} from './flac-wave-filters.js';
import type {CompiledFlacAudioFilters} from './flac-wave-filters.js';
import {countFlacAudio,encodeFlacAudio} from './flac-wave-encode.js';
import {muxFlacOutput,validateFlacOutput} from './flac-output.js';
import {checkRetimedFrames,refuseConvertedTimestampOverflow,retimedOutputMode,retimedPackets} from './retimed-output.js';
import type {FlacOutputConfiguration} from './flac-output.js';
import type {FlacBackendConfiguration} from './flac-decode.js';
import {assertOutputPolicy} from './output-policy.js';
import {openOutputGroup,OutputGroupError} from './output-group.js';

export interface FlacTransformPlan {
 readonly time:FlacTimePolicy;
 readonly inputSeek:bigint|null;
 readonly timed:boolean;
 readonly channels:1|2|null;
 readonly rate:number|null;
 readonly scalar:boolean;
 readonly filters:CompiledFlacAudioFilters|null;
 readonly filterDescription:string|null;
 readonly sourceChannels?:number;
}
/** Snapshot and validate the request before provider I/O; accepted metadata
 * completes source-dependent format negotiation. */
export function compileFlacTransform(command:ParsedCommand,output:FlacOutputConfiguration,forceTime=false,label='FLAC'):FlacTransformPlan|null{
 const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message.replaceAll('FLAC',label));};
 const input=command.inputs[0]!,target=command.outputs[0]!;
 const timed=forceTime||command.global.some(option=>['-copyts','-nocopyts','-start_at_zero','-nostart_at_zero'].includes(option.name))||[...input.options,...target.options].some(option=>['-ss','-t','-to'].includes(option.name));
 let channels:1|2|null=null,rate:number|null=null,description:string|null=null;
 for(const option of target.options){
  if(['-ac','-ac:a','-ac:a:0'].includes(option.name)){
   if(!/^[12]$/.test(option.value??''))unsupported('FLAC channel conversion currently supports mono/stereo');
   channels=Number(option.value) as 1|2;
  }else if(['-ar','-ar:a','-ar:a:0'].includes(option.name)){
   if(!/^\d+$/.test(option.value??'')||Number(option.value)<1||Number(option.value)>655350)unsupported('Unsupported FLAC output sample rate');
   rate=Number(option.value);
  }else if(['-af','-filter:a','-filter:a:0'].includes(option.name))description=option.value;
 }
 if(!timed&&channels===null&&rate===null&&description===null)return null;
 const time=compileFlacTimePolicy(command);
 const filters=description===null?null:compileFlacAudioFilters(description,getPcmFormat(output.codec).sampleFormat,channels!==null);
 // Input duration precedes user filters; negotiated automatic rate conversion
 // can precede the trim. Finite buffering uses separate input/output trims;
 // timestamp and filter-rate stages still need their own Native scheduling.
 if(timed&&filters?.capabilities.some(capability=>!capability.timeSelection))unsupported('Combined FLAC time selection and filters/rate conversion require additional Native packet scheduling');
 // Untimed FLAC input runs every step too: a step without pinned FLAC evidence is refused before decoding.
 const unproven=filters?.steps.find((_,index)=>!filters.capabilities[index]!.flacInput);
 if(unproven)unsupported(`FLAC input to ${unproven.name} requires additional Native evidence`);
 return Object.freeze({time,inputSeek:input.options.some(option=>option.name==='-ss')?time.input.seek:null,timed,channels,rate,filters,filterDescription:description,scalar:command.global.filter(option=>option.name==='-cpuflags').at(-1)?.value==='0'});
}
/** Complete format negotiation from accepted metadata without rereading the
 * mutable command. A redundant -ac must allow the encoder format to merge. */
export function bindDecodedAudioTransform(plan:FlacTransformPlan,output:FlacOutputConfiguration,sourceChannels:number):FlacTransformPlan{
 if(!Number.isSafeInteger(sourceChannels)||sourceChannels<1||sourceChannels>64)throw new ExecutionError('invalid-data','Invalid source channel count for filter negotiation');
 if(plan.filterDescription!==null&&plan.channels!==null){
  // Native negotiates -ac into a converter's output link (aresample rematrixes inside swr); a separate remix would round differently.
  const converter=compileFlacAudioFilters(plan.filterDescription,getPcmFormat(output.codec).sampleFormat,false);
  if(converter.converter&&plan.channels!==(converter.outputLayout?.channels??sourceChannels))throw new ExecutionError('unsupported-command',`Channel conversion after ${converter.converter} is not implemented (native negotiates it into ${converter.converter}; use its ochl option)`);
 }
 const filters=plan.filterDescription===null?null:compileFlacAudioFilters(plan.filterDescription,getPcmFormat(output.codec).sampleFormat,plan.channels!==null&&plan.channels!==sourceChannels);
 return Object.freeze({...plan,filters,sourceChannels});
}
function wait<T>(pending:Promise<T>,signal:AbortSignal):Promise<T>{
 return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void pending.then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});
}

/** Run identical bounded transformation passes sequentially. No whole-stream
 * storage and never two live Wasm decoder reservations. */
export function executeFlacTransform(reader:ReadHandle,context:BackendContext,resources:ResourceContext,configuration:FlacBackendConfiguration,plan:FlacTransformPlan,output:FlacOutputConfiguration,paths:{input:string;output:string},options:{frameLimit:bigint|null;overwrite:boolean;noOverwrite:boolean;bitexact:boolean}):Promise<readonly string[]>{
 return executeDecodedAudioTransform(reader,context,resources,{...configuration,label:'FLAC',createSource:limits=>decodeFlacAudioFrames(configuration.module,reader,limits)},plan,output,paths,options);
}
export interface DecodedAudioTransformConfiguration {
 readonly label:string;readonly createSource:(options:DecodedAudioSourceOptions)=>DecodedAudioSource;
 readonly maxFrameBytes?:number;readonly maxReadBytes?:number;readonly remixArithmetic?:RemixArithmetic;
 /**
  * Hand the source frames (and their timestamps, gaps included) straight to the encoder. Only for plans without time
  * selection, filters or conversion: the seek/trim stages below restamp frames as one gapless sample run.
  */
 readonly preserveTimestamps?:boolean;
 /**
  * The WAV fact count (wavenc.c: maxpts - minpts + last_duration of the muxed packets) when the source frame timestamps do
  * not follow the sample count. Only for plans without time selection, filters or conversion, like preserveTimestamps.
  */
 readonly factSamples?:bigint;
}
export async function executeDecodedAudioTransform(reader:ReadHandle,context:BackendContext,resources:ResourceContext,configuration:DecodedAudioTransformConfiguration,plan:FlacTransformPlan,output:FlacOutputConfiguration,paths:{input:string;output:string},options:{frameLimit:bigint|null;overwrite:boolean;noOverwrite:boolean;bitexact:boolean}):Promise<readonly string[]>{
 const unsupported=(message:string):never=>{throw new ExecutionError('unsupported-command',message.replaceAll('FLAC',configuration.label));};
 const {signal,budget}=context,maxFrameBytes=configuration.maxFrameBytes??4194304,maxReadBytes=Math.min(configuration.maxReadBytes??65536,65536,budget.maxBufferBytes);
 const limits={resources,signal,maxFrameBytes:budget.maxBufferBytes};
 const inputTrimNegotiation=plan.inputSeek!==null||plan.time.input.duration!==null||plan.time.input.stop!==null;
 const outputWidth=Math.max(getPcmFormat(output.codec).frameBytesPerSample,getPcmFormat(output.codec).bytesPerSample,plan.filters?.maxBytesPerSample??1);
 const open=()=>configuration.createSource({resources,signal,maxFrameBytes,maxReadBytes,maxBytesPerSample:options.frameLimit===0n?1:outputWidth,...(plan.inputSeek===null?{}:{inputSeekUs:plan.inputSeek})});
 const preparedTime:FlacTimePolicy={input:{...plan.time.input,seek:0n},output:plan.time.output};
 if(configuration.preserveTimestamps||configuration.factSamples!==undefined){
  const bounded=(scope:FlacTransformPlan['time']['input'])=>scope.seek!==0n||scope.seekSpecified||scope.duration!==null||scope.stop!==null;
  if(plan.inputSeek!==null||plan.filters||plan.channels!==null||plan.rate!==null||plan.time.copyTimestamps||plan.time.startAtZero||bounded(plan.time.input)||bounded(plan.time.output))unsupported('FLAC decoding with preserved decoder timestamps does not combine with time selection, filters or conversion');
 }
 const transform=async function*(source:AsyncIterable<AudioFrameData>,info:DecodedAudioMetadata):AsyncIterable<AudioFrameData>{
  if(configuration.preserveTimestamps){yield*source;return;}
  let result=source,origin=0n,postRateOrigin:bigint|undefined,deferredInputTrim:FlacAudioTrimRange|undefined;
  const filteredRate=plan.filters?.outputSampleRate(info.sampleRate)??info.sampleRate;
  const timedRate=plan.timed&&plan.rate!==null&&plan.rate!==filteredRate;
  const insertedRate=plan.rate!==null&&plan.rate!==filteredRate&&plan.filters?.has('formatConstraint');
  const rateBoundary=insertedRate?negotiateFilterRate(()=>plan.filters!.rateBoundary(info.sampleFormat,info.sampleRate,plan.rate!,inputTrimNegotiation)):null;
  const inputTrimAfterRate=plan.timed&&rateBoundary?.beforeStep===0;
  const near=(value:bigint,num:bigint,den:bigint)=>value<0n?-((-value*num+den/2n)/den):(value*num+den/2n)/den;
  let selectedIterator:AsyncIterator<AudioFrameData>|undefined;
  try{
  const timePolicy=preparedTime,totalSamples=null;
  {
   const sourceStartUs=info.sourceStartUs??0n,n=sourceStartUs*BigInt(info.sampleRate),formatOrigin=n<0n?-((-n+500000n)/1000000n):(n+500000n)/1000000n;
   const target=info.inputSeekTarget??formatOrigin,offset=plan.time.copyTimestamps?(plan.time.startAtZero?formatOrigin:0n):target;
   const selected=selectFlacSeekFrames(result,inputTrimAfterRate?0n:target,limits,offset)[Symbol.asyncIterator]();selectedIterator=selected;
   const first=await selected.next();
   if(first.done)result={async *[Symbol.asyncIterator](){}};
   else{origin=first.value.pts!.value;result=prependFlacFrame(first.value,selected);
    if(inputTrimAfterRate){
     const rate=BigInt(plan.rate!),firstAtRate=near(origin,rate,BigInt(info.sampleRate));
     const trimStartUs=plan.time.copyTimestamps?(plan.inputSeek??0n)+(plan.time.startAtZero?0n:sourceStartUs):0n;
     const gate=plan.inputSeek===null?firstAtRate:near(trimStartUs,rate,1000000n);
     postRateOrigin=firstAtRate>gate?firstAtRate:gate;
     const skip=postRateOrigin-firstAtRate;
     const range=resolveFlacTimePolicy({input:timePolicy.input,output:{seek:0n,duration:null,stop:null}},plan.rate!,null,postRateOrigin);
     deferredInputTrim={...range,startSample:range.startSample+skip,endSampleExclusive:range.endSampleExclusive===null?null:range.endSampleExclusive+skip};
    }
   }
  }
  const scaledOrigin=()=>postRateOrigin??near(origin,BigInt(plan.rate??info.sampleRate),BigInt(info.sampleRate));
  const timedBuffered=plan.timed&&(plan.filters?.reframes??false);
  if(plan.timed&&!inputTrimAfterRate&&!timedBuffered){
   // Input recording time truncates the samples that feed FIR history. Output
   // seek must instead retain that history and drop the resampled prefix below.
   const time=timedRate?{input:timePolicy.input,output:{seek:0n,duration:null,stop:null}}:timePolicy;
   result=trimFlacAudio(result,resolveFlacTimePolicy(time,info.sampleRate,totalSamples,origin),limits);
  }
  if(plan.filters){
   const filterOptions={...limits,inputTrimNegotiation,cpuProfile:plan.scalar?'scalar' as const:'aarch64' as const,inputFormat:{sampleRate:info.sampleRate,channels:info.channels,channelLayout:info.channelLayout,sampleFormat:info.sampleFormat,pts:{value:0n,timeBase:info.timeBase}}};
   // Retimed chains: Native's automatic conversion after asetpts (s16p IMA, s32 FLAC, -ac, codec format) rescales the timestamps first.
   const converted=(plan.filters.resolvedSampleFormat(info.sampleFormat)??info.sampleFormat)!==getPcmFormat(output.codec).sampleFormat||plan.channels!==null&&plan.channels!==info.channels||plan.rate!==null&&plan.rate!==filteredRate;
   const checkFiltered=(frames:AsyncIterable<AudioFrameData>)=>plan.filters?.retimes?refuseConvertedTimestampOverflow(frames,converted):frames;
   if(timedBuffered)result=processTimedBufferedFlac(result,plan.filters,timePolicy,filterOptions.inputFormat,totalSamples,{...limits,cpuProfile:filterOptions.cpuProfile},origin,checkFiltered);
   else result=insertedRate?processFlacFilterRate(result,plan.filters,info.sampleFormat,info.sampleRate,plan.rate!,filterOptions,inputTrimAfterRate?deferredInputTrim??resolveFlacTimePolicy({input:timePolicy.input,output:{seek:0n,duration:null,stop:null}},plan.rate!,null,scaledOrigin()):undefined):checkFiltered(processFlacAudioFilters(result,plan.filters,filterOptions));
  }
  const target=getPcmFormat(output.codec).sampleFormat;
  const inputFormat=plan.filters?.resolvedSampleFormat(info.sampleFormat)??info.sampleFormat;
  const internal=plan.rate!==null&&plan.rate!==filteredRate?resampleInternalFormat(inputFormat,target):target;
  // SWR chooses the cheaper order from channel and rate ratios. Retain FIR
  // precision through a following rematrix; quantize only at the encoder.
  const remixing=plan.channels!==null&&plan.channels!==info.channels;
  const resampleFirst=remixing&&plan.rate!==null&&plan.rate!==filteredRate&&!insertedRate&&Math.trunc(plan.channels!/info.channels)*filteredRate<plan.rate;
  if(resampleFirst)result=resampleFlacAudio(result,plan.rate!,internal,{...limits,maxDownstreamChannels:plan.channels!});
  if(plan.channels!==null&&plan.channels!==info.channels)result=remixFlacAudio(result,plan.channels,internal,{...limits,matrixSampleFormat:target,arithmetic:configuration.remixArithmetic??'separate'});
  if(plan.rate!==null&&!insertedRate&&!resampleFirst)result=resampleFlacAudio(result,plan.rate,target,limits);
  if(timedRate){
   const time={input:{seek:0n,duration:null,stop:null},output:timePolicy.output};
   // FIR draining can change the finite count, especially for short inputs.
   // Let actual resampled EOF bound output time rather than scaling STREAMINFO.
   result=trimFlacAudio(result,resolveFlacTimePolicy(time,plan.rate!,null,scaledOrigin()),limits);
  }
  // Retimed (asetpts) output: timestamp refusals and gapless checks run in the counting pass too, before any output opens.
  if(plan.filters?.retimes)result=checkRetimedFrames(result,retimedOutputMode(output.format,output.codec),output.format);
  yield*result;
  }finally{await selectedIterator?.return?.();}
 };
 let stream=open(),initial:DecodedAudioMetadata;
 let counted:Awaited<ReturnType<typeof countFlacAudio>>;
 try{
  initial=await stream.prepare();
  if(plan.sourceChannels!==undefined&&initial.channels!==plan.sourceChannels)throw new ExecutionError('invalid-data',configuration.label+' source channels changed after format negotiation');
  if(plan.channels!==null&&(![1,2].includes(initial.channels)||initial.channelLayout!==(initial.channels===1?'mono':'stereo')))unsupported('FLAC channel conversion requires a canonical mono/stereo input layout');
  // Native format lists were negotiated for a channel conversion; without one, native merges the encoder format instead.
  if(plan.channels===initial.channels&&plan.filters?.nativeFormatLists)unsupported('FLAC -ac without channel conversion and native filter format lists require additional Native negotiation');
  const mixSource=plan.filters?.resolvedSampleFormat(initial.sampleFormat)??initial.sampleFormat;
  const filteredRate=plan.filters?.outputSampleRate(initial.sampleRate)??initial.sampleRate;
  const changingRate=plan.rate!==null&&plan.rate!==filteredRate;
  // A sub-sample recording limit depends on the first Native frame boundary.
  // Never substitute a memory-driven split of that frame or of FIR output.
  const recordingRate=plan.rate??filteredRate;
  if(plan.timed&&resolveFlacTimePolicy(preparedTime,recordingRate,null).maxFrames===1){
   const inputBytes=initial.maxBlockSamples*initial.channels*(initial.sampleFormat==='s32'||initial.sampleFormat==='fltp'?4:2);
   const channels=Math.max(initial.channels,plan.channels??initial.channels,1);
   const taps=changingRate?planAudioResample(filteredRate,recordingRate,channels,{maxFrameBytes:budget.maxBufferBytes,maxStateBytes:budget.maxResidentBytes,sampleFormat:resampleInternalFormat(mixSource,getPcmFormat(output.codec).sampleFormat)}).taps:0;
   const outputSamples=Math.ceil((initial.maxBlockSamples+taps+1)*recordingRate/initial.sampleRate);
   const outputBytes=outputSamples*channels*8;
   if(inputBytes>budget.maxBufferBytes||outputBytes>budget.maxBufferBytes)throw new ExecutionError('resource-budget','FLAC sub-sample recording time requires an unsplit first frame within the buffer budget');
  }
  // FIR payload partitioning is a memory bound, not Native AVFrame scheduling.
  // Raw/container output can concatenate it; framecrc and frame limits cannot.
  if(changingRate&&options.frameLimit!==0n&&(output.format==='framecrc'||output.format==='framemd5'||options.frameLimit!==null))unsupported('FLAC resampled framecrc/frame limits require Native packet scheduling');
  if(changingRate&&plan.filters){
   const filters=plan.filters,boundary=negotiateFilterRate(()=>filters.rateBoundary(initial.sampleFormat,initial.sampleRate,plan.rate!,inputTrimNegotiation));
   const hasFormat=plan.filters.has('formatConstraint');
   if(hasFormat){
    if(boundary&&resampleInternalFormat(boundary.inputFormat,boundary.outputFormat)==='dbl'&&['dbl','dblp'].includes(getPcmFormat(output.codec).sampleFormat))unsupported('FLAC aformat rate conversion requires reproducible double-precision FIR coefficients');
    if(plan.filters.capabilities.some(capability=>!capability.stateless||capability.changesRate)||plan.channels!==null&&plan.channels!==initial.channels)unsupported('FLAC resampling with this filter placement requires additional Native scheduling');
   }else if(boundary?.beforeStep!==plan.filters.steps.length||plan.filters.capabilities.some(capability=>!capability.stateless))unsupported('FLAC resampling with this filter placement requires additional Native scheduling');
  }
  if(plan.filters){
   // Frame limit zero bypasses the transformation iterator entirely. Validate
   // metadata constraints here too, before counting or opening any output.
   const boundary=changingRate&&plan.filters.has('formatConstraint')?negotiateFilterRate(()=>plan.filters!.rateBoundary(initial.sampleFormat,initial.sampleRate,plan.rate!,inputTrimNegotiation)):null;
   plan.filters.validateInputFormat(initial,...(boundary?[{beforeStep:boundary.beforeStep,transform:(frames:AsyncIterable<AudioFrameData>)=>frames,outputFormat:{sampleRate:plan.rate!,channels:initial.channels,channelLayout:initial.channelLayout,sampleFormat:boundary.outputFormat,pts:null}}]:[]));
  }
  if(plan.filters?.converter&&plan.channels!==null&&plan.channels!==(plan.filters.outputLayout?.channels??initial.channels))unsupported(`Channel conversion after ${plan.filters.converter} is not implemented (native negotiates it into ${plan.filters.converter}; use its ochl option)`);
  const scalarRequired=changingRate||plan.channels!==null&&plan.channels!==initial.channels&&remixInternalFormat(mixSource,getPcmFormat(output.codec).sampleFormat)!=='s16'||(plan.filters?.requiresScalarRounding(initial.sampleFormat)??false);
  if(scalarRequired&&!plan.scalar)unsupported('FLAC conversion requires -cpuflags 0 to pin scalar rounding and rematrix arithmetic');
  // The bridge can split large source frames for bounded raw output. Framecrc
  // and frame limits need original boundaries, so refuse ambiguous chunking.
  // asetpts evaluates per Native frame wherever its output goes, so it needs the same unsplit boundaries.
  if(plan.filters?.retimes&&initial.maxBlockSamples*initial.channels*Math.max(initial.sampleFormat==='s32'||initial.sampleFormat==='fltp'?4:2,outputWidth)>budget.maxBufferBytes)unsupported('asetpts on FLAC frames beyond the buffer budget requires unsplit Native frame boundaries');
  if(options.frameLimit!==0n&&(output.format==='framecrc'||output.format==='framemd5'||options.frameLimit!==null)&&initial.maxBlockSamples*initial.channels*Math.max(initial.sampleFormat==='s32'||initial.sampleFormat==='fltp'?4:2,outputWidth)>budget.maxBufferBytes)unsupported('FLAC frame boundary exceeds buffer budget');
  counted=await countFlacAudio(transform(stream,initial),signal,options.frameLimit);
 }finally{await stream.close();}
 const channels=counted.audio?.channels??plan.channels??initial.channels;
 const sampleRate=counted.audio?.sampleRate??plan.rate??plan.filters?.outputSampleRate(initial.sampleRate)??initial.sampleRate;
 const channelLayout=counted.audio?.channelLayout??(channels===1?'mono':channels===2?'stereo':initial.channelLayout);
 const audio={channels,sampleRate,channelLayout,channelMask:channels===initial.channels?initial.channelMask:channels===1?4n:3n};
 validateFlacOutput(output,audio,counted.samples,{metadataProfile:'ffmpeg-9.0.2',bitexact:options.bitexact});
 let group:Awaited<ReturnType<typeof openOutputGroup>>|undefined;
 try{
  // A zero frame limit never pulls decoded audio, so the first pass's validated
  // metadata is sufficient; do not allocate a second decoder only to discard it.
  let second=initial;
  if(options.frameLimit!==0n){stream=open();second=await stream.prepare();}
  if(second.sourceStartUs!==initial.sourceStartUs||second.sampleRate!==initial.sampleRate||second.channels!==initial.channels||second.bitsPerSample!==initial.bitsPerSample||second.totalSamples!==initial.totalSamples||second.channelLayout!==initial.channelLayout||second.channelMask!==initial.channelMask)unsupported('FLAC metadata changed between transformation passes');
  await wait(assertOutputPolicy(context,paths.output,options.overwrite,options.noOverwrite),signal);
  const opening=openOutputGroup(context.filesystem,[paths.output],options.overwrite,signal);
  void opening.then(value=>{if(signal.aborted)void value.abort(signal.reason).catch(()=>{});},()=>{});
  group=await wait(opening,signal);
  async function* packets():AsyncIterable<MediaPacket>{
   let samples=0n,frames=0n;
   const encoded=encodeFlacAudio(transform(stream,second),output.codec,{...limits,frameLimit:options.frameLimit});
   for await(const packet of plan.filters?.retimes?retimedPackets(encoded,retimedOutputMode(output.format,output.codec)):encoded){
    samples+=packet.duration!;frames++;yield packet;
   }
   if(samples!==counted.samples||frames!==counted.frames)throw new Error('FLAC transformed prepass mismatch');
  }
  const destination=group.writers[0]!;
  const writer={async write(bytes:Uint8Array){const release=resources.reserveExternalMemory(bytes.length);let pending:Promise<void>;try{pending=Promise.resolve(destination.write(bytes));}catch(error){release();throw error;}void pending.then(release,release);await wait(pending,signal);},commit:()=>wait(destination.commit(),signal),abort:(reason?:unknown)=>wait(destination.abort(reason),signal)};
  await muxFlacOutput(writer,output,audio,packets(),{sampleCount:counted.samples,maxWriteBytes:budget.maxBufferBytes,signal,metadataProfile:'ffmpeg-9.0.2',bitexact:options.bitexact,...(configuration.factSamples===undefined?{}:{factSamples:configuration.factSamples})});
  await wait(fenceFlacSource(reader,signal),signal);
  await wait(group.commit(),signal);return [paths.output];
 }catch(error){
  if(group&&!(error instanceof OutputGroupError))try{await wait(group.abort(error),signal);}catch(cleanup){throw new OutputGroupError('FLAC transform cleanup failed',group.effects(),error,[cleanup]);}
  throw error;
 }finally{await stream.close();}
}
