import {resampledSampleCount} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {clipAudioPacketSections,rescale} from '@edge-ffmpeg/avutil';
import type {AudioPacketSection,AudioFrameData} from '@edge-ffmpeg/avutil';
import type {AudioPadFormat} from '../pad-checkpoint.js';
import * as registry from './registry.js';
import type {AudioChannelLayout,AudioCountChange,AudioFilterApplyOptions,AudioFilterCapabilities,AudioFilterDescriptor,AudioFilterProcessOptions,AudioFilterStepBase,AudioFormatSet,AudioNativeSampleFormat,AudioNegotiation,AudioPacketChange,AudioReservation,AudioValuePath} from './descriptor.js';
import {AudioFilterError,isInteger,nativeSampleFormats,noReservation,packed,sampleFormats,widths} from './descriptor.js';
type StepOf<D> = D extends AudioFilterDescriptor<infer S> ? S : never;
/** Union of every registered descriptor's step. */
export type AudioFilterStep = StepOf<typeof registry[keyof typeof registry]>;
export interface AudioRateBoundary {
  readonly beforeStep:number;
  readonly inputRate:number;
  readonly outputRate:number;
  readonly inputFormat:AudioSampleFormat;
  readonly outputFormat:AudioSampleFormat;
}
export type AudioCountRateBoundary = Pick<AudioRateBoundary, 'beforeStep' | 'inputRate' | 'outputRate'>;
export interface AudioCountOptions {readonly origin?:bigint|null|undefined;readonly rateBoundary?:AudioCountRateBoundary;readonly configuredInput?:boolean|undefined;readonly channels?:number|undefined;readonly span?:bigint|undefined}
export interface AudioStreamInsertion {
  readonly outputFormat?:AudioPadFormat;
  readonly beforeStep:number;
  readonly transform:(frames:AsyncIterable<AudioFrameData>)=>AsyncIterable<AudioFrameData>;
}
export interface AudioFilterCountStage {
  readonly inputOrigin?:bigint|null;
  readonly outputOrigin?:bigint|null;
  readonly step:AudioFilterStep|null;
  readonly inputSamples:bigint;
  readonly outputSamples:bigint;
  readonly inputRate:number|undefined;
  readonly outputRate:number|undefined;
  /** The step's packet-boundary effect, when it has one. */
  readonly packets?:AudioPacketChange;
}
export interface AudioFilterCountPlan {readonly origin?:bigint|null;readonly samples:bigint;readonly buffers:readonly number[];readonly stages:readonly AudioFilterCountStage[]}
/** A planned stream: its input sample count plus the count options planSamples() takes. */
export interface AudioReservationPlan extends AudioCountOptions {readonly samples:bigint}
export interface AudioPlannedReservation {
  readonly step:AudioFilterStep;
  /** The descriptor reservation for the step's planned input count, rate and negotiated input format. */
  readonly reservation:AudioReservation;
  /** The step's own count() buffers, in requiredBufferSamples() order. */
  readonly countBuffers:readonly number[];
}
export interface AudioFilterChain {
  readonly steps: readonly AudioFilterStep[];
  readonly reframes: boolean;
  /** A step selects by input timestamps: callers pass the input clock origin to planSamples() and select output time on the filtered timestamps. */
  readonly clocked: boolean;
  /** A step rewrites timestamps per frame (asetpts): callers run Native frame boundaries through process() and select output time on the actual
   * frame timestamps; planned counts keep the sample count but not the clock origin.
   */
  readonly retimes: boolean;
  /** The last retiming step's name (the step that sets the final timestamps), or null. */
  readonly retimingStep: string|null;
  /** A step's output frame boundaries and counts depend on the sample values (atempo): a retimed planning pass runs on the decoded input, not on silence. */
  readonly contentTiming: boolean;
  /** The name of a step that may emit samples without end (aloop loop=-1), or null: callers require an output bound. */
  readonly unbounded: string|null;
  /** The last converter step (aresample), or null: Native negotiates a later -ar/-ac into it, so callers refuse conversions after the chain. */
  readonly converter: string|null;
  /** The first step that prints analysis lines (volumedetect, silencedetect), or null: callers run the chain once over the real input with
   * AudioFilterProcessOptions.log, and refuse planning passes and output bounds that would change what the step sees. */
  readonly logging: string|null;
  /** The first logging step that does not retime itself (volumedetect, silencedetect), or null. A retiming chain runs a silent planning
   * pass before its output pass; only the output pass forwards `log`, which is verified for loggers that retime (ebur128, loudnorm), so
   * callers refuse a retiming chain with any other logger. */
  readonly untimedLogging: string|null;
  /** The first step that prints lines when its input ends even without frames (replaygain), or null: a caller whose output never pulled the chain
   * (an empty output) drains it once over the configured input, as Native configures the graph and reaches EOF. */
  readonly endReport: string|null;
  /** The first step's required input rate when it converts its own input to it (loudnorm's 192 kHz), or null. Native puts that automatic
   * aresample right after the source, ahead of an input -ss/-t/-to trim, so callers refuse input time selection when the rates differ. */
  readonly automaticInputRate: {readonly step:string;readonly rate:number}|null;
  /** The lines ffmpeg prints when fg_create frees the parsed, never configured graph of a simple filtergraph (before the real graph exists),
   * in avfilter_graph_free order: instance 0, then the last down to instance 1. */
  parsedLog(): readonly {readonly instance:string;readonly message:string}[];
  /** A step depends on Native input frame boundaries (speechnorm): PCM callers read input packets at the Native span. */
  readonly nativeFrames: boolean;
  readonly maxBufferedSamples: number;
  planSamples(inputSamples:bigint,inputRate?:number,options?:AudioCountOptions):AudioFilterCountPlan;
  outputSamples(inputSamples: bigint,inputRate?:number,options?:AudioCountOptions): bigint;
  requiredBufferSamples(inputSamples:bigint,inputRate?:number,options?:AudioCountOptions):readonly number[];
  /** Output packet span for an input span; `inputRate` lets rate-dependent spans (dynaudnorm) resolve. */
  outputPacketSamples(inputSpan: bigint, inputRate?: number): bigint;
  packetSections(inputSamples:bigint,inputSpan:bigint,inputRate?:number,configuredInput?:boolean,channels?:number,origin?:bigint|null):readonly AudioPacketSection[];
  validateInputFormat(format:Pick<AudioPadFormat,'sampleRate'|'channels'|'channelLayout'>,insertion?:AudioStreamInsertion):void;
  resolvedSampleFormat(input:AudioSampleFormat):AudioSampleFormat;
  /** Whether a step declares a native format list, so negotiation follows the native merge model. */
  readonly nativeFormatLists:boolean;
  /** The format each step works in and emits, in step order, for a chain input format. */
  negotiatedSampleFormats(input:AudioSampleFormat):readonly AudioSampleFormat[];
  rateBoundary(input:AudioSampleFormat,inputRate:number,outputRate:number,inputTrim?:boolean):AudioRateBoundary|null;
  process(frames: AsyncIterable<AudioFrameData>, options: AudioFilterProcessOptions, insertion?:AudioStreamInsertion): AsyncIterable<AudioFrameData>;
  readonly maxBytesPerSample: number;
  /** The last channel-changing step's output layout (pan), or null when every step keeps the input's channels and layout. */
  readonly outputLayout: AudioChannelLayout|null;
  /** The widest channel count any step's input or output holds, for a chain input of `inputChannels`. */
  maxChannels(inputChannels:number):number;
  readonly outputSampleFormat: 'flt' | 'dbl' | 'integer' | null;
  outputSampleRate(inputRate: number): number;
  requiresScalarRounding(input: AudioSampleFormat): boolean;
  apply(frame: AudioFrameData, options: AudioFilterApplyOptions): AudioFrameData;
  /** Per-step capabilities, in step order. */
  readonly capabilities:readonly AudioFilterCapabilities[];
  /** Whether any step has the capability. */
  has(capability:keyof AudioFilterCapabilities):boolean;
  /** One resident reservation per step, lazily in step order, for a stream of any length entering in `input` format. */
  reservations(input:Pick<AudioPadFormat,'sampleRate'|'channels'|'sampleFormat'>):Iterable<AudioReservation>;
  /** One reservation per step for a planned stream, in step order: counts and rates follow planSamples(), including its rate boundary. */
  plannedReservations(input:Pick<AudioPadFormat,'sampleRate'|'channels'|'sampleFormat'>,plan:AudioReservationPlan):readonly AudioPlannedReservation[];
}
type Descriptor = AudioFilterDescriptor<AudioFilterStepBase>;
/** The pre-registry descriptors whose string format sets and negotiate/nativeFormats hooks predate native lists; their own tests pin them.
 * Frozen: no native merge model checks these hooks, so every other descriptor declares an array formats() (or 'all') and the chain picks.
 */
const approximations:ReadonlySet<string>=new Set(['adelay','aformat','volume']);
const descriptors:ReadonlyMap<string,Descriptor>=new Map(Object.entries(registry).map(([key,descriptor]):[string,Descriptor]=>{
  // Exactly one of apply and stream: process() runs stream when present, so a second hook would classify the step as stateless while it keeps state.
  if(key!==descriptor.name||!descriptor.apply===!descriptor.stream||(descriptor.logs!==undefined||descriptor.parsedUninit!==undefined)&&(!descriptor.stream||descriptor.parsedUninit!==undefined&&descriptor.logs===undefined)||descriptor.retime&&!descriptor.clock||descriptor.contentTiming&&!descriptor.retime||!descriptor.examples?.length||!approximations.has(key)&&(descriptor.negotiate!==undefined||descriptor.nativeFormats!==undefined))throw new Error(`Invalid audio filter registration: ${key}`);
  return [key,descriptor];
}));
const capabilitiesOf=(node:Descriptor,step:AudioFilterStepBase):AudioFilterCapabilities=>{
  // Cross-frame state and generated output always need the whole input, so such a step reframes whatever it declares.
  // The native merge model has no rate boundary, so a step with a native format list never accepts automatic rate conversion.
  // FLAC time selection is evidence on FLAC input, so it needs flacInput (absent: false).
  const declared=node.capabilities(step),flacInput=declared.flacInput===true;
  return Object.freeze({...declared,reframes:declared.reframes||declared.generatesOutput||node.apply===undefined,rateConversion:declared.rateConversion&&typeof (node.formats?.(step)??'all')==='string',timeSelection:declared.timeSelection&&flacInput,flacInput,stateless:node.apply!==undefined,changesRate:node.outputRate!==undefined});
};
/** Capabilities of one compiled step, for consumers holding a step without its chain. */
export function audioFilterCapabilities(step:AudioFilterStep):AudioFilterCapabilities {
  const node=descriptors.get(step.name);
  if(!node)throw new AudioFilterError(`Unsupported audio filter: ${step.name}`);
  return capabilitiesOf(node,step);
}
const listed=(set:AudioFormatSet):set is readonly AudioNativeSampleFormat[]=>typeof set!=='string';
const pinned=(set:AudioFormatSet):AudioSampleFormat|null=>listed(set)?set.length===1&&sampleFormats.includes(set[0]!)?set[0] as AudioSampleFormat:null:set==='all'||set==='planar'||set==='integer'?null:set;
const nativeWidths:Readonly<Record<string,number>>={...widths,s64:8},base=(format:AudioNativeSampleFormat)=>format.endsWith('p')?format.slice(0,-1):format;
/** get_fmt_score (libavfilter/avfiltergraph.c): planarity change, width change, s32/flt cross terms; lower is better. */
function formatScore(target:AudioNativeSampleFormat,source:AudioNativeSampleFormat):number {
  const to=nativeWidths[base(target)]!,from=nativeWidths[base(source)]!;
  return Number(target.endsWith('p')!==source.endsWith('p'))+(to<from?100*(from-to):10*(to-from))+(base(target)==='s32'&&base(source)==='flt'?20:0)+(base(target)==='flt'&&base(source)==='s32'?2:0);
}
/** swap_sample_fmts_on_filter: a converter fed one format moves its preferred output (same sample type, s32/flt to 8 bytes, else the closest wider width) to the front. */
function swapFormats(list:readonly AudioNativeSampleFormat[],reference:AudioNativeSampleFormat):AudioNativeSampleFormat[] {
  const width=nativeWidths[base(reference)]!,result=[...list];let best=0,score=-Infinity;
  for(const [index,format]of list.entries()){
    const candidate=nativeWidths[base(format)]!;
    if(base(format)===reference||`${base(format)}p`===reference||width===4&&candidate===8){best=index;break;}
    const value=-Math.abs(candidate-width)+(candidate>=width?2**30:0);
    if(value>score){score=value;best=index;}
  }
  [result[0],result[best]]=[result[best]!,result[0]!];
  return result;
}
/** pick_format after a converter: the list in native enum order (converter merges sort it), swapped when the converter is fed one format, then the lowest score with ties to the later entry. */
function chooseFormat(formats:readonly AudioNativeSampleFormat[],reference:AudioNativeSampleFormat,swap:boolean):AudioNativeSampleFormat {
  if(formats.length===1)return formats[0]!;
  const ordered=nativeSampleFormats.filter(format=>formats.includes(format)),list=swap?swapFormats(ordered,reference):ordered;
  return list.reduce((best,format)=>formatScore(format,reference)<=formatScore(best,reference)?format:best);
}
const frozenPackets=(packets:AudioPacketChange):AudioPacketChange=>Object.freeze({...(packets.selection?{selection:Object.freeze({...packets.selection})}:{}),...(packets.reframe!==undefined?{reframe:packets.reframe}:{}),...(packets.leading?{leading:Object.freeze({...packets.leading})}:{}),...(packets.trailing?{trailing:Object.freeze({...packets.trailing})}:{})});
/**
 * Splits a chain at the commas libavfilter's graph parser treats as filter separators: av_get_token keeps '\\'-escaped characters and
 * '...'-quoted runs inside one filter's name or arguments. Tokens stay raw; each descriptor interprets (or refuses) escapes and quotes.
 */
export function splitAudioFilterChain(description:string):string[] {
  const tokens:string[]=[];let start=0;
  for(let at=0;at<description.length;at++){
    const c=description[at];
    if(c==='\\')at++;
    else if(c==='\''){const close=description.indexOf('\'',at+1);at=close<0?description.length:close;}
    else if(c===','){tokens.push(description.slice(start,at));start=at+1;}
  }
  tokens.push(description.slice(start));
  return tokens;
}
/** Compiles a bounded single-input audio chain from the registered descriptors. No graph labels or multiple chains. */
export function compileAudioFilterChain(description: string, negotiation: { readonly outputSampleFormat?: AudioSampleFormat; readonly outputConversion?: boolean; readonly rateOutputSampleFormat?:AudioSampleFormat } = {}): AudioFilterChain {
  // outputConversion blocks the encoder merge across a channel converter.
  // rateOutputSampleFormat retains the encoder constraint when outputHint names its floating matrix intermediate.
  const outputHint = negotiation.outputSampleFormat ?? 's32',encoderNamed=negotiation.outputSampleFormat!==undefined,outputConversion=negotiation.outputConversion===true,rateOutputHint=negotiation.rateOutputSampleFormat??outputHint;
  if (!sampleFormats.includes(outputHint)||!sampleFormats.includes(rateOutputHint)) throw new AudioFilterError('Unsupported output sample format hint');
  if (!description || description.length > 4096) throw new AudioFilterError('Invalid audio filter description length');
  const tokens = splitAudioFilterChain(description);
  if (tokens.length > 32) throw new AudioFilterError('Audio filter chain exceeds node limit');
  const steps: AudioFilterStep[] = [],nodes:Descriptor[]=[];
  for (const token of tokens) {
    const text = token.trim(),equals=text.indexOf('='),descriptor=descriptors.get(equals<0?text:text.slice(0,equals));
    const name=equals<0?text:text.slice(0,equals);
    // Two-input filters: Native rejects them in a simple filtergraph (exactly 1 input and 1 output); they run in -filter_complex graphs.
    if(!descriptor&&(name==='sidechaincompress'||name==='sidechaingate'))throw new AudioFilterError(`Unsupported audio filter: ${text} (${name} has a main and a sidechain input; a simple filtergraph needs exactly 1 input and 1 output, so use -filter_complex)`);
    if(!descriptor)throw new AudioFilterError(`Unsupported audio filter: ${text}`);
    steps.push(descriptor.parse(text) as AudioFilterStep);nodes.push(descriptor);
  }
  const sets=steps.map((step,index)=>{
    const set=nodes[index]!.formats?.(step)??'all';
    if(listed(set)&&(!set.length||new Set(set).size!==set.length||!set.every(format=>nativeSampleFormats.includes(format))))throw new Error(`Invalid audio filter format list: ${step.name}`);
    // A restricting or pinning string is checked by no merge model: a new filter returns its native list as an array.
    if(!listed(set)&&set!=='all'&&!approximations.has(step.name))throw new Error(`Invalid audio filter format set: ${step.name}`);
    return set;
  });
  let maxBytesPerSample = 0, outputSampleFormat: 'flt' | 'dbl' | 'integer' | null = null;
  for(const [index,step]of steps.entries()){
    const precision=nodes[index]!.precision?.(step),set=sets[index]!;
    if(precision){maxBytesPerSample=Math.max(maxBytesPerSample,precision.bytesPerSample);outputSampleFormat=precision.kind;}
    else if(listed(set))maxBytesPerSample=Math.max(maxBytesPerSample,...set.map(format=>nativeWidths[base(format)]!));
  }
  const capabilities=Object.freeze(steps.map((step,index)=>capabilitiesOf(nodes[index]!,step)));
  // Channel-changing steps fix their output layout; every later step sees it.
  const layouts:readonly (AudioChannelLayout|null)[]=steps.map((step,index)=>{
    const layout=nodes[index]!.outputLayout?.(step)??null;
    if(layout&&(!Number.isSafeInteger(layout.channels)||layout.channels<1||typeof layout.channelLayout!=='string'||(layout.mask!==null&&typeof layout.mask!=='bigint')))throw new Error(`Invalid audio filter declaration: ${step.name} output layout`);
    return layout;
  });
  /** Input channel count of each step, then the chain's output count. */
  const channelsAt=(inputChannels:number)=>{const result=[inputChannels];for(const layout of layouts)result.push(layout?.channels??result.at(-1)!);return result;};
  // Timestamp selection is proven only beside stateless, rate-preserving steps: other neighbours rewrite or generate timestamps.
  const clockIndex=nodes.findIndex(node=>node.clock===true),clocked=clockIndex>=0;
  // A Native-frame step sees the decoder's frames only through stateless steps; other steps would have to reproduce Native frame boundaries first.
  for(const [index,node]of nodes.entries())if(node.nativeFrames===true){const other=steps.findIndex((_,earlier)=>earlier<index&&!capabilities[earlier]!.stateless);if(other>=0)throw new AudioFilterError(`${steps[index]!.name} after the ${steps[other]!.name} filter is not implemented`);}
  // When every clock step is a converter (aresample retimes Native frames and selects nothing by time), stream steps that emit only their
  // input's samples may sit beside it: the retimed path runs the real frames through the whole chain and muxes them as they come.
  const convertersOnly=nodes.every(node=>node.clock!==true||node.converter===true);
  if(clocked){const other=steps.findIndex((_,index)=>nodes[index]!.clock!==true&&(!capabilities[index]!.stateless||capabilities[index]!.changesRate)&&!(convertersOnly&&!capabilities[index]!.changesRate&&!capabilities[index]!.generatesOutput));if(other>=0)throw new AudioFilterError(`${steps[clockIndex]!.name} with the ${steps[other]!.name} filter is not implemented`);}
  // An automatic rate conversion in front of a step lands where Native's negotiation puts it only at the chain input or after a fixed rate.
  for(const [index,step]of steps.entries()){
    const rate=nodes[index]!.automaticInputRate?.(step);
    if(rate!==undefined&&index>0&&nodes[index-1]!.outputRate?.(steps[index-1]!)!==rate)throw new AudioFilterError(`${step.name} after ${steps[index-1]!.name} is not implemented: Native's automatic ${rate} Hz conversion would sit earlier in the chain (put ${step.name} first, or after a filter with a fixed ${rate} Hz output)`);
  }
  // A step that waits for the end of its input never ends after a step that may emit samples without end.
  const endless=steps.findIndex((step,index)=>nodes[index]!.unbounded?.(step)===true);
  if(endless>=0){const waiting=steps.findIndex((_,index)=>index>endless&&nodes[index]!.buffersInput===true);if(waiting>=0)throw new AudioFilterError(`${steps[waiting]!.name} after the endless ${steps[endless]!.name} is not implemented`);}
  // Lines printed while frames pass in two instances interleave as Native schedules the filters, which the chain does not model.
  const frameLoggers=steps.filter((_,index)=>nodes[index]!.logs==='frame');
  if(frameLoggers.length>1)throw new AudioFilterError(`More than one frame-logging filter (${frameLoggers.map(step=>step.name).join(', ')}) in a chain is not implemented`);
  const loggingIndex=nodes.findIndex(node=>node.logs!==undefined);
  /** avfilter_graph_free frees graph->filters[0] and swaps the last filter into its slot: instance 0, then the last down to instance 1. */
  const freeOrder=steps.length?[0,...steps.map((_,index)=>steps.length-1-index).filter(index=>index>0)]:[];
  // Generated packets are a count change: without count() the PCM range stops at the input count and silently cuts the tail.
  const tail=steps.findIndex((_,index)=>capabilities[index]!.generatesOutput&&!nodes[index]!.count);
  if(tail>=0)throw new Error(`Invalid audio filter declaration: ${steps[tail]!.name} generates output without count()`);
  const listedChain=sets.some(listed),converters=nodes.map(node=>node.converter===true),converterPicks=new Map<string,AudioSampleFormat>();
  // Native lists for the merge model; the string vocabulary maps to the lists it approximates.
  const natives=steps.map((step,index):readonly AudioNativeSampleFormat[]=>{
    const set=sets[index]!;
    if(listed(set))return set;
    return nodes[index]!.nativeFormats?.(step)??(set==='all'?nativeSampleFormats:set==='planar'?nativeSampleFormats.filter(format=>format.endsWith('p')):set==='integer'?nativeSampleFormats.filter(format=>['u8','s16','s32'].includes(base(format))):[set]);
  });
  const contexts:readonly AudioNegotiation[]=steps.map((_,index)=>{
    // A merged set extends backwards through 'all'/'planar' steps and forwards through every unpinned step.
    let planarNeighbour:string|null=null;
    for(let before=index-1;before>=0&&(sets[before]==='all'||sets[before]==='planar');before--)if(sets[before]==='planar'){planarNeighbour=steps[before]!.name;break;}
    for(let after=index+1;planarNeighbour===null&&after<steps.length&&pinned(sets[after]!)===null;after++)if(sets[after]==='planar')planarNeighbour=steps[after]!.name;
    return Object.freeze({outputHint,nextPinned:sets.slice(index+1).map(pinned).find(format=>format!==null)??null,planarNeighbour});
  });
  /** Native pick for an array set: the input when listed; otherwise a converter feeds the list, merged forwards until a later list or the encoder shares nothing. */
  const listedPick=(index:number,input:AudioSampleFormat):AudioSampleFormat=>{
    if(!sampleFormats.includes(input))throw new AudioFilterError('Invalid format negotiation input');
    const list=natives[index]!;
    let pick:AudioNativeSampleFormat=input;
    // A converter's output link never merges with its input link; reduce_formats gives it the input format when its merged list holds it.
    if(!list.includes(input)||converters[index]){
      let candidates=list,open=true;
      // A later converter takes every format on its input link, which ends this segment before the encoder.
      for(let after=index+1;open&&after<steps.length;after++){if(converters[after]){open=false;break;}const common=natives[after]!.filter(format=>candidates.includes(format));if(common.length)candidates=common;else open=false;}
      if(open&&!outputConversion&&candidates.includes(outputHint))candidates=[outputHint];
      pick=converters[index]&&candidates.includes(input)?input:chooseFormat(candidates,input,true);
    }
    if(!sampleFormats.includes(pick))throw new AudioFilterError(`${steps[index]!.name} with ${input} input negotiates ${pick}, which is not implemented`);
    return pick as AudioSampleFormat;
  };
  const negotiate=(index:number,input:AudioSampleFormat):AudioSampleFormat=>{
    const node=nodes[index]!,set=sets[index]!;
    if(node.negotiate)return node.negotiate(steps[index]!,input,contexts[index]!);
    if(converters[index]){const memo=converterPicks.get(`${index}:${input}`);if(memo)return memo;}
    if(listed(set))return listedPick(index,input);
    return set==='planar'?`${packed(input)}p` as AudioSampleFormat:pinned(set)??input;
  };
  /** Native linear negotiation (query_formats, then pick_formats): format lists merge along links from left to right and a converter starts a new segment.
   * inputFirst: the source format merges before the filters (no input trim); otherwise after them (an input atrim sits between). merged: the encoder format merges last.
   */
  const simulate=(input:AudioSampleFormat,inputFirst:boolean,merged:boolean)=>{
    const segments:{formats:readonly AudioNativeSampleFormat[];readonly members:number[]}[]=inputFirst?[{formats:[input],members:[]}]:[];
    for(const [index,list]of natives.entries()){
      const current=segments.at(-1),common=current&&!converters[index]?list.filter(format=>current.formats.includes(format)):[];
      if(current&&common.length){current.formats=common;current.members.push(index);}
      else segments.push({formats:list,members:[index]});
    }
    const first=segments[0];
    if(!inputFirst){if(first?.formats.includes(input)&&!converters[first.members[0]!])first.formats=[input];else segments.unshift({formats:[input],members:[]});}
    const last=segments.at(-1)!;
    if(merged&&last.formats.includes(outputHint))last.formats=[outputHint];
    // A converter fed one format keeps it when its merged output list holds it (reduce_formats runs before swap and pick).
    let reference:AudioNativeSampleFormat=input,single=true;
    return segments.map(segment=>{const converter=segment.members.length>0&&converters[segment.members[0]!]===true,format=converter&&single&&segment.formats.includes(reference)?reference:chooseFormat(segment.formats,reference,single);reference=format;single=segment.formats.length===1;return {format,members:segment.members};});
  };
  // In a chain with an array set, every step that is not transparent must work in the native pick's sample type, with and without an input trim
  // (which merges the source format last), or the chain refuses. The pre-registry rules assume a later list merges or pins; a list that blocks the encoder merge is only modelled here.
  const verified=new Set<string>(),owner=steps.findIndex((_,index)=>listed(sets[index]!)),opaque=steps.map((_,index)=>sets[index]!=='all'&&nodes[index]!.transparent!==true);
  const verify=(input:AudioSampleFormat,local:readonly AudioSampleFormat[])=>{
    for(const inputFirst of [true,false])for(const {format,members}of simulate(input,inputFirst,!outputConversion)){
      const member=members.find(index=>opaque[index]&&base(format)!==packed(local[index]!));
      if(member===undefined)continue;
      const name=listed(sets[member]!)?steps[member]!.name:steps[members.find(index=>listed(sets[index]!))??owner]!.name;
      throw new AudioFilterError(`${name} with ${input} input requires unimplemented format negotiation`);
    }
  };
  const walkCounts=(inputSamples:bigint,inputRate:number|undefined,options:AudioCountOptions,visit?:(index:number,samples:bigint,rate:number|undefined,change:AudioCountChange|undefined)=>void)=>{
    const insertion=options.rateBoundary;
    if(typeof inputSamples!=='bigint'||inputSamples<0n)throw new AudioFilterError('Invalid input sample count');
    const boundary=insertion?{...insertion}:undefined;
    if(boundary&&(!Number.isInteger(boundary.beforeStep)||boundary.beforeStep<0||boundary.beforeStep>steps.length||![boundary.inputRate,boundary.outputRate].every(rate=>Number.isInteger(rate)&&rate>0&&rate<=2147483647)))throw new AudioFilterError('Invalid count rate boundary');
    let count=inputSamples,rate=inputRate,origin=options.origin,channels=options.channels,span=options.span;
    if(origin!==undefined&&origin!==null&&typeof origin!=='bigint')throw new AudioFilterError('Invalid count clock origin');
    const buffers:number[]=[],stages:AudioFilterCountStage[]=[];
    for(let index=0;index<=steps.length;index++){
      if(boundary?.beforeStep===index){
        if(rate!==boundary.inputRate)throw new AudioFilterError('Count rate boundary does not match filter input rate');
        const inputSamples=count,inputOrigin=origin;count=resampledSampleCount(count,boundary.inputRate,boundary.outputRate);rate=boundary.outputRate;
        if(origin!==undefined&&origin!==null)origin=rescale(origin,{num:1n,den:BigInt(boundary.inputRate)},{num:1n,den:BigInt(boundary.outputRate)});
        stages.push(Object.freeze({step:null,inputSamples,outputSamples:count,inputRate:boundary.inputRate,outputRate:rate,...(inputOrigin!==undefined?{inputOrigin}:{}),...(origin!==undefined?{outputOrigin:origin}:{})}));
        span=undefined;
      }
      const step=steps[index];if(!step)continue;
      const node=nodes[index]!,before=count,rateBefore=rate,inputOrigin=origin,change=node.count?.(step,count,rate,{...options,origin,channels,span});
      // Input frame boundaries are known only up to the first step that may regroup them.
      if(!capabilities[index]!.stateless||change?.packets)span=undefined;
      visit?.(index,before,rateBefore,change);
      if(change){buffers.push(...change.buffers);count=change.samples;if(change.origin!==undefined){if(change.origin!==null&&typeof change.origin!=='bigint')throw new AudioFilterError('Invalid filter count clock origin');origin=change.origin;}}
      rate=node.outputRate?.(step)??rate;
      const changed=layouts[index];if(changed&&channels!==undefined)channels=changed.channels;
      stages.push(Object.freeze({step,inputSamples:before,outputSamples:count,inputRate:rateBefore,outputRate:rate,...(inputOrigin!==undefined?{inputOrigin}:{}),...(origin!==undefined?{outputOrigin:origin}:{}),...(change?.packets?{packets:frozenPackets(change.packets)}:{})}));
    }
    return Object.freeze({samples:count,buffers:Object.freeze(buffers),stages:Object.freeze(stages),...(origin!==undefined?{origin}:{})});
  };
  const planCounts=(inputSamples:bigint,inputRate?:number,options:AudioCountOptions={})=>walkCounts(inputSamples,inputRate,options);
  const targets = (input: AudioSampleFormat, start=0): AudioSampleFormat[] => {
    // Native negotiates a channel conversion after the chain into the converter's output link together with the encoder format.
    const converter=steps.findIndex((_,index)=>converters[index]);
    if(outputConversion&&converter>=0)throw new AudioFilterError(`${steps[converter]!.name} with ${input} input requires unimplemented format negotiation`);
    // A converter's pick depends on whether its input link is fed one format while formats reduce, which the segment model knows:
    // a whole-chain negotiation takes converter picks from it and remembers them for per-step queries.
    const segmentFormats:AudioNativeSampleFormat[]=[];
    if(start===0&&converter>=0)for(const segment of simulate(input,true,!outputConversion))for(const index of segment.members)segmentFormats[index]=segment.format;
    let current = input;
    const result=steps.slice(start).map((_,localIndex)=>{
      const index=start+localIndex;
      if(start===0&&converters[index]){
        const pick=segmentFormats[index]!;
        if(!sampleFormats.includes(pick))throw new AudioFilterError(`${steps[index]!.name} with ${current} input negotiates ${pick}, which is not implemented`);
        converterPicks.set(`${index}:${current}`,pick as AudioSampleFormat);
        return current=pick as AudioSampleFormat;
      }
      return current=negotiate(index,current);
    });
    if(listedChain&&start===0&&!verified.has(input)){verify(input,result);verified.add(input);}
    return result;
  };
  // Value paths (AudioValuePath): every later step only converts or moves samples, and the encoder format is the caller's, with no channel conversion after the chain.
  const preserving=steps.map((_,index)=>sets[index]==='all'||nodes[index]!.transparent===true||nodes[index]!.valuePreserving===true);
  const valuePath=(index:number,input:AudioSampleFormat):AudioValuePath=>{
    if(!encoderNamed||outputConversion||preserving.slice(index+1).some(value=>!value))return null;
    return Object.freeze([...targets(input,index).slice(1),outputHint]);
  };
  const checks=steps.map((step,index)=>nodes[index]!.constraint?.(step)??null),constrained=steps.find((_,index)=>checks[index]!==null);
  const validateConstraints=(initial:Pick<AudioPadFormat,'sampleRate'|'channels'|'channelLayout'>,insertion?:AudioStreamInsertion)=>{
    let rate=initial.sampleRate,channels=initial.channels,layout=initial.channelLayout;
    for(const [index,step]of steps.entries()){
      if(insertion?.beforeStep===index&&insertion.outputFormat){rate=insertion.outputFormat.sampleRate;channels=insertion.outputFormat.channels;layout=insertion.outputFormat.channelLayout;}
      checks[index]?.({sampleRate:rate,channels,channelLayout:layout});
      rate=nodes[index]!.outputRate?.(step)??rate;
      const changed=layouts[index];if(changed){channels=changed.channels;layout=changed.channelLayout;}
    }
  };
  const applyRange=(frame:AudioFrameData,options:AudioFilterApplyOptions,start:number,end:number):AudioFrameData=>{
      options.signal?.throwIfAborted();
      const planar=frame.sampleFormat.endsWith('p'),base=planar?frame.sampleFormat.slice(0,-1):frame.sampleFormat;
      const total=frame.samples*frame.channels*(widths[base]??0);
      if(!Object.hasOwn(widths,base)||!Number.isSafeInteger(frame.samples)||frame.samples<=0||!Number.isSafeInteger(frame.channels)||frame.channels<=0||!Number.isSafeInteger(frame.sampleRate)||frame.sampleRate<=0||!Number.isSafeInteger(total)||frame.planes.length!==(planar?frame.channels:1))throw new AudioFilterError('Invalid audio filter frame');
      if(!Number.isSafeInteger(options.maxFrameBytes)||options.maxFrameBytes<=0||total>options.maxFrameBytes)throw new AudioFilterError('Audio filter frame exceeds allocation limit');
      for(let channel=0;channel<frame.planes.length;channel++){options.signal?.throwIfAborted();const plane=frame.planes[channel];if(!(plane instanceof Uint8Array)||plane.length!==frame.samples*(planar?1:frame.channels)*widths[base]!)throw new AudioFilterError('Invalid audio filter plane');}
      let current = frame;
      const formats = targets(frame.sampleFormat as AudioSampleFormat,start);
      for (const [index,step] of steps.slice(start,end).entries()) {
        options.signal?.throwIfAborted();
        const node=nodes[start+index]!;
        if(!node.apply)throw new AudioFilterError(`${step.name} requires stream processing`);
        current=node.apply(step,current,formats[index]!,options);
      }
      return current;
  };
  return Object.freeze({
    steps: Object.freeze(steps), maxBytesPerSample, outputSampleFormat, nativeFormatLists:listedChain,
    outputLayout:layouts.reduce<AudioChannelLayout|null>((last,layout)=>layout??last,null),
    maxChannels(inputChannels:number):number{if(!Number.isSafeInteger(inputChannels)||inputChannels<1)throw new AudioFilterError('Invalid channel count');return Math.max(...channelsAt(inputChannels));},
    validateInputFormat:validateConstraints,clocked,retimes:nodes.some(node=>node.retime===true),nativeFrames:nodes.some(node=>node.nativeFrames===true),
    retimingStep:steps.filter((_,index)=>nodes[index]!.retime===true).at(-1)?.name??null,contentTiming:nodes.some(node=>node.contentTiming===true),unbounded:endless>=0?steps[endless]!.name:null,converter:steps.filter((_,index)=>converters[index]).at(-1)?.name??null,logging:loggingIndex<0?null:steps[loggingIndex]!.name,
    untimedLogging:steps.find((_,index)=>nodes[index]!.logs!==undefined&&nodes[index]!.retime!==true)?.name??null,
    endReport:steps.find((_,index)=>nodes[index]!.reportsAtEnd===true)?.name??null,
    automaticInputRate:(()=>{const rate=steps.length?nodes[0]!.automaticInputRate?.(steps[0]!):undefined;return rate===undefined?null:Object.freeze({step:steps[0]!.name,rate});})(),
    reframes:capabilities.some(capability=>capability.reframes),
    maxBufferedSamples:Math.max(0,...steps.map((step,index)=>nodes[index]!.bufferedSamples?.(step)??0)),
    planSamples:planCounts,
    outputSamples(inputSamples:bigint,inputRate?:number,options?:AudioCountOptions):bigint {return planCounts(inputSamples,inputRate,options).samples;},
    requiredBufferSamples(inputSamples:bigint,inputRate?:number,options?:AudioCountOptions){return planCounts(inputSamples,inputRate,options).buffers;},
    packetSections(inputSamples:bigint,inputSpan:bigint,inputRate?:number,configuredInput?:boolean,channels?:number,origin?:bigint|null){
      if(inputSamples<0n||inputSpan<1n)throw new AudioFilterError('Invalid packet section input');
      let sections:AudioPacketSection[]=inputSamples?[{samples:inputSamples,span:inputSpan}]:[];
      const plan=planCounts(inputSamples,inputRate,{configuredInput,channels,origin,span:inputSpan});
      for(const stage of plan.stages){
        const count=stage.outputSamples,change=stage.packets;
        if(!change&&stage.inputSamples===stage.outputSamples)continue;
        const {selection,reframe,leading,trailing}=change??{};
        if(selection)sections=[...clipAudioPacketSections(sections,selection.start,selection.samples)];
        if(reframe!==undefined)sections=count?[{samples:count,span:reframe}]:[];
        if(leading)sections.unshift({samples:leading.samples,span:leading.span});
        if(trailing)sections.push({samples:trailing.samples,span:trailing.span});
        if(sections.reduce((sum,section)=>sum+section.samples,0n)!==count)throw new AudioFilterError(`${stage.step!.name} packet sections disagree with its sample count`);
      }
      return Object.freeze(sections.map(section=>Object.freeze(section)));
    },
    outputPacketSamples(inputSpan:bigint,inputRate?:number):bigint {
      let span=inputSpan,rate=inputRate;
      for(const [index,step]of steps.entries()){const node=nodes[index]!;span=node.packetSpan?.(step,rate)??span;rate=node.outputRate?.(step)??rate;}
      return span;
    },
    outputSampleRate(inputRate: number): number { return steps.reduce((rate,step,index)=>nodes[index]!.outputRate?.(step)??rate,inputRate); },
    requiresScalarRounding(input: AudioSampleFormat): boolean {
      // A converter rounds its own float-to-integer output with the profile it is given (aresample's swr conversions).
      let current = input, required = false;
      for (const [index,target] of targets(input).entries()) { if (!converters[index] && !isInteger(current) && isInteger(target)) required = true; current = target; }
      return required || (!isInteger(current) && isInteger(outputHint));
    },
    apply(frame:AudioFrameData,options:AudioFilterApplyOptions):AudioFrameData {
      validateConstraints(frame);
      const stream=nodes.findIndex(node=>!node.apply);if(stream>=0)throw new AudioFilterError(`${steps[stream]!.name} requires stream processing`);
      return applyRange(frame,options,0,steps.length);
    },
    resolvedSampleFormat(input:AudioSampleFormat){return targets(input).at(-1)??input;},
    negotiatedSampleFormats(input:AudioSampleFormat):readonly AudioSampleFormat[] {
      if(!sampleFormats.includes(input))throw new AudioFilterError('Invalid format negotiation input');
      return Object.freeze(targets(input));
    },
    rateBoundary(input:AudioSampleFormat,inputRate:number,outputRate:number,inputTrim=false):AudioRateBoundary|null {
      if(typeof inputTrim!=='boolean'||!sampleFormats.includes(input)||![inputRate,outputRate].every(rate=>Number.isInteger(rate)&&rate>0&&rate<=2147483647))throw new AudioFilterError('Invalid rate negotiation input');
      const formats=targets(input);
      let rate=inputRate,lastRateStep=-1;
      for(const [index,step]of steps.entries()){const fixed=nodes[index]!.outputRate?.(step);if(fixed!==undefined){rate=fixed;lastRateStep=index;}}
      if(rate===outputRate)return null;
      const blocking=capabilities.findIndex(capability=>!capability.rateConversion);
      if(blocking>=0)throw new AudioFilterError(`${steps[blocking]!.name} with sample rate conversion is not implemented`);
      // Rate constraints propagate backwards through format-preserving filters.
      // Each fixed output rate (asetrate) stops that propagation.
      let beforeStep=steps.length,source=formats.at(-1)??input,target=rateOutputHint;
      // Use the merged Native formats, not our packed per-step storage. Input
      // atrim merges source formats after the user filters; this can move a
      // converter in front of the trim and the first user filter.
      const nativeFormats:AudioNativeSampleFormat[]=Array(steps.length);
      for(const segment of simulate(input,!inputTrim,!outputConversion))for(const index of segment.members)nativeFormats[index]=segment.format;
      if(nativeFormats.at(-1)===rateOutputHint){
        for(let index=steps.length-1;index>lastRateStep;index--){
          const previous=index===0?input:nativeFormats[index-1]!,next=nativeFormats[index]!;
          if(previous!==next){beforeStep=index;source=index===0?input:formats[index-1]!;target=formats[index]!;break;}
        }
      }
      return Object.freeze({beforeStep,inputRate:rate,outputRate,inputFormat:source,outputFormat:target});
    },
    process(frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,insertion?:AudioStreamInsertion):AsyncIterable<AudioFrameData> {
      if(insertion&&(!Number.isInteger(insertion.beforeStep)||insertion.beforeStep<0||insertion.beforeStep>steps.length||typeof insertion.transform!=='function'))throw new AudioFilterError('Invalid stream insertion boundary');
      const snapshot=(format:AudioPadFormat|undefined)=>format?{...format,pts:format.pts?{value:format.pts.value,timeBase:{...format.pts.timeBase}}:null}:undefined;
      const boundary=insertion?{...insertion,...(insertion.outputFormat?{outputFormat:snapshot(insertion.outputFormat)!}:{})}:undefined;
      const initial=snapshot(options.inputFormat);
      if(initial)validateConstraints(initial,boundary);
      const checked:AsyncIterable<AudioFrameData>={async *[Symbol.asyncIterator](){let seen=false;for await(const frame of frames){seen=true;validateConstraints(frame,boundary);yield frame;}if(!seen&&!initial)throw new AudioFilterError(`${constrained!.name} constraints require a configured empty input format`);}};
      let stream=constrained?checked:frames,configured=initial;
      if(listedChain){
        // Negotiation refusals surface before any filter runs: up front for a configured input, otherwise at the first frame.
        if(initial)targets(initial.sampleFormat as AudioSampleFormat);
        const upstream=stream;
        stream={async *[Symbol.asyncIterator](){let first=true;for await(const frame of upstream){if(first){targets(frame.sampleFormat as AudioSampleFormat);first=false;}yield frame;}}};
      }
      const uninit:string[][]=steps.map(()=>[]);
      for(const [index,step]of steps.entries()){
        if(boundary?.beforeStep===index){stream=boundary.transform(stream);configured=snapshot(boundary.outputFormat);}
        const node=nodes[index]!,instance=`Parsed_${step.name}_${index}`;
        // A step without `logs` may still print lines as frames pass (replaygain's EOF summary in request_frame): they reach `log` at once.
        const stepOptions:AudioFilterProcessOptions=node.logs?{...options,stepLog:(message,phase)=>{if(phase==='uninit')uninit[index]!.push(message);else options.log?.(instance,message);}}:options.log?{...options,stepLog:message=>options.log!(instance,message)}:options;
        if(node.stream)stream=node.stream(step,stream,stepOptions,configured,format=>targets(format,index)[0]!,format=>boundary&&boundary.beforeStep>index?null:valuePath(index,format));
        else{
          const upstream=stream;
          stream=(async function*(){for await(const frame of upstream)yield applyRange(frame,options,index,index+1);})();
        }
        if(configured){
          const sampleFormat=targets(configured.sampleFormat as AudioSampleFormat,index)[0]??configured.sampleFormat;
          const changed=layouts[index];
          configured={...(node.configure?.(step,configured)??configured),sampleFormat,...(changed?{channels:changed.channels,channelLayout:changed.channelLayout}:{})};
        }
      }
      const output=boundary?.beforeStep===steps.length?boundary.transform(stream):stream;
      if(loggingIndex<0)return output;
      // uninit runs when the graph is freed, after every frame: each instance's lines, in free order, once the output ends.
      // A consumer that stops after the last sample it needs (output time selection) closes the chain; uninit still runs then, but not after a failure.
      return (async function*(){
        let failed=false;
        try{yield* output;}catch(error){failed=true;throw error;}
        finally{if(!failed)for(const index of freeOrder)for(const message of uninit[index]!)options.log?.(`Parsed_${steps[index]!.name}_${index}`,message);}
      })();
    },
    parsedLog(){
      return Object.freeze(freeOrder.flatMap(index=>(nodes[index]!.parsedUninit?.(steps[index]!)??[]).map(message=>Object.freeze({instance:`Parsed_${steps[index]!.name}_${index}`,message}))));
    },
    capabilities,
    has(capability:keyof AudioFilterCapabilities):boolean {return capabilities.some(entry=>entry[capability]);},
    *reservations(input:Pick<AudioPadFormat,'sampleRate'|'channels'|'sampleFormat'>):Generator<AudioReservation,void,unknown> {
      const formats=targets(input.sampleFormat as AudioSampleFormat),channels=channelsAt(input.channels);let rate=input.sampleRate;
      for(const [index,step]of steps.entries()){
        const node=nodes[index]!;
        const sampleFormat=index?formats[index-1]!:input.sampleFormat as AudioSampleFormat;
        yield node.reserve?.(step,{sampleRate:rate,channels:channels[index]!,sampleFormat,workingFormat:formats[index]!,outputPath:valuePath(index,sampleFormat)})??noReservation;
        rate=node.outputRate?.(step)??rate;
      }
    },
    plannedReservations(input:Pick<AudioPadFormat,'sampleRate'|'channels'|'sampleFormat'>,plan:AudioReservationPlan):readonly AudioPlannedReservation[] {
      const {samples,...options}=plan,formats=targets(input.sampleFormat as AudioSampleFormat),channels=channelsAt(input.channels),entries:AudioPlannedReservation[]=[];
      walkCounts(samples,input.sampleRate,options,(index,before,rate,change)=>{
        const step=steps[index]!,sampleFormat=index?formats[index-1]!:input.sampleFormat as AudioSampleFormat,reservation=nodes[index]!.reserve?.(step,{sampleRate:rate!,channels:channels[index]!,sampleFormat,workingFormat:formats[index]!,outputPath:options.rateBoundary&&options.rateBoundary.beforeStep>index?null:valuePath(index,sampleFormat),samples:before,configuredInput:options.configuredInput===true})??noReservation;
        entries.push(Object.freeze({step,reservation,countBuffers:Object.freeze([...(change?.buffers??[])])}));
      });
      return Object.freeze(entries);
    }
  });
}
