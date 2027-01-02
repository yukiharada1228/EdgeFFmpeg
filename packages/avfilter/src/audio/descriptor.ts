import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import type {AudioConversionOptions,AudioSampleFormat,RemixArithmetic} from '@edge-ffmpeg/swresample';
import type {AudioPadFormat} from '../pad-checkpoint.js';
export class AudioFilterError extends Error {}
export interface AudioFilterStepBase {readonly name:string}
/** Conversion limits plus the explicit scalar arithmetic profile for multiply-add kernels (pan's swresample matrix); default 'separate'. */
export interface AudioFilterApplyOptions extends AudioConversionOptions {readonly arithmetic?:RemixArithmetic}
/**
 * maxStateBytes bounds the frames and samples a buffering step (areverse, aloop) holds across its input.
 * `scalar` is -cpuflags 0: steps that call libavutil DSP with aarch64 NEON codelets (atempo's av_tx RDFT) run the C codelets instead.
 * cpuProfile: the reference's CPU dispatch for steps that model SIMD kernels (aresample): 'aarch64' (default) or 'scalar' (-cpuflags 0).
 */
export interface AudioFilterProcessOptions extends AudioFilterApplyOptions {readonly inputFormat?:AudioPadFormat;readonly maxStateBytes?:number;readonly scalar?:boolean;readonly cpuProfile?:'aarch64'|'scalar';
  /** Receives the av_log(AV_LOG_INFO) lines of logging steps (volumedetect, silencedetect) without their trailing newline, by filter instance
   * name (Parsed_<name>_<index>): frame lines as they are printed, then every uninit line once the chain's output ends, in the order
   * avfilter_graph_free frees the instances (AudioFilterChain.logging). */
  readonly log?:AudioFilterLog;
  /** Set by the chain for each stream step when `log` is given: 'frame' lines pass to `log` at once; 'uninit' lines of a `logs` step wait for the end of the chain. */
  readonly stepLog?:AudioFilterStepLog}
export type AudioFilterLog=(instance:string,message:string)=>void;
export type AudioFilterStepLog=(message:string,phase:'frame'|'uninit')=>void;
/** A channel-changing step's fixed output layout. `channelLayout` follows AudioFormatCheck naming ('mono', 'stereo', 'unspecified' for the
 * default layout of three or more channels, '<n> channels' for an unspecified order, otherwise native's name for the mask);
 * `mask` is the native-order mask, null for an unspecified order.
 */
export interface AudioChannelLayout {readonly channels:number;readonly channelLayout:string;readonly mask:bigint|null}
/** Per-step facts consumers query instead of filter names. stateless and changesRate follow from apply and outputRate; stream-only and output-generating steps always reframe. */
export interface AudioFilterCapabilities {
  /** Emits packets beyond its input's, including from a configured empty input (apad tail, adelay silence). */
  readonly generatesOutput:boolean;
  /** Output counts, frame boundaries, cross-frame state or timestamp-dependent samples: output time selection (PCM and FLAC) follows the filter instead of narrowing its input. Implied for stream-only and output-generating steps; a stateless apply() that reads pts must declare it. */
  readonly reframes:boolean;
  /** Allocates new output frames: one frame-producing stage in the PCM memory plan. Required when reserve() declares frames. */
  readonly allocatesFrames:boolean;
  /** Explicit format constraint: automatic rate conversion is negotiated inside the chain (rateBoundary). */
  readonly formatConstraint:boolean;
  /** Accepts automatic sample-rate conversion; false makes rateBoundary() fail explicitly. */
  readonly rateConversion:boolean;
  /** FLAC only: pinned evidence covers this step between FLAC input and output time selection. PCM paths rely on `reframes`. Derived false without `flacInput`. */
  readonly timeSelection:boolean;
  /** FLAC only: pinned evidence covers this step on FLAC input; false makes the FLAC path refuse the chain before decoding. Declared, default false. */
  readonly flacInput:boolean;
  /** apply() handles this step frame by frame; false requires process(). */
  readonly stateless:boolean;
  /** Fixes its output sample rate. */
  readonly changesRate:boolean;
}
export type AudioFilterDeclaredCapabilities = Omit<AudioFilterCapabilities,'stateless'|'changesRate'|'flacInput'>&{readonly flacInput?:boolean};
/** Origin in sample-rate ticks for a contiguous input clock; null means missing PTS, omitted means unknown.
 * `span` is the input packet span (samples per input frame) reaching this step when the caller plans packet sections and every earlier step keeps frame boundaries; omitted means unknown.
 */
export interface AudioCountContext {readonly origin?:bigint|null|undefined;readonly configuredInput?:boolean|undefined;readonly channels?:number|undefined;readonly span?:bigint|undefined}
export interface AudioPacketRun {readonly samples:bigint;readonly span:bigint}
/** Packet-boundary effect of one step, applied in order: select a sample interval, regroup every sample into `reframe`-sample packets, then prepend `leading`, then append `trailing`. */
export interface AudioPacketChange {readonly selection?:{readonly start:bigint;readonly samples:bigint};readonly reframe?:bigint;readonly leading?:AudioPacketRun;readonly trailing?:AudioPacketRun}
export interface AudioCountChange {readonly origin?:bigint|null;readonly samples:bigint;readonly buffers:readonly number[];readonly packets?:AudioPacketChange}
/** A native sample format, including the 64-bit integer formats no chain step implements (a negotiation that picks one fails explicitly). */
export type AudioNativeSampleFormat = AudioSampleFormat|'s64'|'s64p';
/** Native format set. An array is the filter's native list (FILTER_SAMPLEFMTS / query_formats order, one entry for a pinned format):
 * the chain then reproduces native merging with its neighbours and the encoder, and fails explicitly where it cannot.
 * 'all' merges both neighbours. The other strings are the pre-registry vocabulary ('planar'/'integer' restrict the merged set, a sample format pins it):
 * only adelay, aformat and volume may return them, because no native merge model checks them.
 */
export type AudioFormatSet = 'all'|'planar'|'integer'|AudioSampleFormat|readonly AudioNativeSampleFormat[];
export interface AudioNegotiation {
  /** Encoder format hint (s32 for direct API use). */
  readonly outputHint:AudioSampleFormat;
  /** Format pinned by the nearest later step; null when only merging steps follow. */
  readonly nextPinned:AudioSampleFormat|null;
  /** Name of a planar-only step sharing this step's merged format set, or null. */
  readonly planarNeighbour:string|null;
}
/** `channelLayout` is the stream's layout name. Without a container mask, or with the default mask for the channel count, it is 'mono', 'stereo',
 * 'unspecified' (a guessed default of 3 or more channels) or '<n> channels' (an unguessed layout, -guess_layout_max).
 * A WAV/W64 WAVEFORMATEXTENSIBLE mask that is not the default for its channel count arrives under native's name for that mask instead
 * (av_channel_layout_describe: '2 channels (FL+FC)', 'downmix', '3.0(back)'), so a check for 'stereo' refuses it.
 */
export type AudioFormatCheck = (format:Pick<AudioPadFormat,'sampleRate'|'channels'|'channelLayout'>)=>void;
/** Rate, channel count and negotiated input format at this step (channels change only after an outputLayout step).
 * `samples` is the step's planned input count when the caller knows it (PCM plan, with `configuredInput`); absent, reserve for any input length (FLAC streaming).
 */
export interface AudioReservationContext {readonly sampleRate:number;readonly channels:number;readonly sampleFormat:AudioSampleFormat;readonly samples?:bigint|undefined;readonly configuredInput?:boolean|undefined;
  /** The format this step works in and emits (what `negotiated(sampleFormat)` returns in stream()), so a step can refuse a format-dependent configuration before output opens. */
  readonly workingFormat?:AudioSampleFormat|undefined;
  /** Where this step's output values go (AudioValuePath); absent or null: they reach the caller or later arithmetic unquantized. */
  readonly outputPath?:AudioValuePath|undefined}
/** The sample formats a step's output is converted through, in order, with no other change to its values, ending at the encoder format the chain was
 * compiled for. Null when a later step changes values, a channel conversion follows the chain, or the caller named no encoder format (direct API use).
 * A step whose exact native output is unknown within a bound (platform libm results) may emit any admissible value whose conversions along this path
 * agree for every admissible value.
 */
export type AudioValuePath = readonly AudioSampleFormat[]|null;
/** Resident memory a step holds across a downstream yield; the only memory declaration both planners read.
 * The FLAC helper reserves it directly. The PCM plan gives every allocatesFrames step (or two declared frames) one frame-producing stage,
 * and reserves the buffers and state that the step's own count().buffers slots do not already hold.
 */
export interface AudioReservation {
  /** Output frames retained across a downstream yield: one maxFrameBytes slot each (FLAC), half a frame-producing stage each (PCM). */
  readonly frames:number;
  /** Per-channel sample buffers at the widest chain sample width, each bounded by one frame allocation. */
  readonly buffers:readonly {readonly samples:number;readonly copies:number}[];
  /** Exact state bytes outside frames (delay rings, histories), bounded by one frame allocation. */
  readonly stateBytes:bigint;
}
/** One filter. Hooks are methods so a typed descriptor registers under the step-erased chain type.
 * Every descriptor needs exactly one of apply or stream; omitted hooks mean: no rate, count, packet, buffer, precision or format effect.
 */
export interface AudioFilterDescriptor<S extends AudioFilterStepBase> {
  readonly name:S['name'];
  /** Representative accepted tokens; the registry test checks each against every consumer's contract. */
  readonly examples:readonly string[];
  /** A trimmed chain token equal to `name` or starting with `name=`; returns a frozen step or throws. */
  parse(text:string):S;
  capabilities(step:S):AudioFilterDeclaredCapabilities;
  /** Fixed output sample rate (undefined: the input rate passes through); rate constraints do not propagate backwards across it. */
  outputRate?(step:S):number|undefined;
  /** The sample rate the step's input link requires (loudnorm's 192 kHz). Native negotiates an automatic aresample on the first link that
   * cannot take it; stream() converts its own input as that aresample would, so the chain refuses the step unless it is the first step or
   * follows a step whose fixed output rate already is this rate (anywhere else Native resamples earlier in the chain). */
  automaticInputRate?(step:S):number|undefined;
  /** Output count, retained sample buffers (PCM slots: two each, sized to the largest) and packet effect at the step's input rate. Sections must sum to `samples`.
   * Required for a step that declares generatesOutput: the generated packets are its count change.
   */
  count?(step:S,samples:bigint,rate:number|undefined,context:AudioCountContext):AudioCountChange;
  /** Fixed output packet span at the step input rate (undefined when the caller does not know it; replaygain's span is rate / 20). */
  packetSpan?(step:S,rate:number|undefined):bigint;
  /** Largest sample buffer held between input frames (AudioFilterChain.maxBufferedSamples). */
  bufferedSamples?(step:S):number;
  /** Intermediate width and arithmetic; the last non-null kind is the chain outputSampleFormat. Default for an array set: the widest listed width, no kind. */
  precision?(step:S):{readonly bytesPerSample:number;readonly kind:'flt'|'dbl'|'integer'}|null;
  /** Default 'all'. New filters return their native list as an array; 'all' only suits format-transparent filters (copies, reframing, padding, metadata).
   * Any other string compiles only for the pre-registry adelay, aformat and volume ('Invalid audio filter format set: <name>').
   */
  formats?(step:S):AudioFormatSet;
  /** Pre-registry only (adelay, volume): the native list that a string formats() approximates (volume: flt -> [flt,fltp]), read only to model native merging next to array sets. */
  nativeFormats?(step:S):readonly AudioNativeSampleFormat[];
  /** count() and stream() select by input timestamps (atrim): planners pass the input clock origin, output time is selected on the filtered clock,
   * and the chain refuses every other step that is not stateless or that changes the rate (AudioFilterChain.clocked).
   */
  readonly clock?:true;
  /** stream() rewrites timestamps frame by frame (asetpts), so its result depends on Native frame boundaries: callers feed Native frames,
   * select output time and mux on the actual frame timestamps, and never plan the clock from count() (AudioFilterChain.retimes). Requires clock.
   */
  readonly retime?:true;
  /** The step may emit samples without end (aloop loop=-1): callers refuse it unless the output carries a -frames, -t or -to bound,
   * and the chain refuses a later step that waits for the end of its input (AudioFilterChain.unbounded). */
  unbounded?(step:S):boolean;
  /** A converter (aresample): its input link takes every format, so its formats() list describes only its output link, which negotiation
   * merges with the later lists and the encoder and picks like a converter's output; it converts in stream() itself, with its own rounding. */
  readonly converter?:true;
  /** The step holds its whole input until the input ends (areverse), so it never follows an unbounded step. */
  readonly buffersInput?:true;
  /** Output frame boundaries and counts depend on the sample values (atempo's WSOLA alignment moves its input positions), so a planning pass
   * over silent frames of the same boundaries does not predict them: callers plan on the decoded input itself (AudioFilterChain.contentTiming). Requires retime. */
  readonly contentTiming?:true;
  /** The step prints analysis lines through AudioFilterProcessOptions.stepLog: 'uninit' only when the graph is freed (volumedetect), 'frame' also
   * while frames pass (silencedetect). Callers run it exactly once over the real input and forward `log`; a planning pass would print twice
   * (AudioFilterChain.logging). The chain refuses two 'frame' steps: how their lines interleave follows Native's filter scheduling. */
  readonly logs?:'frame'|'uninit';
  /** stream() prints lines through stepLog when its input ends, even for a configured input without frames (replaygain's request_frame runs
   * calc_replaygain at EOF). Without `logs` it keeps every output bound; callers that never pulled the chain drain it once (AudioFilterChain.endReport). */
  readonly reportsAtEnd?:true;
  /** Lines uninit prints for an instance that was created but never configured: ffmpeg's fg_create parses a simple graph once to find its
   * pads and frees it before the real graph exists (volumedetect: 'n_samples: 0'). Requires logs. */
  parsedUninit?(step:S):readonly string[];
  /** stream() output depends on the Native input frame boundaries (speechnorm's period analysis and per-frame scheduling): PCM callers feed input
   * packets at the Native packet span and every earlier step must keep Native frame boundaries (AudioFilterChain.nativeFrames).
   */
  readonly nativeFrames?:true;
  /** Output samples are input samples (copied, permuted, delayed or padded with silence), so the working sample format never changes values and the native merge model does not compare it. Implied by formats 'all'. */
  readonly transparent?:boolean;
  /** Output samples are input samples converted to the working format (aformat): later value paths (AudioValuePath) pass through it. Implied by transparent and formats 'all'. */
  readonly valuePreserving?:true;
  /** Pre-registry only (volume): output format from the negotiated input. The chain's own pick is the default: for an array, the native pick (the input when listed,
   * else the closest entry after merging with later lists and the encoder); the pinned format; the planar form for 'planar'; otherwise the input.
   * Chains with an array set check every result against the native merge model. Any other descriptor declaring it fails registration.
   */
  negotiate?(step:S,input:AudioSampleFormat,context:AudioNegotiation):AudioSampleFormat;
  /** Channel-changing steps (pan): the output layout, fixed by the step's options. The chain passes it to every later step's constraint,
   * count, reservation and configured format, and reports the last one as AudioFilterChain.outputLayout. Absent: channels and layout pass through.
   */
  outputLayout?(step:S):AudioChannelLayout|undefined;
  /** Stream format check at this step (rate after earlier outputRate steps, channels, layout name; see AudioFormatCheck), or null when the step constrains nothing.
   * Throw AudioFilterError for every input native would resample or remix implicitly; both CLI paths run it before opening output.
   */
  constraint?(step:S):AudioFormatCheck|null;
  /** Stateless frame transform to the negotiated `target`. Absent: '<name> requires stream processing'. */
  apply?(step:S,frame:AudioFrameData,target:AudioSampleFormat,options:AudioFilterApplyOptions):AudioFrameData;
  /** Stateful stream transform; `configured` is the empty-input format reaching this step, when known.
   * Frames arrive as the previous step produced them; `negotiated(frame.sampleFormat)` is the format this step must work in and emit (convertAudioFrame to it).
   * `outputPath(frame.sampleFormat)` is where the step's output values go (AudioValuePath); absent: null.
   */
  stream?(step:S,frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,configured:AudioPadFormat|undefined,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat,outputPath?:(input:AudioSampleFormat)=>AudioValuePath):AsyncIterable<AudioFrameData>;
  /** Configured format after the step; the chain then assigns the negotiated sample format. */
  configure?(step:S,format:AudioPadFormat):AudioPadFormat;
  /** Resident memory held across a downstream yield, read by the FLAC helper and the PCM plan. Absent or null: nothing. */
  reserve?(step:S,context:AudioReservationContext):AudioReservation|null;
}
export const sampleFormats:readonly string[]=['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp'];
/** Native enum order (ff_all_formats): converter merges sort a format list into it. */
export const nativeSampleFormats:readonly AudioNativeSampleFormat[]=['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp','s64','s64p'];
export const widths:Readonly<Record<string,number>>={u8:1,s16:2,s32:4,flt:4,dbl:8};
export const packed=(format:AudioSampleFormat):AudioSampleFormat=>format.endsWith('p')?format.slice(0,-1) as AudioSampleFormat:format;
export const isInteger=(format:AudioSampleFormat)=>['u8','s16','s32'].includes(packed(format));
export const noReservation:AudioReservation=Object.freeze({frames:0,buffers:Object.freeze([]),stateBytes:0n});
export const frameReservation:AudioReservation=Object.freeze({frames:1,buffers:Object.freeze([]),stateBytes:0n});
export function defineAudioFilter<S extends AudioFilterStepBase>(descriptor:AudioFilterDescriptor<S>):AudioFilterDescriptor<S> {return Object.freeze(descriptor);}
