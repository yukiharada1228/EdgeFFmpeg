import {decodePng,encodePng,inspectPngColor} from '@edge-ffmpeg/avcodec';
import type {PngColorState} from '@edge-ffmpeg/avcodec';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {colorCheckpointPlan,colorCheckpointSplits,colorCheckpointLimits} from './png-color-checkpoint.js';
export {colorCheckpointPlan,colorCheckpointSplits,colorCheckpointLimits};
export const iccCheckpointFilters=['format=pal8','scale=7:9,format=pal8,format=gray,format=bgr8,format=rgb24'];

/** Decoder state is replayed from immutable source, not included in a filter
 * checkpoint. ICC is a frame value; no previous profile may enter a later frame. */
export async function iccCheckpointFrames(bytes:Uint8Array,metadataModule:WebAssembly.Module,threads:number):Promise<VideoFrameData[]>{
 const packets:Uint8Array[]=[],view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);let begin=0,at=8;
 while(at<bytes.length){const length=view.getUint32(at),end=at+12+length;if(end>bytes.length)throw Error('Truncated test PNG');const last=bytes[at+4]===73&&bytes[at+5]===69&&bytes[at+6]===78&&bytes[at+7]===68;at=end;if(last){packets.push(bytes.subarray(begin,end));begin=end;at=end+8;}}
 if(begin!==bytes.length||packets.length!==35)throw Error('Test PNG frame count mismatch');
 const hint=inspectPngColor(packets[0]!,{maxPacketBytes:1048576}).metadata,gammas=new Int32Array(threads),frames:VideoFrameData[]=[];let p=hint.colorPrimaries,t=hint.colorTransfer;
 for(const [index,data]of packets.entries()){const slot=index%threads,state:PngColorState={colorPrimaries:p,colorTransfer:t,gamma:gammas[slot]!},color=inspectPngColor(data,{maxPacketBytes:1048576,state}),frame=await decodePng({data,streamIndex:0,pts:BigInt(index),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{metadataModule,maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:16777216,colorState:state});p=frame.metadata.colorPrimaries as number;t=frame.metadata.colorTransfer as number;gammas[slot]=color.state.gamma;frames.push(frame);}
 return frames;
}
export async function iccCheckpointEncode(frame:VideoFrameData,module:WebAssembly.Module,metadataModule:WebAssembly.Module):Promise<Uint8Array>{return (await encodePng(frame,{module,metadataModule,maxFrameBytes:1048576,maxPacketBytes:1048576,reserveExternalMemory:()=>()=>{}})).data;}
