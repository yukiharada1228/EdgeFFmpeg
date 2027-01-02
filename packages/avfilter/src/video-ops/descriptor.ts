// SPDX-License-Identifier: LGPL-2.1-or-later
// Per-operator video filter contract read by every parser, negotiator, planner and executor.
import type {VideoFrameData,Rational,ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import type {FilterToken,FilterPads} from '../filter-topology.js';
import type {FrameEvent} from '../setpts/stream.js';
import type {createCrop} from '../activation/crop.js';
import type {VideoFrameInfo} from '../frame-select.js';
import type {VideoJoinSync} from '../join-sync.js';
import type {XfadePort,XfadeActivation} from '../video-xfade.js';
import type {FrameSyncLayout} from '../framesync-core.js';
export type {VideoFrameInfo} from '../frame-select.js';
export type {VideoJoinSync,VideoJoinInputSync} from '../join-sync.js';
export type {FrameSyncLayout,FrameSyncInputLayout,FrameSyncExtension} from '../framesync-core.js';
/** diagnostic, when set, is the CLI diagnostic code a command layer reports with exitCode (Native option errors, explicit refusals and
 * resource-budget refusals of operators that buffer frames, such as reverse). */
export class VideoFilterParseError extends Error {constructor(message:string,readonly exitCode=234,readonly diagnostic?:'invalid-arguments'|'unsupported-filter'|'resource-budget'){super(message);}}
/** A Native filter option or init failure (vf_lut3d.c's file parsers) whose message and exit status every command path reports
 * as Native does, the linear media path included. */
export class VideoFilterInitError extends VideoFilterParseError {constructor(message:string,exitCode:number){super(message,exitCode,'invalid-arguments');}}
/** linear: compileVideoFilterChain; graph: compileVideoFilterGraph/compileMultiInputVideoFilterGraph;
 * stream: createReplayVideoExecution; actor: activation actors; timed: avformat createTimedGraphExecution. */
export type VideoExecutionPath='linear'|'graph'|'stream'|'actor'|'timed';
export const videoExecutionPaths:readonly VideoExecutionPath[]=Object.freeze(['linear','graph','stream','actor','timed']);
/** Each path maps a role to one executor branch; a path never infers behaviour from a name.
 * select: metadata-only frame selection (trim, select): frames pass unchanged or are dropped, and the operator may end its
 * output early with an EOF status carrying the deciding frame's timestamp. */
/** rate: frame-rate conversion (fps): frames are buffered, repeated or dropped and restamped in a new output clock, and
 * the operator sets its own EOF status timestamp. */
/** transition: a two-input operator with its own activate (xfade): frames of the first input pass, then pairs are blended,
 * then the second input passes restamped; no frame synchronisation. */
export type VideoOperatorRole='identity'|'fanout'|'sink'|'resize'|'frame'|'join'|'retime'|'select'|'rate'|'transition';
export interface VideoStep {readonly name:string}
/** Role contracts: join steps carry shortest; retime steps carry a setpts expression. */
export interface VideoJoinStep extends VideoStep {readonly shortest:boolean}
export interface VideoRetimeStep extends VideoStep {readonly expression:string;readonly stripFps:boolean}
/** Per-instance frame selector of a select operator: one decision per arriving frame, constant state. info carries the
 * decoded frame properties (key flag, picture type, interlacing, size); selectors that read only timestamps ignore it. */
export interface VideoFrameSelector {readonly stateBytes:number;frame(pts:bigint|null,info:VideoFrameInfo):'keep'|'drop'|'eof'}
/** Per-instance frame processor of a frame operator: one instance per opened stream, holding constant state across frames
 * (frame counters, latched start points). frame may return its input unchanged or a modified copy; it never mutates its input. */
export interface VideoFrameInstance {readonly stateBytes:number;frame(frame:VideoFrameData,options:VideoFrameOptions):VideoFrameData}
/** A link clock: time base and frame rate (1/0 or 0/0 when unknown). */
export interface VideoRateClock {readonly timeBase:Rational;readonly frameRate:Rational}
/** An output of a rate converter: a pushed frame (forwarded, repeated or cloned), or a frame the converter generated
 * (tpad's solid-colour frames) with no pushed frame behind it. pts is in outputClock. duration is the output frame
 * duration in outputClock: absent is 1 (fps), null keeps the pushed frame's own duration. */
/** metadata, on a pushed frame, is av_dict_set on the outgoing frame: the entries are added after the frame's own, in order. */
/** interlaced and topFieldFirst, when present, replace AV_FRAME_FLAG_INTERLACED and AV_FRAME_FLAG_TOP_FIELD_FIRST of the
 * outgoing frame (a pushed frame keeps its own otherwise; a generated frame has neither). */
export interface VideoRateFieldFlags {readonly interlaced?:boolean;readonly topFieldFirst?:boolean}
export type VideoRateOutput<F>=({readonly frame:F;readonly generated?:undefined;readonly pts:bigint;readonly duration?:bigint|null;readonly metadata?:Readonly<Record<string,string>>}|{readonly frame?:undefined;readonly generated:VideoFrameData;readonly pts:bigint;readonly duration:bigint})&VideoRateFieldFlags;
export interface VideoRateConverterOptions<F> {
 /** Payload bytes of a retained frame, added to stateBytes while held. */
 bytes?(frame:F):number;
 /** The pixel data of a pushed frame, for converters that read it (palettegen, zoompan). */
 video?(frame:F):VideoFrameData;
 /** Called once for every frame the converter stops holding. */
 release?(frame:F):void;
 /** The frame's AVFrame.duration in the input link time base (0 when unknown); converters that read it (reverse, loop) require it. */
 duration?(frame:F):bigint;
 /** AV_FRAME_FLAG_INTERLACED of a pushed frame, for converters that read it (yadif parity=auto and deint=interlaced). */
 interlaced?(frame:F):boolean;
 /** AV_FRAME_FLAG_TOP_FIELD_FIRST of a pushed frame, for converters that read it (separatefields, fieldorder, telecine). */
 topFieldFirst?(frame:F):boolean;
 /** The frame event a held frame carries; converters that compute frames from their input (amplify) require it. */
 event?(frame:F):FrameEvent;
 readonly signal?:AbortSignal;readonly maxStateBytes?:number;
 /** Filter instance name for configuration messages (Parsed_fps_0). */
 readonly instance?:string;
 /** The executing graph's filter log sink (blackdetect, freezedetect and scdet av_log lines); absent drops them. */
 readonly report?:VideoFilterReport;
 /** The negotiated output link shape and the frame allocation bound; converters that generate frames require them. */
 readonly geometry?:VideoShape;readonly maxFrameBytes?:number;
 /** Pixel arithmetic profile and expression numeric profile of the execution, for converters that scale or evaluate. */
 readonly arithmetic?:PixelArithmetic;readonly numericProfile?:ExpressionNumericProfile;
}
/** Per-instance converter of a rate operator. push takes a frame with its input-clock pts (null is AV_NOPTS_VALUE) and
 * yields the outputs lazily, pts in outputClock; end takes the input status timestamp, yields the remaining outputs and then
 * gives the output status timestamp. Frames are never copied: outputs reference the frames pushed. */
/** The input side of one activate call: ff_inlink_consume_frame (null when no frame is queued) and
 * ff_inlink_acknowledge_status (null when a frame is queued or no status is set; status is the AVERROR code). */
export interface VideoRateInputPort<F> {consume():{readonly frame:F;readonly pts:bigint|null}|null;acknowledge():{readonly status:number;readonly pts:bigint|null}|null}
/** One activate call: a frame for ff_filter_frame, an output status, an input request (FF_FILTER_FORWARD_WANTED) or FFERROR_NOT_READY. */
export type VideoRateActivation<F>={readonly kind:'frame';readonly output:VideoRateOutput<F>}|{readonly kind:'status';readonly status:number;readonly pts:bigint|null}|{readonly kind:'request'}|{readonly kind:'not-ready'};
export interface VideoRateConverter<F> {
 readonly outputClock:VideoRateClock;readonly stateBytes:number;readonly retainedFrames:number;
 /** One Native activate call with the output's frame_wanted state, for converters whose output depends on it (tpad add
  * mode at start). The activation actors use it instead of push and end when present; frames taken from the port are
  * owned by the converter. */
 activate?(port:VideoRateInputPort<F>,wanted:boolean):VideoRateActivation<F>;
 /** True when activate acknowledges a non-EOF input status without acting on it (vf_tpad.c): pull executors pass an error
  * end through unchanged instead of calling end, which is the EOF flush. */
 readonly ignoresInputErrors?:boolean;
 push(frame:F,pts:bigint|null):Iterable<VideoRateOutput<F>>;
 end(statusPts:bigint|null):{readonly frames:Iterable<VideoRateOutput<F>>;readonly statusPts:bigint|null};
 dispose():void;
}
/** negotiatedFormat, set by the linear planner only, is the negotiated link name when format is its planar storage (a legacy yuvj
 * link); the frame-graph and activation planners already give that name as format. */
/** One framesync input: sync level and the EXT_STOP/EXT_NULL/EXT_INFINITY extension before the first and after the last frame. */
export interface VideoFramesyncInput {readonly sync:number;readonly before:'stop'|'null'|'infinity';readonly after:'stop'|'null'|'infinity'}
/** A stateful join instance: one output frame per framesync event; frames are the current frame of each input (null for an empty extension). */
export interface VideoJoinInstance {readonly stateBytes:number;combine(frames:readonly (VideoFrameData|null)[],options:VideoFrameOptions):VideoFrameData}
/** One input port of a transition activate call and its outcome (see video-xfade.ts). */
export type VideoTransitionPort<F>=XfadePort<F>;
export type VideoTransitionActivation<F>=XfadeActivation<F>;
/** A configured transition instance: activate once per Native activate call, with the output's frame_wanted state;
 * blend builds the output frame of a blend outcome. */
export interface VideoTransitionInstance<F> {activate(ports:readonly [VideoTransitionPort<F>,VideoTransitionPort<F>],wanted:boolean):VideoTransitionActivation<F>;blend(a:VideoFrameData,b:VideoFrameData,progress:number,options:{readonly maxFrameBytes:number;readonly signal?:AbortSignal}):VideoFrameData}
export interface VideoShape {readonly format:string;readonly width:number;readonly height:number;readonly sampleAspectRatio?:Rational;readonly negotiatedFormat?:string}
export interface VideoSize {readonly width:number;readonly height:number}
export interface VideoFrameOptions {readonly filterThreads?:number;readonly maxFrameBytes:number;readonly maxStateBytes?:number;readonly arithmetic?:PixelArithmetic;readonly signal?:AbortSignal}
/** upstream: the node names feeding input 0, nearest first, following each node's first input up to the source ('source', '#ptsfloor' and operator names). */
export interface TimedGeometryContext {readonly input:VideoShape;readonly inputs:readonly VideoShape[];readonly outputFormat:string|null;readonly numericProfile:ExpressionNumericProfile;readonly upstream:readonly string[]}
export interface TimedGeometry {readonly width:number;readonly height:number;readonly sampleAspectRatio:Rational|undefined;readonly step?:VideoStep}
/** Activation node services for one consumed frame. */
/** The run's platform for plan-time validation: linux-x64 is the x86_64 pixel arithmetic of the scoped paths and the
 * numeric profile of the activation paths. */
/** input and filterThreads, when the planner knows them, are the negotiated input shape and the graph's slice thread profile. */
export interface VideoValidateContext {readonly numericProfile:ExpressionNumericProfile;readonly input?:VideoShape;readonly filterThreads?:number}
export interface ActorFrameContext {
 readonly event:FrameEvent;readonly maxFrameBytes:number;readonly configured:VideoShape;
 /** The graph's filter thread profile (ff_filter_get_nb_threads), for slice-dependent kernels. */
 readonly filterThreads:number;
 inputGeometry():VideoShape;outputGeometry():VideoShape;
 /** Re-evaluates the node timeline before the callback, as native filter_frame_framed does. */
 enabled(frame:VideoFrameData):boolean;
 /** Crop expression state shared with crop geometry commands. */
 crop():ReturnType<typeof createCrop>;
}
/** Filter-side outputs of an executing graph: av_log lines of filter instances (the text without the context prefix,
 * instance naming the filter as Native's context does) and per-instance statistics files. openStats is called at plan time
 * (Native init opens the file); '-' names standard output. Executors without a report refuse operators that need one. */
export interface VideoFilterReport {log?(instance:string,level:number,text:string):void;openStats?(instance:string,path:string):(text:string)=>void}
/** A stateful join instance of one filter node for one execution: combine takes the framesync values (null where an input
 * has no frame, per the layout's extensions) in the output time base and returns the output frame; finish runs Native's
 * uninit work (summary logs) once the node's output has ended. */
export interface VideoSyncInstance {readonly stateBytes:number;combine(values:readonly (VideoFrameData|null)[],options:VideoFrameOptions):VideoFrameData;finish():void}
/** timeBases, when known at configuration, are the input link time bases (config_output compares them with the framesync time base). */
export interface VideoJoinContext {readonly instance:string;readonly inputs:readonly VideoShape[];readonly filterThreads:number;readonly timeBases?:readonly Rational[];readonly report?:VideoFilterReport}
/** The Native context name of a parsed filter node. */
export const filterInstanceName=(node:{readonly name:string;readonly instanceName:string|null},index:number)=>node.instanceName===null?`Parsed_${node.name}_${index}`:`${node.name}@${node.instanceName}`;
/** Optional members are absent behaviour, never implicit pass-through: registry validation
 * rejects a path flag whose role needs a member the descriptor does not provide. */
export interface VideoOperatorDescriptor<S extends VideoStep=VideoStep,T extends VideoStep=S> {
 readonly name:S['name']|T['name'];
 readonly role:VideoOperatorRole;
 readonly paths:readonly VideoExecutionPath[];
 /** Registry fixtures: filtergraph fragments whose first filter takes the only input and whose last filter
  * gives the only output. tests/unit/video-operator-registry.test.ts runs each one on every flagged path
  * from an 8x8 gray source and expects the explicit rejection on every other path. */
 readonly examples:readonly string[];
 /** Scoped option parser shared by linear chains, frame graphs and replay streams. */
 parse?(token:FilterToken):FilterPads<S>;
 /** Activation option parser; falls back to parse. */
 parseTimed?(token:FilterToken):FilterPads<T>;
 /** Candidate formats shared by every pad, in preference order: a non-empty list of negotiableFormats
  * entries without duplicates, as native query_formats declares them. A negotiated format outside
  * the executable-format table is refused before output. Absent, or undefined for a step, means every negotiable format. */
 formats?(step:S|T):readonly string[]|undefined;
 /** Role join: the candidates of input pad pad (1 and up) when native query_formats gives that pad its own list
  * (vf_overlay's overlay pad), in preference order; undefined shares formats() with pad 0 and the output. Every
  * negotiator reads it; jpegSiblings applies to it as well. */
 inputFormats?(step:S|T,pad:number):readonly string[]|undefined;
 /** Role frame or join: the output pad's own candidates when native query_formats gives it a separate list from the
  * input (vf_alphaextract's gray output, vf_mergeplanes' format), in preference order; formats() then lists the input pads
  * only. Every negotiator reads it, and validate receives the negotiated input format. */
 outputFormats?(step:S|T):readonly string[]|undefined;
 /** Role frame: query_formats that reads the formats its input link's source offers and returns EAGAIN until they agree
  * (vf_extractplanes): the output pads' list for those candidates (the source's list after every other link merged, then
  * its intersection with formats()), or undefined while Native would return EAGAIN. It replaces outputFormats; every
  * negotiator delays the node's links until it answers and reports Native's 'could not choose their formats' failure when
  * it never does. */
 dynamicOutputFormats?(step:S|T,candidates:readonly string[]):readonly string[]|undefined;
 /** Role frame with several output pads (vf_extractplanes): the size of output pad pad; geometry gives pad 0. */
 padGeometry?(step:S|T,inputs:readonly VideoShape[],pad:number):VideoSize;
 /** Role frame with several output pads: output pad pad's frame from one input frame (pad 0 is frame's). Every executor
  * runs it once per open output pad for each consumed frame. */
 padFrame?(frame:VideoFrameData,step:S|T,pad:number,options:VideoFrameOptions):VideoFrameData;
 /** formats() leaves out the yuvj420p, yuvj422p and yuvj444p siblings that native lists beside the yuv420p,
  * yuv422p and yuv444p it names; every negotiator adds them back. Absent means formats() is the native list. */
 readonly jpegSiblings?:boolean;
 /** Output size from the negotiated input shapes, on every path. Size-dependent refusals throw here and are repeated in frame. */
 geometry?(step:S|T,inputs:readonly VideoShape[]):VideoSize;
 /** Timed output size and aspect; absent uses geometry and keeps the input aspect. */
 timedGeometry?(step:T,context:TimedGeometryContext):TimedGeometry;
 /** Plan-time validation against the negotiated input format and the run's platform, on every path (every planner passes context). */
 validate?(pixelFormat:string,step:S|T,context?:VideoValidateContext):void;
 /** Frame passes unchanged for this configured input size. */
 bypass?(step:S|T,width:number,height:number):boolean;
 frame?(frame:VideoFrameData,step:S|T,options:VideoFrameOptions):VideoFrameData;
 /** Role join: one output frame for one framesync event. An input is null when its synchronization profile runs the
  * event without it (EXT_NULL before its first frame or after its EOF); profiles without EXT_NULL never pass null. */
 combine?(frames:readonly (VideoFrameData|null)[],step:S|T,options:VideoFrameOptions):VideoFrameData;
 /** Role join: per-input framesync settings and output clock. Absent is vf_stack's (stackJoinSync with step.shortest). */
 joinSync?(step:S|T,inputs:number):VideoJoinSync;
 /** Per-pad candidate formats, replacing formats() when the pads negotiate separately (vf_paletteuse: RGB32 main and
  * palette inputs, a PAL8 output). Each list follows the formats() contract. A PAL8 output listed here is carried to
  * its consumer as indexed frames. Allowed only with role join. */
 padFormats?(step:S|T):{readonly inputs:readonly (readonly string[])[];readonly outputs:readonly (readonly string[])[]};
 /** Role join: Native framesync parameters per input (sync level, before/after extension modes), replacing the
  * all-input sync=1 stop-before/repeat-after default of hstack and vstack (ff_framesync_init_dualinput and overrides). */
 readonly framesync?:readonly VideoFramesyncInput[];
 /** Role join: the output link keeps the first input's clock (time base, frame rate and frame durations), as filters
  * whose config_output copies inputs[0]->time_base and whose frames copy the main frame's properties. */
 readonly primaryClock?:boolean;
 /** Role join: a fresh per-instance combiner holding state across events (the palette loaded once, the previous frames of
  * a difference mode); it replaces combine on the graph and stream paths. */
 joinInstance?(step:S|T):VideoJoinInstance;
 /** Role join: the configured framesync-core layout (framesync.c per-input sync level and extensions, the framesync
  * options). With it every executor runs the framesync-core port and calls syncInstance instead of combine; it is a
  * separate synchronization model from joinSync and from the framesync/primaryClock/joinInstance parameters. */
 frameSyncLayout?(step:S|T):FrameSyncLayout;
 /** Files the operator writes through VideoFilterReport.openStats (stats_file), so command planners can validate and open
  * them with the outputs; '-' is standard output. */
 outputFiles?(step:S|T):readonly string[];
 /** Files the operator opens at init (vf_lut3d.c's file=), read from its options alone because parse needs their content:
  * command layers load them from the virtual filesystem and install them with withVideoFilterFiles before planning. */
 inputFiles?(token:FilterToken):readonly string[];
 /** Role join with frameSyncLayout: a fresh stateful instance per node and execution. */
 syncInstance?(step:S|T,context:VideoJoinContext):VideoSyncInstance;
 /** Extra public fields of a linear VideoFilterStage. */
 stageFields?(step:S):Readonly<Record<string,unknown>>;
 /** Activation per-frame callback; absent uses frame and bypass. */
 actorFrame?(frame:VideoFrameData,step:T,context:ActorFrameContext):VideoFrameData;
 /** Accepts enable= timeline commands. */
 readonly timeline?:boolean;
 /** Answers w/h/x/y geometry commands. */
 readonly geometryCommands?:boolean;
 stripsFrameRate?(step:T):boolean;
 /** Role select: a fresh selector for one instance whose input link has this time base; expression selectors require numericProfile, which both executors pass. */
 selector?(step:T,timeBase:Rational,numericProfile?:ExpressionNumericProfile):VideoFrameSelector;
 /** Role frame: a fresh per-instance processor for one instance whose input link has this time base. The timed executor calls
  * it instead of frame and bypass, and so do the actors unless actorFrame is present. Descriptors with instance declare only
  * the actor and timed paths, or also provide frame, which the stateless scoped paths run. */
 instance?(step:T,timeBase:Rational):VideoFrameInstance;
 /** Role rate: the output clock for an input clock, at plan time. Configuration failures throw VideoFilterParseError
  * with the Native message (instance names the filter, as in 'Failed to configure output pad on Parsed_fps_0'). The
  * clock may be invalid (zero, negative or infinite rate); planners refuse or report it. */
 rateClock?(step:T,input:VideoRateClock,instance:string):VideoRateClock;
 /** Role rate, actor and timed paths only: a fresh converter for one instance; its outputClock is rateClock's. Rate
  * operators always behave as chainOnly. */
 rateConverter?<F>(step:T,input:VideoRateClock,options?:VideoRateConverterOptions<F>):VideoRateConverter<F>;
 /** Proven only on single-input, single-output chains of the timed backend with declared rawvideo input: createTimedVideoBackend
  * refuses the operator in graphs with several inputs, outputs, split or join filters, and createMediaBackend refuses it on
  * every path. Select operators always behave this way. Allowed only with the actor and timed paths. */
 readonly chainOnly?:boolean;
 /** Runtime commands (enable, expr, geometry and other filter commands; ping excepted) addressed to the operator are refused
  * on the actor command API instead of answering with Native's ENOSYS or timeline behaviour, which is not established. */
 readonly refusesCommands?:boolean;
 /** The operator may produce frames without end (tpad stop=-1): command planners refuse it unless every output carries
  * a -frames, -t or -to bound. */
 unbounded?(step:T):boolean;
 /** The operator logs at uninit (vf_blackdetect.c's open interval): planTimedVideoGraph refuses a graph with two such
  * instances, since avfilter_graph_free's order (instance 0, then the highest index down) is not reproduced. */
 readonly uninitLog?:boolean;
 /** The operator reports on every frame it receives (the detection filters): command planners refuse output -frames,
  * -t and -to bounds, past which Native's filter still receives frames the output drops, depending on its scheduling. */
 readonly reportsFrames?:boolean;
 /** The option spelling named in the unbounded refusal ('stop=-1' when absent). */
 readonly unboundedOption?:string;
 /** The operator retains every frame it receives until its input ends (reverse): command planners refuse inputs whose decoded
  * frames cannot fit the state budget before any output opens, when no rate operator upstream can add frames. */
 buffersInput?(step:T):boolean;
 /** The operator generates frames of its own (tpad add mode): command planners refuse it on inputs that decode no frame,
  * where the CLI configures the graph at EOF with an activation order this runtime does not reproduce. */
 generates?(step:T):boolean;
 /** Role transition: the output clock from both input clocks at plan time (config_output); failures throw
  * VideoFilterParseError with the Native message. numericProfile is the planner's, when known. */
 transitionClock?(step:T,inputs:readonly VideoRateClock[],instance:string,numericProfile?:ExpressionNumericProfile):VideoRateClock;
 /** Role transition, actor and timed paths: a fresh instance for one node with its output clock and negotiated shape. */
 transition?<F>(step:T,clock:VideoRateClock,shape:VideoShape,ptsOf:(frame:F)=>bigint|null):VideoTransitionInstance<F>;
 /** Timed plan marks the node as carrying per-frame state. */
 stateful?(step:T):boolean;
 /** Timed planner, after negotiation and geometry: the configuration completed from the chain feeding input 0, nearest
  * first, and the negotiated input shape (frame flags and buffer writability that depend on the upstream filters, as
  * fieldorder reads them). Refusals throw VideoFilterParseError. */
 upstreamStep?(step:T,upstream:readonly VideoUpstreamNode[],input:VideoShape):T;
 /** Timed planner, after upstreamStep: the chain fed by output 0, nearest first, up to the 'sink' pseudo node (with the same
  * fields as upstreamStep's nodes). Refusals throw VideoFilterParseError (detelecine refuses consumers that would still
  * hold its reused output buffers). */
 downstreamCheck?(step:T,downstream:readonly VideoUpstreamNode[]):void;
 /** The frame colour properties the operator sets (setparams range, colorspace, ...), which frames here do not carry: the
  * timed planner refuses any pixel format or size conversion downstream, where Native's converter would read them, and any
  * downstream operator whose readsColorProperties names one of them. Empty sets none. */
 colorProperties?(step:T):readonly VideoColorProperty[];
 /** Frame colour properties the operator reads (vf_blackdetect.c color_range, vf_palettegen.c color_trc, the range
  * warnings of vf_psnr.c, vf_ssim.c and vf_alphamerge.c, vf_overlay.c alpha_mode): the timed planner refuses it downstream
  * of an operator that sets one of them. */
 readonly readsColorProperties?:readonly VideoColorProperty[];
 /** The operator writes the frame colour properties into VideoFrameData.metadata (vf_colorspace.c): every planner calls it for
  * each pixel format conversion (an automatic or explicit scale) downstream of the node, up to the next such operator, with the
  * negotiated source and target formats, and refuses the plan with the returned message. The command layers also refuse
  * outputs whose encoder or muxer records colour properties (see videoColorPropertyWriter). */
 colorPropertyConversion?(step:T,from:string,to:string):string|undefined;
}
/** AVFrame colour properties set by setparams (color_range, color_primaries, color_trc, colorspace, chroma_location, alpha_mode). */
export type VideoColorProperty='range'|'colorPrimaries'|'colorTrc'|'colorspace'|'chromaLocation'|'alphaMode';
/** One node of the chain feeding a timed node: its name and negotiated configuration, whether the planner inserted it
 * (an automatic converter) and whether its output differs in format or size from its input. */
export interface VideoUpstreamNode {readonly name:string;readonly step:VideoStep;readonly automatic:boolean;readonly converts:boolean}
/** Freezes a descriptor, its path list and its examples; explicit type arguments type every hook. */
/** The frame event of a rate output in an output link of this time base: a pushed event restamped (duration 1 when
 * absent, its own when null) or a generated frame as a new event. unwrap reads the event a pushed frame carries. */
export function rateOutputEvent<F>(output:VideoRateOutput<F>,timeBase:Rational,unwrap:(frame:F)=>FrameEvent):FrameEvent{
 const pts={value:output.pts,timeBase};
 const flags=(event:FrameEvent):FrameEvent=>{
  if(output.interlaced===undefined&&output.topFieldFirst===undefined)return event;
  const interlaced=output.interlaced??event.interlaced===true,topFieldFirst=output.topFieldFirst??event.topFieldFirst===true,rest:{-readonly [K in keyof FrameEvent]?:FrameEvent[K]}={...event};
  delete rest.interlaced;delete rest.topFieldFirst;
  return {...rest as FrameEvent,...(interlaced?{interlaced}:{}),...(topFieldFirst?{topFieldFirst}:{})};
 };
 if(output.generated)return flags({kind:'frame',frame:{...output.generated,pts},duration:output.duration});
 const event=unwrap(output.frame as F);
 return flags({...event,duration:output.duration===undefined?1n:output.duration===null?event.duration:output.duration,frame:{...event.frame,pts,...(output.metadata?{metadata:{...event.frame.metadata,...output.metadata}}:{})}});
}
export function defineVideoOperator<S extends VideoStep,T extends VideoStep=S>(descriptor:VideoOperatorDescriptor<S,T>):VideoOperatorDescriptor<S,T>{return Object.freeze({...descriptor,paths:Object.freeze([...descriptor.paths]),examples:Object.freeze([...descriptor.examples])});}
export const singlePad=<S>(configuration:S):FilterPads<S>=>({inputs:1,outputs:1,configuration});
