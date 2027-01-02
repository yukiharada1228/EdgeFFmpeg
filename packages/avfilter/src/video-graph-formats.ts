// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted format negotiation and loss scoring; see ../NOTICE for provenance.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {parseFilterTopology,filterTopologyOrder} from './filter-topology.js';
import {resolveVideoFilter} from './video-graph-resolver.js';
import type {GraphVideoStep} from './video-graph-resolver.js';
import {requireVideoPath,videoOperator} from './video-ops/registry.js';
import {VideoFilterInitError,VideoFilterParseError,filterInstanceName} from './video-ops/descriptor.js';
import {negotiableFormats as order,scaleInputFormats,scaleOutputFormats,packedFrameStorageFormat,requireExecutableFormat,declaredFormats,chooseFormat as choose,formatGroup as group,formatRoot as root,mergeFormats as merge} from './video-ops/formats.js';
import type {FormatGroup as Group} from './video-ops/formats.js';
export interface Geometry{readonly format:string;readonly width:number;readonly height:number}
type Step=GraphVideoStep|{readonly name:'source';readonly geometry:Geometry}|{readonly name:'sink'|'#ptsfloor'};
interface Node {step:Step;inputs:Link[];outputs:Link[];inputGroups:Group[];outputGroups:Group[]}
interface Link{from:Node;fromPad:number;to:Node;toPad:number;selected:string|null;geometry:Geometry|null}
export interface NegotiatedTopology{readonly nodes:readonly {readonly name:string;readonly inputs:readonly Geometry[];readonly outputs:readonly Geometry[]}[];readonly sinks:readonly Geometry[]}
export function negotiateVideoTopology(description:string,source:Geometry|readonly Geometry[],targets:readonly (string|null)[],options:{readonly inputTrim?:boolean|readonly boolean[];readonly inputRegistrationOrder?:readonly number[];readonly outputRegistrationOrder?:readonly number[];readonly outputSizes?:readonly ({readonly width:number;readonly height:number}|null)[]}={}):NegotiatedTopology{
 const topology=parseFilterTopology(description,resolveVideoFilter);filterTopologyOrder(topology);for(const node of topology.nodes)requireVideoPath(node.configuration.name,'graph');
 const descriptions=Array.isArray(source)?source:[source as Geometry];if(!descriptions.length||descriptions.length>32||topology.inputs.length!==descriptions.length||targets.length!==topology.outputs.length)throw new Error('Video graph requires one source per external input and one target per output');
 const sources=Object.freeze(descriptions.map((geometry:Geometry)=>{const layout=pixelLayout(geometry.format,geometry.width,geometry.height);return Object.freeze({format:layout.pixelFormat,width:geometry.width,height:geometry.height});}));
 const inputOrder=options.inputRegistrationOrder??sources.map((_,index)=>index);if(inputOrder.length!==sources.length||new Set(inputOrder).size!==sources.length||inputOrder.some(index=>!Number.isInteger(index)||index<0||index>=sources.length))throw new Error('Invalid input registration order');
 const trims=Array.isArray(options.inputTrim)?options.inputTrim:sources.map(()=>options.inputTrim===true);if(trims.length!==sources.length||trims.some(value=>typeof value!=='boolean'))throw new Error('Invalid input trim bindings');
 // Pseudo nodes (source, #ptsfloor, sink) are never registered operators and accept every format. #ptsfloor is the input -ss/-t/-to stage that drops frames before timestamp zero.
 const make=(step:Step,inputs:number,outputs:number):Node=>{const op=videoOperator(step.name),resize=op?.role==='resize';
  // Operators whose pads negotiate separately (paletteuse) get one group per pad.
  const pads=op?.padFormats?.(step as never);if(pads)return {step,inputs:[],outputs:[],inputGroups:Array.from({length:inputs},(_,pad)=>group(pads.inputs[pad]!)),outputGroups:Array.from({length:outputs},(_,pad)=>group(pads.outputs[pad]!))};
  const common=group(declaredFormats(op?.formats?.(step),op?.jpegSiblings,resize?scaleInputFormats:order));return {step,inputs:[],outputs:[],inputGroups:Array.from({length:inputs},(_,pad)=>{const own=pad?op?.inputFormats?.(step as never,pad):undefined;return own?group(declaredFormats(own,op?.jpegSiblings)):common;}),outputGroups:Array.from({length:outputs},()=>{const own=op?.outputFormats?.(step as never);return op?.dynamicOutputFormats?group([]):resize?group(scaleOutputFormats):own?group(own):common;})};};
 const nodes=topology.nodes.map(node=>make(node.configuration,node.inputs,node.outputs)),registration=[...nodes];
 const connect=(from:Node,fromPad:number,to:Node,toPad:number):Link=>{const link:Link={from,fromPad,to,toPad,selected:null,geometry:null};from.outputs[fromPad]=link;to.inputs[toPad]=link;return link;};
 for(const edge of topology.edges)connect(nodes[edge.from.node]!,edge.from.pad,nodes[edge.to.node]!,edge.to.pad);
 for(const index of inputOrder){const geometry=sources[index]!,pad=topology.inputs[index]!,input=make({name:'source',geometry},0,1);input.outputGroups=[group([geometry.format])];registration.push(input);let last=input;
  if(trims[index]){last=make({name:'#ptsfloor'},1,1);registration.push(last);connect(input,0,last,0);}
  connect(last,0,nodes[pad.node]!,pad.pad);
 }
 if(options.outputSizes&&options.outputSizes.length!==targets.length)throw new Error('Output size binding count mismatch');
 const outputOrder=options.outputRegistrationOrder??topology.outputs.map((_,index)=>index);if(outputOrder.length!==targets.length||new Set(outputOrder).size!==targets.length||outputOrder.some(index=>!Number.isInteger(index)||index<0||index>=targets.length))throw new Error('Invalid output registration order');
 const sinks:Node[]=[];for(const index of outputOrder){const pad=topology.outputs[index]!;
  let from=nodes[pad.node]!,fromPad=pad.pad;const target=targets[index]!;
  const size=options.outputSizes?.[index]??null;if(size){pixelLayout(sources[0]!.format,size.width,size.height);const scale=make({name:'scale',width:size.width,height:size.height},1,1);registration.push(scale);connect(from,fromPad,scale,0);from=scale;fromPad=0;}
  if(target!==null){const format=pixelLayout(target,1,1).pixelFormat,node=make({name:'format',pixelFormat:format,pixelFormats:[format]},1,1);registration.push(node);connect(from,fromPad,node,0);from=node;fromPad=0;}
  const sink=make({name:'sink'},1,0);registration.push(sink);connect(from,fromPad,sink,0);sinks[index]=sink;
 }
 const initialLinks=registration.reduce((count,node)=>count+node.inputs.length,0);let conversions=0;
 // Nodes with a dynamic output list (avfiltergraph.c query_formats rounds): 'pending' nodes keep their input and output links
 // unmerged until they answer; after an EAGAIN their input link merges ('merging') and they are asked again.
 const waiting=new Map<Node,'pending'|'merging'>(nodes.filter(node=>videoOperator(node.step.name)?.dynamicOutputFormats).map(node=>[node,'pending']));
 for(;;){
 for(;;){let retry=false;
  outer:for(const node of registration)for(const link of node.inputs){
   if(waiting.has(link.from)||waiting.get(node)==='pending'||merge(link.from.outputGroups[link.fromPad]!,node.inputGroups[link.toPad]!))continue;
   if(++conversions>initialLinks)throw new Error('Branch format negotiation did not converge');
   const automatic=make({name:'scale',width:null,height:null},1,1),from=link.from,fromPad=link.fromPad,toPad=link.toPad;registration.push(automatic);connect(from,fromPad,automatic,0);connect(automatic,0,node,toPad);
   if(!merge(from.outputGroups[fromPad]!,automatic.inputGroups[0]!)||!merge(automatic.outputGroups[0]!,node.inputGroups[toPad]!))throw new Error('Unsupported branch converter');retry=true;break outer;
  }
  if(!retry)break;
 }
 if(!waiting.size)break;
 let progressed=false;
 for(const node of registration){const state=waiting.get(node),input=node.inputs[0];if(!state||!input||waiting.has(input.from))continue;
  const list=videoOperator(node.step.name)!.dynamicOutputFormats!(node.step as never,[...root(state==='pending'?input.from.outputGroups[input.fromPad]!:node.inputGroups[0]!).values]);
  if(list){if(!list.length||new Set(list).size!==list.length)throw new Error('Invalid video format candidates');node.outputGroups=node.outputGroups.map(()=>group(list));waiting.delete(node);progressed=true;}
  else if(state==='pending'){waiting.set(node,'merging');progressed=true;}
 }
 if(!progressed)throw new VideoFilterInitError(`The following filters could not choose their formats: ${registration.filter(node=>waiting.has(node)).map(node=>{const index=nodes.indexOf(node);return filterInstanceName(topology.nodes[index]!,index);}).join(', ')}\nConsider inserting the (a)format filter near their input or output.`,251);
 }
 for(let changed=true;changed;){changed=false;for(const node of registration)for(const link of node.inputs){const input=root(node.inputGroups[link.toPad]!);if(input.values.length!==1)continue;for(const outputGroup of node.outputGroups){const output=root(outputGroup);if(output.values.length>1&&output.values.includes(input.values[0]!)){output.values=[input.values[0]!];changed=true;}}}}
 const select=(link:Link,reference?:string)=>{const formats=root(link.from.outputGroups[link.fromPad]!),selected=reference===undefined?formats.values[0]!:choose(reference,formats.values);if(!selected)throw new Error('Empty graph format group');formats.values=[selected];link.selected=selected;};
 for(let changed=true;changed;){changed=false;for(const node of registration){
  for(const link of [...node.inputs,...node.outputs])if(link.selected===null&&root(link.from.outputGroups[link.fromPad]!).values.length===1){select(link);changed=true;}
  const reference=node.inputs[0]?.selected;if(reference)for(const link of node.outputs)if(link.selected===null){select(link,reference);changed=true;}
 }}
 for(const node of registration)for(const link of [...node.inputs,...node.outputs])if(link.selected===null)select(link);
 // Refuse before geometry or output: a negotiated format without storage here is never substituted.
 // An indexed output an operator declares (paletteuse's PAL8) is carried as indexed frames.
 for(const node of registration)for(const link of node.inputs)if(!packedFrameStorageFormat(link.selected!)&&!(link.selected==='pal8'&&videoOperator(link.from.step.name)?.padFormats?.(link.from.step as never).outputs[link.fromPad]?.includes('pal8')))requireExecutableFormat(link.selected!,node.step.name==='sink'?'Video output':`Video filter ${node.step.name} input`);
 refuseColorPropertyConversions(registration);
 // Geometry follows dependencies independently of declaration/query registration.
 const remaining=new Set(registration);for(let round=0;remaining.size&&round<=registration.length;round++){
  let progressed=false;for(const node of remaining){if(node.inputs.some(link=>link.geometry===null))continue;const input=node.inputs[0]?.geometry??(node.step.name==='source'?node.step.geometry:sources[0]!);let width=input.width,height=input.height;
   const op=videoOperator(node.step.name);if(op?.geometry)({width,height}=op.geometry(node.step,node.inputs.map(link=>link.geometry!)));
   for(const link of node.outputs){const size=op?.padGeometry&&link.fromPad>0?op.padGeometry(node.step,node.inputs.map(input=>input.geometry!),link.fromPad):{width,height};pixelLayout(link.selected!,size.width,size.height);link.geometry=Object.freeze({format:link.selected!,width:size.width,height:size.height});}
   remaining.delete(node);progressed=true;
  }if(!progressed)throw new Error('Unresolved video graph geometry');
 }
 if(remaining.size)throw new Error('Video graph geometry budget exceeded');
 return Object.freeze({nodes:Object.freeze(nodes.map(node=>Object.freeze({name:node.step.name,inputs:Object.freeze(node.inputs.map(link=>link.geometry!)),outputs:Object.freeze(node.outputs.map(link=>link.geometry!))}))),sinks:Object.freeze(sinks.map(node=>node.inputs[0]!.geometry!))});
}
/** Format conversions (scale nodes whose input and output links differ) downstream of an operator writing the frame colour
 * properties, up to the next such operator: the operator's colorPropertyConversion decides. Multi-input filters downstream are
 * refused. */
export function refuseColorPropertyConversions(registration:readonly {readonly step:{readonly name:string};readonly inputs:readonly ({readonly selected:string|null}|undefined)[];readonly outputs:readonly ({readonly selected:string|null;readonly to:unknown}|undefined)[]}[]):void{
 type N=typeof registration[number];
 for(const node of registration){const writer=videoOperator(node.step.name);if(!writer?.colorPropertyConversion)continue;
  const pending=node.outputs.map(link=>link!.to as N),seen=new Set<N>();
  while(pending.length){const next=pending.pop()!;if(seen.has(next))continue;seen.add(next);const op=videoOperator(next.step.name);if(op?.colorPropertyConversion)continue;
   // Multi-input filters negotiate one colorspace and range across their inputs: Native converts the branches that differ.
   if(next.inputs.length>1)throw new VideoFilterParseError(`${node.step.name} upstream of the multi-input filter ${next.step.name} is not implemented (Native negotiates one colorspace and range for its inputs and converts the others)`,1,'unsupported-filter');
   const from=next.inputs[0]?.selected,to=next.outputs[0]?.selected;
   if(next.step.name==='scale'&&from&&to&&from!==to){const refusal=writer.colorPropertyConversion(node.step as never,from,to);if(refusal)throw new VideoFilterParseError(refusal,1,'unsupported-filter');}
   for(const link of next.outputs)pending.push(link!.to as N);}
 }
}
