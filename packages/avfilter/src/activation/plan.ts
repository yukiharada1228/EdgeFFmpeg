import {parseFilterTopology,filterTopologyOrder} from "../filter-topology.js";
import {resolveVideoFilter} from "./resolver.js";import {negotiateVideoTopology} from "./formats.js";
import {synchronizationTimeBase} from '../frame-sync.js';import {checkJoinClock,resolveJoinSync} from '../join-sync.js';import {frameSyncTimeBase} from '../framesync-core.js';import type {Rational} from '@edge-ffmpeg/avutil';import type {Geometry} from "./formats.js";
import {supportsVideoPath,videoOperator} from "../video-ops/registry.js";
import {VideoFilterParseError} from "../video-ops/descriptor.js";
export interface SourceDescription {geometry:Geometry;timeBase:Rational;frameRate:Rational}
export interface Clock {readonly timeBase:Rational;readonly frameRate:Rational;readonly durationSource:number|null;readonly demuxSource:number|null}
const positiveClock=(q:Rational)=>q.num>0n&&q.den>0n;
/** Native filter instance name: Parsed_<name>_<index>, or <name>@<instance>. */
const instanceName=(node:{readonly name:string;readonly instanceName:string|null},index:number)=>node.instanceName===null?`Parsed_${node.name}_${index}`:`${node.name}@${node.instanceName}`;
export function planTimedVideoGraph(description:string,sources:readonly SourceDescription[],targets:readonly (string|null)[],options:NonNullable<Parameters<typeof negotiateVideoTopology>[3]>={}){
 const graph=parseFilterTopology(description,resolveVideoFilter),order=filterTopologyOrder(graph);
 // The timed plan feeds both the activation actors and the timed executor; each checks its own flag again.
 if(graph.nodes.some(node=>!supportsVideoPath(node.configuration.name,'actor')&&!supportsVideoPath(node.configuration.name,'timed')))throw new Error('Actor operators not implemented');
 const uninitLogs=graph.nodes.filter(node=>videoOperator(node.configuration.name)?.uninitLog===true);
 if(uninitLogs.length>1)throw new VideoFilterParseError(`Several filters logging at uninit (${uninitLogs.map(node=>node.configuration.name).join(', ')}) in one graph are not implemented: their avfilter_graph_free order is not reproduced`,1,'unsupported-filter');
 if(sources.length!==graph.inputs.length)throw new Error('Clock source count mismatch');
 const declared=sources.map((source,index)=>{const timeBase=Object.freeze({...source.timeBase}),frameRate=Object.freeze({...source.frameRate});for(const q of [timeBase,frameRate])if(typeof q.num!=='bigint'||typeof q.den!=='bigint'||q.num<0n||q.den<0n||q.num>2147483647n||q.den>2147483647n||q.num===0n&&q.den===0n)throw new Error('Invalid graph clock');if(timeBase.num===0n||timeBase.den===0n)throw new Error('Invalid graph time base');return Object.freeze({timeBase,frameRate,durationSource:index,demuxSource:index});});
 const formats=negotiateVideoTopology(description,sources.map(source=>source.geometry),targets,options),bindings=new Map(graph.inputs.map((pad,index)=>[`${pad.node}:${pad.pad}`,index])),incoming=graph.nodes.map(node=>Array.from({length:node.inputs},()=>null as {node:number;pad:number}|null));for(const edge of graph.edges)incoming[edge.to.node]![edge.to.pad]=edge.from;
 const clocks=new Map<number,Clock>(),nodeInputs=new Map<number,readonly Clock[]>();
 for(const index of order){const node=graph.nodes[index]!,step=node.configuration,op=videoOperator(step.name)!,inputs=incoming[index]!.map((edge,pad)=>edge?clocks.get(edge.node)!:declared[bindings.get(`${index}:${pad}`)!]!);nodeInputs.set(index,inputs);let clock:Clock=inputs[0]!;
 // psnr and ssim (frameSyncLayout): the framesync time base with the main input's frame rate and frame durations.
 if(op.role==='join'&&op.frameSyncLayout){const main=inputs[0]!;clock={timeBase:frameSyncTimeBase(inputs.map(input=>input.timeBase),op.frameSyncLayout(step)),frameRate:main.frameRate,durationSource:main.durationSource,demuxSource:main.demuxSource};}
 // vf_overlay (joinSync clock 'first') configures its output like its main input: time base, frame rate and frames.
 else if(op.role==='join'&&resolveJoinSync(op,step as never,inputs.length).clock==='first'){checkJoinClock(resolveJoinSync(op,step as never,inputs.length),inputs.map(input=>input.timeBase));clock=inputs[0]!;}
 else if(op.role==='join'){const rate=inputs.every(input=>input.frameRate.num===inputs[0]!.frameRate.num&&input.frameRate.den===inputs[0]!.frameRate.den)?inputs[0]!.frameRate:Object.freeze({num:1n,den:0n});clock={timeBase:synchronizationTimeBase(inputs.map(input=>input.timeBase)),frameRate:rate,durationSource:null,demuxSource:null};}
 else if(op.role==='rate'){
  // config_props of a rate operator (vf_fps.c): the output link gets the converted frame rate and its inverse as time base.
  // A rate operator after an invalid clock (an earlier zero or infinite rate) would rescale every timestamp to AV_NOPTS_VALUE.
  if(!positiveClock(clock.timeBase))throw new VideoFilterParseError(`${step.name} after a filter with an invalid output time base is not implemented`,1,'unsupported-filter');
  const rate=op.rateClock!(step,{timeBase:clock.timeBase,frameRate:clock.frameRate},instanceName(graph.nodes[index]!,index));
  clock={timeBase:Object.freeze({...rate.timeBase}),frameRate:Object.freeze({...rate.frameRate}),durationSource:null,demuxSource:clock.demuxSource};
 }
 else if(op.role==='transition'){
  // config_output of a transition (vf_xfade.c): checks both input clocks and keeps the first input's clock.
  const rate=op.transitionClock!(step,inputs.map(input=>({timeBase:input.timeBase,frameRate:input.frameRate})),instanceName(graph.nodes[index]!,index),options.numericProfile);
  clock={timeBase:Object.freeze({...rate.timeBase}),frameRate:Object.freeze({...rate.frameRate}),durationSource:null,demuxSource:null};
 }
 else if(op.stripsFrameRate?.(step))clock={timeBase:clock.timeBase,frameRate:Object.freeze({num:1n,den:0n}),durationSource:null,demuxSource:clock.demuxSource};clocks.set(index,Object.freeze(clock));}
 // A rate operator may configure a zero, negative or infinite frame rate; its time base reaches the encoder, which fails
 // with EINVAL when it opens (Native: avcodec_open2, 'The encoder timebase is not set.').
 for(const pad of graph.outputs)if(!positiveClock(clocks.get(pad.node)!.timeBase))throw new VideoFilterParseError('The encoder timebase is not set.',234,'invalid-arguments');
 const dither=(node:typeof formats.registration[number])=>node.step.name==='scale'&&!!node.inputs[0]&&!!node.outputs[0]&&['rgb4_byte','bgr4_byte','rgb8','bgr8'].includes(node.outputs[0].format)&&(node.inputs[0].format!==node.outputs[0].format||node.inputs[0].width!==node.outputs[0].width||node.inputs[0].height!==node.outputs[0].height),statefulRegistration=Object.freeze(formats.registration.filter(node=>dither(node)||('enableExpression' in node.step&&node.step.enableExpression!==undefined)||videoOperator(node.step.name)?.stateful?.(node.step)===true).map(node=>node.index));
 const attach=(geometry:Geometry,clock:Clock)=>Object.freeze({...geometry,timeBase:clock.timeBase,frameRate:clock.frameRate});
 return Object.freeze({description,graph,registration:formats.registration,links:formats.links,sources:Object.freeze(sources.map((source,index)=>Object.freeze({geometry:Object.freeze({...source.geometry}),...declared[index]!}))),metadataOnly:true,statefulRegistration,nodes:Object.freeze(formats.nodes.map((node,index)=>Object.freeze({name:node.name,inputs:Object.freeze(node.inputs.map((geometry,pad)=>attach(geometry,nodeInputs.get(index)![pad]!))),outputs:Object.freeze(node.outputs.map(geometry=>attach(geometry,clocks.get(index)!)))}))),sinks:Object.freeze(formats.sinks.map((geometry,index)=>attach(geometry,clocks.get(graph.outputs[index]!.node)!))),clocks:Object.freeze(graph.nodes.map((_,index)=>clocks.get(index)!)),statefulNodes:Object.freeze(graph.nodes.flatMap((node,index)=>node.configuration.enableExpression!==undefined||videoOperator(node.configuration.name)!.stateful?.(node.configuration)===true||formats.registration.some(stage=>stage.originalIndex===index&&dither(stage))?[index]:[]))});
}
