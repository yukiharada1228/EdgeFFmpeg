/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Graph construction after FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) fftools/ffmpeg_filter.c
 * (configure_filtergraph: parsed filters, then one abuffer per open input and abuffersink + aformat per open
 * output) and the sample format negotiation of libavfilter/avfiltergraph.c (query_formats merging with
 * auto-inserted converters, reduce_formats, swap_sample_fmts, pick_formats). The filter thread loop follows
 * fftools/ffmpeg_filter.c filter_thread, send_frame, send_eof, read_frames, choose_input and fg_output_step.
 * See packages/avfilter/NOTICE-AUDIO-GRAPH.
 */
import {parseFilterTopology,FilterTopologyError} from '../filter-topology.js';
import type {FilterTopology} from '../filter-topology.js';
import {AcrossfadeFilter,acrossfadeFormats,acrossfadeSamples} from './acrossfade.js';
import {AmixFilter} from './amix.js';
import {AmergeFilter,amergeLayout} from './amerge.js';
import {AsplitFilter} from './asplit.js';
import {AsendcmdFilter} from './asendcmd.js';
import {ENOSYS,SidechainFilter} from './sidechain.js';
import {FormatConvertFilter} from './convert.js';
import {AudioFilterGraph,BufferSink,BufferSource,EAGAIN,EOF,PassThrough} from './engine.js';
import type {GraphFilter,GraphLink} from './engine.js';
import {AudioGraphError,checkFrame} from './frame.js';
import type {GraphFrame} from './frame.js';
import {allSampleFormats,bestSampleFormat,isFloatFormat,planarSampleFormats,swapSampleFormatIndex} from './formats.js';
import type {GraphSampleFormat} from './formats.js';
import {JoinFilter,joinRouting,parseJoinMaps} from './join.js';
import type {GraphLayout} from './layout.js';
import {describeLayout,sameLayout} from './layout.js';
import {audioGraphFilterNames,parseAudioGraphFilter} from './options.js';
import type {AudioGraphConfiguration,AudioGraphFilterName} from './options.js';
/** One external input stream: the decoded sample format, rate and layout of the frames fed to its pad. */
export interface AudioGraphInput {readonly format:GraphSampleFormat;readonly sampleRate:number;readonly layout:GraphLayout}
/** One external output: the encoder's sample format (the aformat sample_fmts of format_out_*). */
export interface AudioGraphOutput {readonly format:GraphSampleFormat}
export interface AudioGraphLimits {readonly maxFrameBytes:number;readonly maxResidentBytes:number;readonly maxSteps:number;readonly signal?:AbortSignal|undefined}
/** The negotiated stream of one external output pad. */
export interface AudioGraphOutputStream {readonly format:GraphSampleFormat;readonly sampleRate:number;readonly layout:GraphLayout;readonly layoutName:string}
/** A negotiated conversion the graph will run (auto-inserted aresample restricted to a format change). */
export interface AudioGraphConversion {readonly from:GraphSampleFormat;readonly to:GraphSampleFormat}
/** Frame source of one external input: null after the last frame. */
export interface AudioGraphSource {next():Promise<GraphFrame|null>;close?():Promise<void>}
export type AudioGraphEmit=(output:number,frame:GraphFrame|null)=>void|Promise<void>;
export interface AudioGraphPlan {
  readonly outputs:readonly AudioGraphOutputStream[];
  readonly conversions:readonly AudioGraphConversion[];
  /** True when any negotiated conversion goes from floating-point to integer samples. */
  readonly floatToInteger:boolean;
  /** Filter instance names in graph order, auto-inserted converters last (diagnostics). */
  readonly filterNames:readonly string[];
  /** Runs the graph once like the ffmpeg filter thread; every call starts from fresh state. */
  run(sources:readonly AudioGraphSource[],emit:AudioGraphEmit,limits:AudioGraphLimits):Promise<void>;
}
export interface AudioFilterComplex {
  readonly description:string;
  readonly topology:FilterTopology<AudioGraphConfiguration>;
  /** Open input pads in graph order with their labels. */
  readonly inputs:readonly {readonly label:string|null}[];
  /** Open output pads in graph order with their labels. */
  readonly outputs:readonly {readonly label:string|null}[];
  plan(inputs:readonly AudioGraphInput[],outputs:readonly AudioGraphOutput[]):AudioGraphPlan;
}
export const isAudioGraphFilter=(name:string):name is AudioGraphFilterName=>(audioGraphFilterNames as readonly string[]).includes(name);
/** Parses a -filter_complex description built only from amix, amerge, join, asplit, acrossfade, sidechaincompress, sidechaingate and asendcmd. */
export function compileAudioFilterComplex(description:string):AudioFilterComplex{
  let topology:FilterTopology<AudioGraphConfiguration>;
  try{
    topology=parseFilterTopology<AudioGraphConfiguration>(description,token=>{
      if(!isAudioGraphFilter(token.name))throw new AudioGraphError(`Unsupported filter in audio filter graph: ${token.name}`);
      const configuration=parseAudioGraphFilter(token.name,token.options);
      if(configuration.filter==='join')parseJoinMaps(configuration.map,configuration.layout,configuration.inputs);
      const inputs=configuration.filter==='asplit'||configuration.filter==='asendcmd'?1:configuration.filter==='sidechaincompress'||configuration.filter==='sidechaingate'?2:configuration.inputs,outputs=configuration.filter==='asplit'?configuration.outputs:1;
      if(inputs>32||outputs>32)throw new AudioGraphError('Audio filter graphs support at most 32 pads per filter');
      return {inputs,outputs,inputTypes:Array(inputs).fill('audio'),outputTypes:Array(outputs).fill('audio'),configuration};
    });
  }catch(error){if(error instanceof FilterTopologyError)throw new AudioGraphError(error.message);throw error;}
  if(!topology.outputs.length)throw new AudioGraphError('Audio filter graph has no output pad');
  return Object.freeze({
    description,topology,
    inputs:Object.freeze(topology.inputs.map(pad=>Object.freeze({label:pad.label}))),
    outputs:Object.freeze(topology.outputs.map(pad=>Object.freeze({label:pad.label}))),
    plan:(inputs:readonly AudioGraphInput[],outputs:readonly AudioGraphOutput[])=>planGraph(topology,inputs,outputs)
  });
}
interface NodeSpec {name:string;kind:'user'|'source'|'sink'|'format'|'convert';node?:number;input?:number;output?:number;inputSets:number[];outputSets:number[];inputLayouts:number[];outputLayouts:number[];declared:boolean;inputs:(LinkSpec|null)[];outputs:(LinkSpec|null)[];target?:GraphSampleFormat}
interface LinkSpec {src:NodeSpec;srcPad:number;dst:NodeSpec;dstPad:number;format?:GraphSampleFormat;picked:boolean;rate:number;layout:GraphLayout}
/** Channel layout lists: null is ff_all_channel_counts()/ff_all_channel_layouts(), otherwise one layout; merging shares the list. */
class LayoutLists {
  private readonly layouts:(GraphLayout|null)[]=[];private readonly parent:number[]=[];
  create(layout:GraphLayout|null):number{this.layouts.push(layout);this.parent.push(this.parent.length);return this.parent.length-1;}
  root(id:number):number{while(this.parent[id]!==id)id=this.parent[id]!;return id;}
  layout(id:number):GraphLayout|null{return this.layouts[this.root(id)]!;}
  same(a:number,b:number):boolean{return this.root(a)===this.root(b);}
  canMerge(a:number,b:number):boolean{const x=this.layout(a),y=this.layout(b);return this.same(a,b)||x===null||y===null||sameLayout(x,y);}
  merge(a:number,b:number):boolean{
    const x=this.root(a),y=this.root(b);if(x===y)return true;if(!this.canMerge(x,y))return false;
    this.layouts[x]=this.layouts[x]??this.layouts[y]!;this.parent[y]=x;return true;
  }
}
/** Format lists with union-find identity: merging shares one list between pads, as ff_merge_formats merges refs. */
class FormatLists {
  private readonly lists:GraphSampleFormat[][]=[];private readonly parent:number[]=[];
  create(list:readonly GraphSampleFormat[]):number{this.lists.push([...list]);this.parent.push(this.parent.length);return this.parent.length-1;}
  root(id:number):number{while(this.parent[id]!==id)id=this.parent[id]!;return id;}
  list(id:number):GraphSampleFormat[]{return this.lists[this.root(id)]!;}
  same(a:number,b:number):boolean{return this.root(a)===this.root(b);}
  canMerge(a:number,b:number):boolean{const x=this.root(a),y=this.root(b);return x===y||this.lists[x]!.some(format=>this.lists[y]!.includes(format));}
  /** MERGE_FORMATS(a, b): a keeps its order, restricted to b. */
  merge(a:number,b:number):boolean{
    const x=this.root(a),y=this.root(b);if(x===y)return true;
    const merged=this.lists[x]!.filter(format=>this.lists[y]!.includes(format));if(!merged.length)return false;
    this.lists[x]=merged;this.parent[y]=x;return true;
  }
}
function planGraph(topology:FilterTopology<AudioGraphConfiguration>,inputs:readonly AudioGraphInput[],outputs:readonly AudioGraphOutput[]):AudioGraphPlan{
  if(inputs.length!==topology.inputs.length)throw new AudioGraphError(`Audio filter graph expects ${topology.inputs.length} inputs`);
  if(outputs.length!==topology.outputs.length)throw new AudioGraphError(`Audio filter graph expects ${topology.outputs.length} outputs`);
  const lists=new FormatLists(),layouts=new LayoutLists(),nodes:NodeSpec[]=[],links:LinkSpec[]=[];
  // Parsed filters keep their instance names (Parsed_<name>_<index>) in parse order.
  for(const [index,node]of topology.nodes.entries()){
    const configuration=node.configuration;let set:number;
    switch(configuration.filter){
      case 'amix':set=lists.create(['flt','fltp','dbl','dblp']);break;
      case 'amerge':set=lists.create(['u8','s16','s32','flt','dbl']);break;
      case 'join':set=lists.create(planarSampleFormats);break;
      case 'asplit':set=lists.create(allSampleFormats);break;
      case 'acrossfade':set=lists.create(acrossfadeFormats);break;
      // ff_set_sample_formats_from_list2 with AV_SAMPLE_FMT_DBL only, shared by every pad.
      case 'sidechaincompress':case 'sidechaingate':set=lists.create(['dbl']);break;
      case 'asendcmd':set=lists.create(allSampleFormats);break;
    }
    // amix, asplit and acrossfade share ff_all_channel_counts() across pads; join takes any input layout and outputs its option; amerge queries later.
    const shared=layouts.create(null);
    // The sidechain filters give their second input its own ff_all_channel_counts(); the generic code links the main input and the output.
    const inputLayouts=configuration.filter==='join'?Array.from({length:node.inputs},()=>layouts.create(null))
      :configuration.filter==='sidechaincompress'||configuration.filter==='sidechaingate'?[shared,layouts.create(null)]:Array<number>(node.inputs).fill(shared);
    const outputLayouts=configuration.filter==='join'?[layouts.create(configuration.layout)]:Array<number>(node.outputs).fill(shared);
    nodes.push({name:`Parsed_${node.name}_${index}`,kind:'user',node:index,inputSets:Array(node.inputs).fill(set),outputSets:Array(node.outputs).fill(set),inputLayouts,outputLayouts,declared:false,inputs:Array(node.inputs).fill(null),outputs:Array(node.outputs).fill(null)});
  }
  const sources=inputs.map((input,index)=>{const node:NodeSpec={name:`graph_0_in_${index}`,kind:'source',input:index,inputSets:[],outputSets:[lists.create([input.format])],inputLayouts:[],outputLayouts:[layouts.create(input.layout)],declared:false,inputs:[],outputs:[null]};nodes.push(node);return node;});
  const sinks=outputs.map((output,index)=>{
    const sink:NodeSpec={name:`out_${index}`,kind:'sink',output:index,inputSets:[lists.create(allSampleFormats)],outputSets:[],inputLayouts:[layouts.create(null)],outputLayouts:[],declared:false,inputs:[null],outputs:[]};
    const shared=lists.create([output.format]),sharedLayout=layouts.create(null),format:NodeSpec={name:`format_out_${index}`,kind:'format',output:index,inputSets:[shared],outputSets:[shared],inputLayouts:[sharedLayout],outputLayouts:[sharedLayout],declared:false,inputs:[null],outputs:[null]};
    nodes.push(sink,format);return {sink,format};
  });
  const connect=(src:NodeSpec,srcPad:number,dst:NodeSpec,dstPad:number)=>{const link:LinkSpec={src,srcPad,dst,dstPad,picked:false,rate:0,layout:{channels:0,mask:null}};src.outputs[srcPad]=link;dst.inputs[dstPad]=link;links.push(link);return link;};
  for(const edge of topology.edges)connect(nodes[edge.from.node]!,edge.from.pad,nodes[edge.to.node]!,edge.to.pad);
  for(const [index,pad]of topology.inputs.entries())connect(sources[index]!,0,nodes[pad.node]!,pad.pad);
  for(const [index,pad]of topology.outputs.entries()){const {sink,format}=sinks[index]!;connect(format,0,sink,0);connect(nodes[pad.node]!,pad.pad,format,0);}
  propagateStreams(topology,nodes,sources,inputs);
  // query_formats, repeated while filters defer (amerge needs every input layout resolved): each round queries the undeclared filters in
  // order, then merges along every filter's input links in filter order; an unmergeable link gets auto_aresample_N (numbered per round).
  const setOf=(link:LinkSpec,side:'src'|'dst')=>side==='src'?link.src.outputSets[link.srcPad]!:link.dst.inputSets[link.dstPad]!;
  const layoutOf=(link:LinkSpec,side:'src'|'dst')=>side==='src'?link.src.outputLayouts[link.srcPad]!:link.dst.inputLayouts[link.dstPad]!;
  for(;;){
    let queried=0,merged=0,delayed=0,converters=0;
    for(const node of nodes){
      if(node.declared)continue;
      // Every filter here declares its formats on its first query except amerge, which needs each input layout (filter order matters:
      // a source later in the list has not declared its layout yet).
      if(node.kind!=='user'||topology.nodes[node.node!]!.configuration.filter!=='amerge'){node.declared=true;queried++;continue;}
      if(!node.inputs.every(link=>link!.src.declared&&layouts.layout(layoutOf(link!,'src'))!==null))continue;
      const resolved=node.inputs.map(link=>layouts.layout(layoutOf(link!,'src'))!);
      node.inputLayouts=resolved.map(layout=>layouts.create(layout));node.outputLayouts=[layouts.create(amergeLayout(resolved).layout)];
      node.declared=true;queried++;
    }
    for(let filterIndex=0;filterIndex<nodes.length;filterIndex++){
      const node=nodes[filterIndex]!;
      for(let pad=0;pad<node.inputs.length;pad++){
        const link=node.inputs[pad]!;
        if(!link.src.declared||!link.dst.declared){delayed++;continue;}
        const a=setOf(link,'src'),b=setOf(link,'dst'),la=layoutOf(link,'src'),lb=layoutOf(link,'dst');
        // can_merge_channel_layouts merges as a side effect when either list is generic (merge_channel_layouts_internal runs MERGE_REF
        // in its all-layouts branch even with check set), so a link that then needs a format conversion still shares its layout list.
        if(!layouts.same(la,lb)&&(layouts.layout(la)===null||layouts.layout(lb)===null))layouts.merge(la,lb);
        if(lists.same(a,b)&&layouts.same(la,lb))continue;
        if(lists.canMerge(a,b)&&layouts.canMerge(la,lb)){lists.merge(a,b);layouts.merge(la,lb);merged++;continue;}
        if(!layouts.canMerge(la,lb))throw new AudioGraphError('Channel layout conversion inside the audio filter graph is not implemented');
        const convert:NodeSpec={name:`auto_aresample_${converters++}`,kind:'convert',inputSets:[lists.create(allSampleFormats)],outputSets:[lists.create(allSampleFormats)],inputLayouts:[layouts.create(null)],outputLayouts:[layouts.create(null)],declared:true,inputs:[null],outputs:[null]};
        nodes.push(convert);links.splice(links.indexOf(link),1);
        const inLink=connect(link.src,link.srcPad,convert,0),outLink=connect(convert,0,link.dst,link.dstPad);
        inLink.rate=outLink.rate=link.rate;inLink.layout=outLink.layout=link.layout;
        if(!lists.merge(setOf(inLink,'src'),setOf(inLink,'dst'))||!lists.merge(setOf(outLink,'src'),setOf(outLink,'dst'))||!layouts.merge(layoutOf(inLink,'src'),layoutOf(inLink,'dst'))||!layouts.merge(layoutOf(outLink,'src'),layoutOf(outLink,'dst')))throw new AudioGraphError('Impossible to convert between the formats supported by the filters');
        merged+=2;
      }
    }
    if(!delayed)break;
    if(!queried&&!merged)throw new AudioGraphError(`The following filters could not choose their formats: ${nodes.filter(node=>!node.declared).map(node=>node.name).join(', ')}`);
  }
  const listOf=(link:LinkSpec)=>lists.list(setOf(link,'src'));
  // reduce_formats: a single input format narrows an output list containing it.
  for(let change=true;change;){
    change=false;
    for(const node of nodes)for(const input of node.inputs){
      const inList=input?lists.list(setOf(input,'dst')):null;if(!inList||inList.length!==1)continue;
      const format=inList[0]!;
      for(const output of node.outputs){const outList=output?lists.list(setOf(output,'src')):null;if(!outList||outList.length===1)continue;if(outList.includes(format)){outList.splice(0,outList.length,format);change=true;}}
    }
  }
  // swap_sample_fmts.
  for(const node of nodes){
    const input=node.inputs.find(link=>link&&lists.list(setOf(link,'dst')).length===1);if(!input)continue;
    const format=lists.list(setOf(input,'dst'))[0]!;
    for(const output of node.outputs){const list=output?lists.list(setOf(output,'src')):null;if(!list||list.length<2)continue;const best=swapSampleFormatIndex(list,format);[list[0],list[best]]=[list[best]!,list[0]!];}
  }
  // pick_formats.
  const pick=(link:LinkSpec,reference:LinkSpec|null)=>{const list=listOf(link);const format=reference?bestSampleFormat(list,reference.format!):list[0]!;list.splice(0,list.length,format);link.format=format;link.picked=true;};
  for(let change=true;change;){
    change=false;
    for(const node of nodes){
      for(const link of node.inputs)if(link&&!link.picked&&listOf(link).length===1){pick(link,null);change=true;}
      for(const link of node.outputs)if(link&&!link.picked&&listOf(link).length===1){pick(link,null);change=true;}
      if(node.inputs.length&&node.outputs.length&&node.inputs[0]!.format!==undefined)for(const link of node.outputs)if(link&&link.format===undefined){pick(link,node.inputs[0]!);change=true;}
    }
  }
  for(const node of nodes){for(const link of node.inputs)if(link&&!link.picked)pick(link,null);for(const link of node.outputs)if(link&&!link.picked)pick(link,null);}
  for(const node of nodes)if(node.kind==="convert")node.target=node.outputs[0]!.format!;
  const conversions=nodes.filter(node=>node.kind==='convert').map(node=>Object.freeze({from:node.inputs[0]!.format!,to:node.outputs[0]!.format!}));
  const outputStreams=sinks.map(({sink})=>{const link=sink.inputs[0]!;if(link.layout.mask===null)throw new AudioGraphError('Audio filter graph outputs need a native channel layout; unordered layouts are not implemented');return Object.freeze({format:link.format!,sampleRate:link.rate,layout:link.layout,layoutName:describeLayout(link.layout)});});
  const frozenNodes=[...nodes];
  return Object.freeze({
    outputs:Object.freeze(outputStreams),conversions:Object.freeze(conversions),
    floatToInteger:conversions.some(({from,to})=>isFloatFormat(from)&&!isFloatFormat(to)),
    filterNames:Object.freeze(frozenNodes.map(node=>node.name)),
    run:(sourcesIn:readonly AudioGraphSource[],emit:AudioGraphEmit,limits:AudioGraphLimits)=>runGraph(topology,frozenNodes,inputs,sourcesIn,emit,limits)
  });
}
/** Stream parameters along the graph; rate and layout changes would need the aresample Native inserts, so they are refused. */
function propagateStreams(topology:FilterTopology<AudioGraphConfiguration>,nodes:NodeSpec[],sources:NodeSpec[],inputs:readonly AudioGraphInput[]){
  const done=new Set<NodeSpec>();
  for(const [index,source]of sources.entries()){
    const input=inputs[index]!;
    if(!Number.isSafeInteger(input.sampleRate)||input.sampleRate<1||input.sampleRate>2147483647||!Number.isSafeInteger(input.layout.channels)||input.layout.channels<1||input.layout.channels>64)throw new AudioGraphError('Invalid audio graph input stream');
    source.outputs[0]!.rate=input.sampleRate;source.outputs[0]!.layout=input.layout;done.add(source);
  }
  const pending=nodes.filter(node=>node.kind==='user');
  for(let progress=true;progress&&pending.length;){
    progress=false;
    for(let index=0;index<pending.length;index++){
      const node=pending[index]!;if(!node.inputs.every(link=>link&&(done.has(link.src))))continue;
      const configuration=topology.nodes[node.node!]!.configuration,ins=node.inputs.map(link=>link!);
      const rate=ins[0]!.rate;
      if(ins.some(link=>link.rate!==rate))throw new AudioGraphError(`${configuration.filter} inputs with different sample rates need the automatic aresample conversion Native inserts, which is not implemented`);
      let layout:GraphLayout;
      switch(configuration.filter){
        case 'amix':case 'asplit':case 'acrossfade':
          if(ins.some(link=>link.layout.mask===null))throw new AudioGraphError(`${configuration.filter} inputs with unordered channel layouts are not implemented`);
          if(ins.some(link=>!sameLayout(link.layout,ins[0]!.layout)))throw new AudioGraphError(`${configuration.filter} inputs with different channel layouts need the automatic aresample remix Native inserts, which is not implemented`);
          layout=ins[0]!.layout;break;
        case 'amerge':layout=amergeLayout(ins.map(link=>link.layout)).layout;break;
        case 'join':joinRouting(configuration.layout,parseJoinMaps(configuration.map,configuration.layout,configuration.inputs),ins.map(link=>link.layout));layout=configuration.layout;break;
        // The output takes the main input's layout; the sidechain keeps its own channel count.
        case 'sidechaincompress':case 'sidechaingate':case 'asendcmd':layout=ins[0]!.layout;break;
      }
      if(configuration.filter==='acrossfade')acrossfadeSamples(configuration,rate);
      for(const link of node.outputs){link!.rate=rate;link!.layout=layout;}
      done.add(node);pending.splice(index--,1);progress=true;
    }
  }
  if(pending.length)throw new AudioGraphError('Cyclic audio filter graph');
  for(const node of nodes)if(node.kind==='format'){const link=node.inputs[0]!;node.outputs[0]!.rate=link.rate;node.outputs[0]!.layout=link.layout;}
}
/** Instantiates the negotiated graph and runs the ffmpeg filter thread loop over the sources. */
async function runGraph(topology:FilterTopology<AudioGraphConfiguration>,nodes:readonly NodeSpec[],inputs:readonly AudioGraphInput[],sources:readonly AudioGraphSource[],emit:AudioGraphEmit,limits:AudioGraphLimits):Promise<void>{
  if(sources.length!==inputs.length)throw new AudioGraphError('Audio graph source count mismatch');
  if(!Number.isSafeInteger(limits.maxFrameBytes)||limits.maxFrameBytes<1||!Number.isSafeInteger(limits.maxResidentBytes)||limits.maxResidentBytes<1||!Number.isSafeInteger(limits.maxSteps)||limits.maxSteps<1)throw new AudioGraphError('Invalid audio graph limits');
  const graph=new AudioFilterGraph({maxFrameBytes:limits.maxFrameBytes,maxSteps:limits.maxSteps,signal:limits.signal});
  const built=new Map<NodeSpec,GraphFilter>(),bufferSources:BufferSource[]=[],bufferSinks:BufferSink[]=[];
  for(const node of nodes){
    let filter:GraphFilter;
    const formatOf=(link:LinkSpec)=>({format:link.format!,channels:link.layout.channels,sampleRate:link.rate});
    switch(node.kind){
      case 'source':filter=new BufferSource(node.name);bufferSources[node.input!]=filter as BufferSource;break;
      case 'sink':filter=new BufferSink(node.name);bufferSinks[node.output!]=filter as BufferSink;break;
      case 'format':filter=new PassThrough(node.name);break;
      case 'convert':filter=new FormatConvertFilter(node.name,node.target!);break;
      case 'user':{
        const configuration=topology.nodes[node.node!]!.configuration,out=node.outputs[0]!,ins=node.inputs.map(link=>link!);
        switch(configuration.filter){
          case 'amix':filter=new AmixFilter(node.name,configuration,configuration.weightSum,formatOf(out));break;
          case 'amerge':{const {route}=amergeLayout(ins.map(link=>link.layout));filter=new AmergeFilter(node.name,ins.map(link=>link.layout.channels),route,formatOf(out));break;}
          case 'join':filter=new JoinFilter(node.name,joinRouting(configuration.layout,parseJoinMaps(configuration.map,configuration.layout,configuration.inputs),ins.map(link=>link.layout)),configuration.inputs,formatOf(out));break;
          case 'asplit':filter=new AsplitFilter(node.name);break;
          case 'acrossfade':filter=new AcrossfadeFilter(node.name,configuration,formatOf(out));break;
          case 'sidechaincompress':case 'sidechaingate':filter=new SidechainFilter(node.name,configuration,formatOf(out),ins[1]!.layout.channels);break;
          case 'asendcmd':filter=new AsendcmdFilter(node.name,configuration.intervals,(target,command,arg)=>sendCommand(target,command,arg));break;
        }
        break;
      }
    }
    built.set(node,graph.add(filter));
  }
  /** avfilter_graph_send_command with AVFILTER_CMD_FLAG_ONE: the first filter in graph order whose instance name or filter name matches
   * (or every filter for "all") and does not answer ENOSYS takes the command. Only the parsed filters can answer; buffer sources, sinks,
   * format filters and converters have no process_command, and "enable" on them fails with AVERROR_PATCHWELCOME after the parsed ones. */
  const sendCommand=(target:string,command:string,arg:string):number=>{
    for(const node of nodes){
      if(node.kind!=='user')continue;
      const definition=topology.nodes[node.node!]!,configuration=definition.configuration;
      const instance=definition.instanceName===null?node.name:`${definition.name}@${definition.instanceName}`;
      if(target!=='all'&&target!==instance&&target!==definition.name)continue;
      // avfilter_process_command: ping answers from any filter.
      if(command==='ping')return 0;
      if(command==='enable'){
        if(configuration.filter==='sidechaingate')throw new AudioGraphError('sidechaingate timeline enable commands are not implemented');
        // set_enable_expr without timeline support.
        return -1163346256;
      }
      const filter=built.get(node)!;
      if(filter instanceof SidechainFilter){const ret=filter.command(command,arg);if(ret!==ENOSYS)return ret;continue;}
      // amix process_command accepts its runtime options weights and normalize; every other option is ENOSYS.
      if(configuration.filter==='amix'&&(command==='weights'||command==='normalize'))throw new AudioGraphError('amix runtime commands are not implemented');
    }
    return ENOSYS;
  };
  for(const node of nodes)for(const link of node.outputs)if(link)graph.link(built.get(link.src)!,link.srcPad,built.get(link.dst)!,link.dstPad,{format:link.format!,channels:link.layout.channels,sampleRate:link.rate});
  graph.configurePointers();
  const allLinks=():GraphLink[]=>graph.filters.flatMap(filter=>filter.outputs);
  const checkResident=()=>{
    let bytes=0;
    for(const link of allLinks())for(const frame of link.fifo)bytes+=frame.planes.reduce((sum,plane)=>sum+plane.byteLength,0);
    for(const filter of graph.filters)if(filter instanceof AmixFilter||filter instanceof SidechainFilter)bytes+=filter.heldBytes();
    if(bytes>limits.maxResidentBytes)throw new AudioGraphError('Audio graph resident frames exceed maxResidentBytes');
  };
  // filter_thread.
  const n=inputs.length,known=Array<boolean>(n).fill(false),eofIn=Array<boolean>(n).fill(false),queued:GraphFrame[][]=inputs.map(()=>[]),lastPts:(bigint|null)[]=Array(n).fill(null);
  const eofOut=Array<boolean>(bufferSinks.length).fill(false);let outputsDone=0,configured=false,nextIn=0;
  const finishOutput=async(index:number)=>{if(!eofOut[index]){eofOut[index]=true;outputsDone++;await emit(index,null);}};
  const configure=()=>{
    configured=true;
    for(let i=0;i<n;i++)for(const frame of queued[i]!.splice(0))check(graph.addFrame(bufferSources[i]!,frame,false));
    for(let i=0;i<n;i++)if(eofIn[i])check(graph.addFrame(bufferSources[i]!,null,false));
    if(eofIn.some(Boolean)){const ret=graph.requestOldest();if(ret<0&&ret!==EAGAIN&&ret!==EOF)check(ret);}
  };
  const check=(ret:number)=>{if(ret<0&&ret!==EOF)throw new AudioGraphError(`Audio graph failed with status ${ret}`);return ret;};
  const chooseInput=()=>{let best=-1,max=-1;for(let i=0;i<n;i++){if(eofIn[i])continue;const requests=bufferSources[i]!.failedRequests;if(requests>max){max=requests;best=i;}}if(best<0)throw new AudioGraphError('Audio graph has no input to request');return best;};
  /** read_frames: false when every consumer returned EOF. */
  const readFrames=async():Promise<boolean>=>{
    if(!configured){const next=known.findIndex((value,index)=>!value&&!eofIn[index]);if(next<0)throw new AudioGraphError('Audio graph cannot determine an input format');nextIn=next;return true;}
    if(outputsDone>=bufferSinks.length)return false;
    for(let index=0;index<bufferSinks.length;index++){
      for(;;){
        const result=graph.sinkGetFrame(bufferSinks[index]!,false,true);
        if(typeof result!=='number'){if(!eofOut[index])await emit(index,result);continue;}
        if(result===EOF)await finishOutput(index);
        break;
      }
    }
    const ret=graph.requestOldest();
    if(ret===EAGAIN){nextIn=chooseInput();return true;}
    if(ret<0)return false;
    nextIn=n;return true;
  };
  const closed=Array<boolean>(n).fill(false),close=async(index:number)=>{if(!closed[index]){closed[index]=true;await sources[index]!.close?.();}};
  try{
    for(;;){
      limits.signal?.throwIfAborted();
      // A request for a closed input behaves like Native's request for any input: nothing is read before read_frames.
      if(nextIn<n&&!eofIn[nextIn]){
        const index=nextIn,frame=await sources[index]!.next();
        if(frame){
          checkFrame(frame,inputs[index]!.format,inputs[index]!.layout.channels,inputs[index]!.sampleRate);
          lastPts[index]=frame.pts===null?lastPts[index]!:frame.pts+BigInt(frame.samples);
          let ret=0;
          if(!configured){known[index]=true;if(!known.every(Boolean)){queued[index]!.push(frame);if(!await readFrames())break;continue;}configure();}
          ret=graph.addFrame(bufferSources[index]!,frame,true);
          if(ret===EOF){eofIn[index]=true;await close(index);continue;}
          check(ret);
        }else if(!eofIn[index]){
          eofIn[index]=true;
          if(configured){const source=bufferSources[index]!;source.lastPts=lastPts[index]!;check(graph.addFrame(source,null,true));}
          else{known[index]=true;if(known.every(Boolean))configure();}
        }
        checkResident();
      }
      if(!await readFrames())break;
      checkResident();
    }
    for(let index=0;index<bufferSinks.length;index++)await finishOutput(index);
  }finally{for(let index=0;index<n;index++)await close(index);}
}
