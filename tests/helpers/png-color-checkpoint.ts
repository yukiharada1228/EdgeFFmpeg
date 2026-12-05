import {decodePng,inspectPngColor} from '@edge-ffmpeg/avcodec';
import type {PngColorState} from '@edge-ffmpeg/avcodec';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {compileVideoFilterChain} from '@edge-ffmpeg/avfilter';
export const colorCheckpointLimits={maxFrameBytes:1048576,maxStateBytes:1048576,maxCheckpointBytes:1048576};
export const colorCheckpointSplits=[1,2,3,7,14,17,34];
export const colorCheckpointFilters=['format=pal8','scale=7:9,format=pal8,format=gray,format=bgr8'];
export function colorCheckpointPlan(description:string,frame:VideoFrameData,arithmetic:'aarch64'|'x86_64'){return compileVideoFilterChain(description).plan(frame.pixelFormat,frame.width,frame.height,{arithmetic});}
/** Rebuild decoder state from the immutable input; only filter state is handed
 * off by these tests. The command backend has separate logical-worker tests. */
export async function colorCheckpointFrames(bytes:Uint8Array):Promise<VideoFrameData[]>{
 const frames:VideoFrameData[]=[];let state:PngColorState|undefined,begin=0,at=8;const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 while(at<bytes.length){const length=view.getUint32(at),end=at+12+length;if(end>bytes.length)throw Error('Truncated test PNG');const last=bytes[at+4]===73&&bytes[at+5]===69&&bytes[at+6]===78&&bytes[at+7]===68;at=end;if(!last)continue;const data=bytes.subarray(begin,end),frame=await decodePng({data,streamIndex:0,pts:BigInt(frames.length),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:4194304,...(state?{colorState:state}:{})});state=inspectPngColor(data,{maxPacketBytes:1048576,...(state?{state}:{})}).state;frames.push(frame);begin=end;at=end+8;}
 if(begin!==bytes.length||frames.length!==35)throw Error('Test PNG frame count mismatch');return frames;
}
