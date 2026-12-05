import {PngMetadataInflater} from './png-metadata.js';
import type {OwnedPngMetadata} from './png-metadata.js';
import {PngError} from './png-error.js';
/** Opaque ICC bytes and raw PNG keyword, owned independently of the packet. */
export interface PngIccProfile {readonly data:Uint8Array;readonly name:Uint8Array}
export interface PngIccRange {readonly offset:number;readonly length:number;readonly beforeIdat:boolean}
export interface PngIccOptions {
 readonly module?:WebAssembly.Module;readonly maxInflatedBytes:number;readonly maxProfileBytes:number;
 readonly maxResidentBytes:number;readonly residentBytes:number;readonly attach:boolean;readonly signal?:AbortSignal;
}
/** Validate every iCCP, including late/discarded chunks. Only the last early
 * profile attaches; all expansion counts against one frame's inflation bound. */
export function decodePngIcc(data:Uint8Array,ranges:readonly PngIccRange[],options:PngIccOptions):PngIccProfile|undefined{
 if(!ranges.length)return undefined;
 if(!options.module)throw new PngError('PNG ICC metadata module is required');
 let resident=options.residentBytes,expanded=0,profile:PngIccProfile|undefined,owned:OwnedPngMetadata|undefined,releaseName:(()=>void)|undefined;
 const reserve=(bytes:number)=>{if(bytes>options.maxResidentBytes-resident)throw new PngError('PNG ICC resident memory exceeds budget');resident+=bytes;return ()=>{resident-=bytes;};};
 let decoder:PngMetadataInflater|undefined;
 try{
  decoder=new PngMetadataInflater({module:options.module,reserveExternalMemory:reserve,...(options.signal?{signal:options.signal}:{})});
  for(const range of ranges){
   options.signal?.throwIfAborted();let length=0;
   while(length<range.length&&data[range.offset+length]!==0){if(++length>=80)throw new PngError('PNG ICC keyword exceeds 79 bytes');}
   // Native's bounded byte reader returns zero at EOF without advancing.
   const methodAt=Math.min(range.length,length+1);if(methodAt<range.length&&data[range.offset+methodAt]!==0)throw new PngError('Invalid PNG ICC compression method');
   const start=range.offset+Math.min(range.length,methodAt+1),end=range.offset+range.length,retain=range.beforeIdat&&options.attach;
   const limit=Math.min(options.maxInflatedBytes-expanded,retain?options.maxProfileBytes-length:2147483647);
   if(limit<0)throw new PngError('PNG ICC frame payload exceeds budget');
   const next=decoder.inflate(data.subarray(start,end),limit);expanded+=next.data.length;
   if(retain){let nameLease:(()=>void)|undefined;try{nameLease=reserve(length);const name=new Uint8Array(data.subarray(range.offset,range.offset+length));owned?.release();releaseName?.();owned=next;releaseName=nameLease;profile={data:next.data,name};}catch(error){next.release();nameLease?.();throw error;}}
   else next.release();
  }
  return profile;
 }catch(error){options.signal?.throwIfAborted();throw error instanceof PngError?error:new PngError(error instanceof Error?error.message:'PNG ICC decoding failed');}
 finally{try{decoder?.close();}finally{owned?.release();releaseName?.();}}
}
