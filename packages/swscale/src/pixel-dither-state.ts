// SPDX-License-Identifier: LGPL-2.1-or-later
// Factored low-color state/configuration support. See ../NOTICE.
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from './inverse.js';
import {frameInverseCoefficients} from './inverse-coefficients.js';
import {lowColorFormats,lowColorSources} from './low-color-formats.js';
export interface PixelDitherState {readonly width:number}
export interface PixelDitherConfiguration {
 readonly sourcePixelFormat:string;readonly sourceWidth:number;readonly sourceHeight:number;
 readonly pixelFormat:string;readonly width:number;readonly height:number;
 readonly arithmetic:PixelArithmetic;readonly colorSpace:number;readonly colorRange:number;readonly colorPrimaries:number;readonly colorTransfer:number;
}
interface Record {readonly errors:readonly Int32Array[];configuration:Readonly<PixelDitherConfiguration>|null;frames:bigint;busy:boolean;failed:boolean}
const states=new WeakMap<PixelDitherState,Record>(),MAX=(1n<<64n)-1n;
const fields=['sourcePixelFormat','sourceWidth','sourceHeight','pixelFormat','width','height','arithmetic','colorSpace','colorRange','colorPrimaries','colorTransfer'];
const exact=(value:unknown,names:readonly string[])=>!!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===names.length&&names.every(name=>Object.hasOwn(value,name));
export function pixelDitherStateBytes(width:number):number{if(!Number.isSafeInteger(width)||width<1||width>2147483647)throw new RangeError('Invalid dither width');return 12*(width+3);}
export function createPixelDitherState(width:number,options:{readonly maxStateBytes:number}):PixelDitherState{
 const bytes=pixelDitherStateBytes(width);if(!Number.isSafeInteger(options.maxStateBytes)||options.maxStateBytes<bytes)throw new RangeError('Dither state exceeds allocation limit');
 const state=Object.freeze({width});states.set(state,{errors:Array.from({length:3},()=>new Int32Array(width+3)),configuration:null,frames:0n,busy:false,failed:false});return state;
}
export function validatePixelDitherState(state:PixelDitherState|undefined,width:number):void{if(state&&(!states.has(state)||state.width!==width||states.get(state)!.failed||states.get(state)!.busy))throw new RangeError('Invalid, busy or failed dither state or width');}
/** Snapshot binding describes numeric scaler configuration, not a job identity.
 * The execution checkpoint envelope must bind job/input/graph and blob digest. */
export function pixelDitherConfiguration(frame:Pick<VideoFrameData,'width'|'height'|'pixelFormat'|'metadata'>,output:{readonly width:number;readonly height:number;readonly pixelFormat:string},arithmetic:PixelArithmetic='aarch64'):Readonly<PixelDitherConfiguration>{
 const source=pixelLayout(frame.pixelFormat,frame.width,frame.height),destination=pixelLayout(output.pixelFormat,output.width,output.height);
 if(!lowColorSources.includes(source.pixelFormat as 'gray')||!lowColorFormats.includes(destination.pixelFormat as 'rgb8')||!['aarch64','scalar','x86_64'].includes(arithmetic))throw new RangeError('Unsupported dither configuration');
 frameInverseCoefficients(frame.metadata);
 const colorPrimaries=frame.metadata.colorPrimaries??2,colorTransfer=frame.metadata.colorTransfer==='linear'?8:frame.metadata.colorTransfer??2;
 if(!Number.isInteger(colorPrimaries)||!Number.isInteger(colorTransfer)||Number(colorPrimaries)<0||Number(colorPrimaries)>2147483647||Number(colorTransfer)<0||Number(colorTransfer)>2147483647)throw new RangeError('Invalid dither color configuration');
 return Object.freeze({sourcePixelFormat:source.pixelFormat,sourceWidth:source.width,sourceHeight:source.height,pixelFormat:destination.pixelFormat,width:destination.width,height:destination.height,arithmetic,colorSpace:frame.metadata.colorSpace as number|undefined??2,colorRange:['monow','monob','rgb48be','rgba64be','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp',...lowColorFormats].includes(source.pixelFormat)?1:['gray','ya8','gray16be','ya16be'].includes(source.pixelFormat)?2:frame.metadata.colorRange===2?2:1,colorPrimaries:colorPrimaries as number,colorTransfer:colorTransfer as number});
}
function configuration(value:PixelDitherConfiguration):Readonly<PixelDitherConfiguration>{
 if(!exact(value,fields)||!Number.isInteger(value.colorSpace)||![1,2].includes(value.colorRange))throw new RangeError('Invalid dither configuration fields');
 const result=pixelDitherConfiguration({pixelFormat:value.sourcePixelFormat,width:value.sourceWidth,height:value.sourceHeight,metadata:{colorSpace:value.colorSpace,colorRange:value.colorRange,colorPrimaries:value.colorPrimaries,colorTransfer:value.colorTransfer}},{pixelFormat:value.pixelFormat,width:value.width,height:value.height},value.arithmetic);
 if(JSON.stringify(result)!==JSON.stringify(Object.fromEntries(fields.map(key=>[key,value[key as keyof PixelDitherConfiguration]]))))throw new RangeError('Noncanonical dither checkpoint configuration');return result;
}
/** Internal synchronous frame-boundary guard. */
export function beginPixelDitherFrame(state:PixelDitherState,frame:VideoFrameData,output:{width:number;height:number;pixelFormat:string},arithmetic:PixelArithmetic):Record{
 validatePixelDitherState(state,output.width);const record=states.get(state)!,config=pixelDitherConfiguration(frame,output,arithmetic);
 if(record.configuration&&JSON.stringify(record.configuration)!==JSON.stringify(config))throw new RangeError('Dither configuration mismatch');
 if(record.frames===MAX)throw new RangeError('Dither frame counter exhausted');record.configuration=config;record.busy=true;return record;
}
export function endPixelDitherFrame(record:Record,success:boolean):void{record.busy=false;if(success)record.frames++;else record.failed=true;}
export function disposePixelDitherState(state:PixelDitherState):void{if(states.get(state)?.busy)throw new RangeError('Dither state is busy');states.delete(state);}
export function pixelDitherStateFrames(state:PixelDitherState):bigint{validatePixelDitherState(state,state.width);const record=states.get(state);if(!record)throw new RangeError('Invalid dither state');return record.frames;}
interface Limits {readonly maxStateBytes:number;readonly maxCheckpointBytes?:number;readonly signal?:AbortSignal}
function limits(options:Limits):number{options.signal?.throwIfAborted();const max=options.maxCheckpointBytes??options.maxStateBytes+2052;if(!Number.isSafeInteger(options.maxStateBytes)||options.maxStateBytes<1||!Number.isSafeInteger(max)||max<4||max>2147483647)throw new RangeError('Invalid dither checkpoint limits');return max;}
function checksum(bytes:Uint8Array,signal?:AbortSignal):number{let a=1,b=0;for(let i=0;i<bytes.length;i++){if((i&4095)===0)signal?.throwIfAborted();a=(a+bytes[i]!)%65521;b=(b+a)%65521;}return ((b<<16)|a)>>>0;}
function checkSentinels(view:DataView,width:number,signal?:AbortSignal):void{for(let channel=0;channel<3;channel++)for(let x=0;x<width+3;x++){if((x&4095)===0)signal?.throwIfAborted();const value=view.getInt32(4*(channel*(width+3)+x),true);if(x>width&&value!==0)throw new RangeError('Invalid dither error row or sentinel');}}
const wireMetadata=(configuration:Readonly<PixelDitherConfiguration>,frames:string,checksum:number)=>({version:1,kind:'pixel-dither',implementation:'default-low-color-v3',configuration,frames,checksum});
/** Maximum canonical snapshot size for a configuration, including uint64 count and checksum spelling. */
export function pixelDitherCheckpointBytes(expected:PixelDitherConfiguration):number{const config=configuration(expected),header=new TextEncoder().encode(JSON.stringify(wireMetadata(config,String(MAX),4294967295)));if(header.length>2048)throw new RangeError('Dither checkpoint header exceeds limit');return 4+header.length+pixelDitherStateBytes(config.width);}
/** Canonical versioned little-endian state, only after complete frames. */
export function serializePixelDitherState(state:PixelDitherState,options:Limits):Uint8Array{
 const maximum=limits(options),record=states.get(state);if(!record||record.busy||record.failed||!record.configuration||record.frames<1n)throw new RangeError('Dither checkpoint requires a complete, initialized, non-busy frame boundary');
 record.busy=true;try{const payloadBytes=pixelDitherStateBytes(state.width);if(payloadBytes>options.maxStateBytes||payloadBytes+4>maximum)throw new RangeError('Dither checkpoint exceeds budget');
 const payload=new Uint8Array(payloadBytes),view=new DataView(payload.buffer);for(let channel=0;channel<3;channel++)for(let x=0;x<state.width+3;x++){if((x&4095)===0)options.signal?.throwIfAborted();view.setInt32(4*(channel*(state.width+3)+x),record.errors[channel]![x]!,true);}checkSentinels(view,state.width,options.signal);
 const header=new TextEncoder().encode(JSON.stringify(wireMetadata(record.configuration,String(record.frames),checksum(payload,options.signal))));
 if(header.length>2048||4+header.length+payloadBytes>maximum)throw new RangeError('Dither checkpoint exceeds budget');const result=new Uint8Array(4+header.length+payloadBytes);new DataView(result.buffer).setUint32(0,header.length,true);result.set(header,4);result.set(payload,4+header.length);options.signal?.throwIfAborted();return result;}finally{record.busy=false;}
}
/** Returned state owns its rows. A blob checksum detects accidental corruption;
 * content-addressed execution storage supplies the cryptographic integrity. */
export function restorePixelDitherState(bytes:Uint8Array,expected:PixelDitherConfiguration,options:Limits&{readonly expectedFrames?:bigint}):PixelDitherState{
 const maximum=limits(options),wanted=configuration(expected),payloadBytes=pixelDitherStateBytes(wanted.width);
 if(!(bytes instanceof Uint8Array)||bytes.length<4||bytes.length>maximum||payloadBytes>options.maxStateBytes)throw new RangeError('Invalid or oversized dither checkpoint');
 bytes=new Uint8Array(bytes);
 const headerBytes=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(0,true);if(headerBytes<2||headerBytes>2048||4+headerBytes+payloadBytes!==bytes.length)throw new RangeError('Invalid dither checkpoint length');
 let record:unknown;try{record=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(4,4+headerBytes)));}catch{throw new RangeError('Invalid dither checkpoint encoding');}
 if(!exact(record,['version','kind','implementation','configuration','frames','checksum']))throw new RangeError('Invalid dither checkpoint fields');const metadata=record as {version:unknown;kind:unknown;implementation:unknown;configuration:PixelDitherConfiguration;frames:unknown;checksum:unknown},config=configuration(metadata.configuration);
 if(metadata.version!==1||metadata.kind!=='pixel-dither'||metadata.implementation!=='default-low-color-v3'||JSON.stringify(config)!==JSON.stringify(wanted)||typeof metadata.frames!=='string'||!/^[1-9][0-9]{0,19}$/.test(metadata.frames)||BigInt(metadata.frames)>MAX||typeof metadata.checksum!=='number'||!Number.isInteger(metadata.checksum)||metadata.checksum<0||metadata.checksum>4294967295)throw new RangeError('Incompatible dither checkpoint');
 if(options.expectedFrames!==undefined&&(typeof options.expectedFrames!=='bigint'||options.expectedFrames<1n||options.expectedFrames>MAX||BigInt(metadata.frames)!==options.expectedFrames))throw new RangeError('Dither checkpoint frame position mismatch');
 const canonical=new TextEncoder().encode(JSON.stringify(wireMetadata(config,metadata.frames,metadata.checksum))),header=bytes.subarray(4,4+headerBytes);if(canonical.length!==header.length||canonical.some((value,index)=>value!==header[index]))throw new RangeError('Noncanonical dither checkpoint metadata');
 const payload=bytes.subarray(4+headerBytes),view=new DataView(payload.buffer,payload.byteOffset,payload.byteLength);if(checksum(payload,options.signal)!==metadata.checksum)throw new RangeError('Dither checkpoint checksum mismatch');checkSentinels(view,wanted.width,options.signal);
 const state=createPixelDitherState(wanted.width,options),restored=states.get(state)!;for(let channel=0;channel<3;channel++)for(let x=0;x<wanted.width+3;x++){if((x&4095)===0)options.signal?.throwIfAborted();restored.errors[channel]![x]=view.getInt32(4*(channel*(wanted.width+3)+x),true);}restored.configuration=config;restored.frames=BigInt(metadata.frames);return state;
}
