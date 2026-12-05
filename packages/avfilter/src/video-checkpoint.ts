// SPDX-License-Identifier: LGPL-2.1-or-later
// Linear plan state coordination and wire codec. See ../NOTICE.
import {createPixelResizeContext,pixelDitherConfiguration,pixelDitherCheckpointBytes} from '@edge-ffmpeg/swscale';
import type {PixelResizeOptions,PixelDitherConfiguration,PixelResizeCheckpointLimits,PixelArithmetic} from '@edge-ffmpeg/swscale';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import type {VideoFilterStage} from './video.js';
export type VideoFilterCheckpointLimits=PixelResizeCheckpointLimits;
interface InputColors {readonly colorSpace:number;readonly colorRange:number}
interface Piece {readonly stage:number;readonly configuration:Readonly<PixelDitherConfiguration>;readonly frames:string;readonly bytes:number}
const low=(format:string)=>['pal8','rgb4_byte','bgr4_byte','rgb8','bgr8'].includes(format),MAX=(1n<<64n)-1n;
const exact=(value:unknown,names:readonly string[])=>!!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===names.length&&names.every(name=>Object.hasOwn(value,name));
const count=(value:unknown):value is string=>typeof value==='string'&&/^[1-9][0-9]{0,19}$/.test(value)&&BigInt(value)<=MAX;
function inputColors(value:unknown):InputColors{
 if(!exact(value,['colorSpace','colorRange']))throw new Error('Invalid video filter input colors');
 const colors=value as InputColors;
 if(!Number.isInteger(colors.colorSpace)||colors.colorSpace<0||colors.colorSpace>2147483647||![0,1,2].includes(colors.colorRange))throw new Error('Invalid video filter input colors');
 return Object.freeze({colorSpace:colors.colorSpace,colorRange:colors.colorRange});
}
/** Every conversion stage owns an independent scaler. Raw matrix/range changes
 * recreate the linear graph, as in fftools/ffmpeg_filter.c. Scaler color changes
 * reset individual stages. Local frame counts bind each nested snapshot after
 * those resets while the global count retains the execution position. */
export function createVideoCheckpointControl(binding:string,stages:readonly VideoFilterStage[],stateBytes:number,operatorsCheckpointable:boolean,arithmetic:PixelArithmetic){
 const stateful=Object.freeze(stages.flatMap((s,index)=>!s.operation&&low(s.pixelFormat)?[index]:[]));
 const contexts=stages.map(s=>s.operation?null:createPixelResizeContext()),configs:(Readonly<PixelDitherConfiguration>|undefined)[]=stages.map(()=>undefined),starts=stages.map(()=>0n);
 let frames=0n,busy=false,failed=false,disposed=false,sourceColors:InputColors|null=null;
 const metadata=(total:string,colors:InputColors|null,pieces:readonly Piece[])=>({version:1,kind:'linear-video-filter',implementation:'linear-video-filter-v2',binding,frames:total,inputColors:colors,pieces});
 const bounds=stateful.map(stage=>{const s=stages[stage]!,configuration=pixelDitherConfiguration({pixelFormat:s.inputPixelFormat,width:s.inputWidth,height:s.inputHeight,metadata:{colorSpace:9,colorRange:2,colorPrimaries:2147483647,colorTransfer:2147483647}},{pixelFormat:s.pixelFormat,width:s.width,height:s.height},arithmetic);return {stage,configuration,frames:String(MAX),bytes:pixelDitherCheckpointBytes(configuration)};});
 const headerBound=new TextEncoder().encode(JSON.stringify(metadata(String(MAX),stateful.length?{colorSpace:2147483647,colorRange:2}:null,bounds))).length,maxCheckpointBytes=4+headerBound+bounds.reduce((sum,piece)=>sum+piece.bytes,0),checkpointable=operatorsCheckpointable&&headerBound<=65536&&maxCheckpointBytes<=2147483647;
 const active=()=>{if(busy||failed||disposed)throw new Error('Video filter plan is busy, failed or disposed');};
 const limit=(options:VideoFilterCheckpointLimits)=>{const maximum=options.maxCheckpointBytes??options.maxStateBytes+65540;options.signal?.throwIfAborted();if(!checkpointable)throw new Error('Video filter state codec is not implemented for a stateful operator');if(!Number.isSafeInteger(options.maxStateBytes)||options.maxStateBytes<stateBytes||!Number.isSafeInteger(maximum)||maximum<4||maximum>2147483647)throw new Error('Video filter checkpoint budget is invalid');return maximum;};
 const reset=(index:number)=>{contexts[index]?.dispose();contexts[index]=stages[index]!.operation?null:createPixelResizeContext();configs[index]=undefined;starts[index]=frames;};
 return {
  stateful,checkpointable,maxCheckpointBytes,
  get frames(){active();return frames;},
  run<T>(frame:VideoFrameData,apply:()=>T,sourceRange?:number):T{
   active();if(frames===MAX)throw new Error('Video filter frame counter exhausted');busy=true;
   try{
    if(stateful.length){const colors=inputColors({colorSpace:frame.metadata.colorSpace??2,colorRange:sourceRange??frame.metadata.colorRange??0});if(sourceColors&&JSON.stringify(sourceColors)!==JSON.stringify(colors))for(let index=0;index<contexts.length;index++)reset(index);sourceColors=colors;}
    const result=apply();frames++;return result;
   }catch(error){failed=true;throw error;}finally{busy=false;}
  },
  resize(index:number,frame:VideoFrameData,options:PixelResizeOptions):VideoFrameData{
   if(!busy)throw new Error('Video filter stage is outside execution');const s=stages[index]!;
   if(stateful.includes(index)){const config=pixelDitherConfiguration(frame,{pixelFormat:s.pixelFormat,width:s.width,height:s.height},options.arithmetic??'aarch64');if(configs[index]&&JSON.stringify(configs[index])!==JSON.stringify(config))reset(index);configs[index]=config;}
   return contexts[index]!(frame,s.width,s.height,{...options,outputPixelFormat:s.pixelFormat});
  },
  checkpoint(options:VideoFilterCheckpointLimits):Uint8Array{
   active();busy=true;try{
    const maximum=limit(options);if(frames<1n)throw new Error('Video filter checkpoint requires a complete frame');
    const pieces=stateful.map(index=>{const local=frames-starts[index]!;if(local<1n||contexts[index]!.frames!==local||!configs[index])throw new Error('Video filter component position mismatch');const bytes=contexts[index]!.checkpoint(options);return {stage:index,configuration:configs[index]!,frames:String(local),bytes};});
    const header=new TextEncoder().encode(JSON.stringify(metadata(String(frames),sourceColors,pieces.map(p=>({...p,bytes:p.bytes.length}))))),total=4+header.length+pieces.reduce((n,p)=>n+p.bytes.length,0);
    if(header.length>65536||total>maximum)throw new Error('Video filter checkpoint exceeds budget');const result=new Uint8Array(total);new DataView(result.buffer).setUint32(0,header.length,true);result.set(header,4);let at=4+header.length;for(const p of pieces){options.signal?.throwIfAborted();result.set(p.bytes,at);at+=p.bytes.length;}return result;
   }finally{busy=false;}
  },
  restore(bytes:Uint8Array,options:VideoFilterCheckpointLimits):void{
   active();if(frames!==0n)throw new Error('Only a fresh video filter plan can restore');busy=true;try{
    const maximum=limit(options);if(!(bytes instanceof Uint8Array)||bytes.length<4||bytes.length>maximum)throw new Error('Invalid video filter checkpoint bytes');const owned=new Uint8Array(bytes),length=new DataView(owned.buffer).getUint32(0,true);if(length<2||length>65536||4+length>owned.length)throw new Error('Invalid video filter checkpoint header');
    let value:unknown;try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(owned.subarray(4,4+length)));}catch{throw new Error('Invalid video filter checkpoint encoding');}
    if(!exact(value,['version','kind','implementation','binding','frames','inputColors','pieces']))throw new Error('Invalid video filter checkpoint fields');
    const m=value as {version:unknown;kind:unknown;implementation:unknown;binding:unknown;frames:unknown;inputColors:unknown;pieces:unknown};
    if(m.version!==1||m.kind!=='linear-video-filter'||m.implementation!=='linear-video-filter-v2'||m.binding!==binding||!count(m.frames)||options.expectedFrames!==undefined&&options.expectedFrames!==BigInt(m.frames)||!Array.isArray(m.pieces)||m.pieces.length!==stateful.length)throw new Error('Incompatible video filter checkpoint');
    const colors=stateful.length?inputColors(m.inputColors):null;if(!stateful.length&&m.inputColors!==null)throw new Error('Invalid video filter input colors');
    const accepted:typeof contexts=[],acceptedConfigs:typeof configs=[],acceptedStarts:bigint[]=[],pieces:Piece[]=[];let at=4+length;
    try{
     for(const [slot,piece]of m.pieces.entries()){
      if(!exact(piece,['stage','configuration','frames','bytes']))throw new Error('Invalid video filter component fields');const p=piece as Piece,s=stages[p.stage]!;
      if(p.stage!==stateful[slot]||!s||!count(p.frames)||BigInt(p.frames)>BigInt(m.frames)||!Number.isSafeInteger(p.bytes)||p.bytes<4||at+p.bytes>owned.length||!p.configuration||p.configuration.arithmetic!==arithmetic||p.configuration.sourcePixelFormat!==s.inputPixelFormat||p.configuration.sourceWidth!==s.inputWidth||p.configuration.sourceHeight!==s.inputHeight||p.configuration.pixelFormat!==s.pixelFormat||p.configuration.width!==s.width||p.configuration.height!==s.height)throw new Error('Video filter stage configuration mismatch');
      const context=createPixelResizeContext();accepted[p.stage]=context;context.restore(owned.subarray(at,at+p.bytes),p.configuration,{...options,expectedFrames:BigInt(p.frames)});
      const configuration=pixelDitherConfiguration({pixelFormat:p.configuration.sourcePixelFormat,width:p.configuration.sourceWidth,height:p.configuration.sourceHeight,metadata:{colorSpace:p.configuration.colorSpace,colorRange:p.configuration.colorRange,colorPrimaries:p.configuration.colorPrimaries,colorTransfer:p.configuration.colorTransfer}},{pixelFormat:p.configuration.pixelFormat,width:p.configuration.width,height:p.configuration.height},p.configuration.arithmetic);
      acceptedConfigs[p.stage]=configuration;acceptedStarts[p.stage]=BigInt(m.frames)-BigInt(p.frames);pieces.push({stage:p.stage,configuration,frames:p.frames,bytes:p.bytes});at+=p.bytes;
     }
     if(at!==owned.length)throw new Error('Trailing video filter checkpoint bytes');const canonical=new TextEncoder().encode(JSON.stringify(metadata(m.frames,colors,pieces))),header=owned.subarray(4,4+length);if(canonical.length!==header.length||canonical.some((b,i)=>b!==header[i]))throw new Error('Noncanonical video filter checkpoint metadata');
     for(const index of stateful){contexts[index]!.dispose();contexts[index]=accepted[index]!;configs[index]=acceptedConfigs[index];starts[index]=acceptedStarts[index]!;}frames=BigInt(m.frames);sourceColors=colors;
    }catch(error){for(const context of accepted)context?.dispose();throw error;}
   }finally{busy=false;}
  },
  dispose(){if(busy)throw new Error('Video filter plan is busy');for(const context of contexts)context?.dispose();disposed=true;},
 };
}
