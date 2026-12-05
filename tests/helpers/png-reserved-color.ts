import {encodePng} from '@edge-ffmpeg/avcodec';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {pngChunk} from './png-cases.js';
export const pngReservedColorCases=[{colorPrimaries:0,colorTransfer:0,colorRange:0},{colorPrimaries:0,colorTransfer:8,colorRange:1},{colorPrimaries:1,colorTransfer:0,colorRange:2}];
/** Native decoder receives a literal cICP chunk, so its reserved frame enums do
 * not pass through rawvideo AVOptions (whose minimum is 1). Pixel fixtures use
 * the previously byte-verified encoder with all color metadata omitted. */
export async function pngReservedColorInput(frame:VideoFrameData,module:WebAssembly.Module,metadata:typeof pngReservedColorCases[number]):Promise<Uint8Array>{
 const plain=await encodePng({...frame,metadata:{}},{module,maxFrameBytes:1048576,maxPacketBytes:1048576,reserveExternalMemory:()=>()=>{}}),tag=pngChunk('cICP',Uint8Array.of(metadata.colorPrimaries,metadata.colorTransfer,0,metadata.colorRange===1?0:1)),data=new Uint8Array(plain.data.length+tag.length);data.set(plain.data.subarray(0,33));data.set(tag,33);data.set(plain.data.subarray(33),33+tag.length);return data;
}
