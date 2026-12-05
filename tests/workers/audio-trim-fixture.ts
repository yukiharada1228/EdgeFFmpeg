import {trimAudio} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
export default {async fetch(request:Request):Promise<Response>{
 const input=await request.json() as {rate:number;channels:number;span:number;origin:number;planar:boolean;data:number[];selection:Record<string,string>};
 const bytes=Uint8Array.from(input.data),samples=bytes.length/(input.channels*2),source=async function*():AsyncGenerator<AudioFrameData>{
  for(let start=0;start<samples;start+=input.span){const count=Math.min(input.span,samples-start);yield {sampleRate:input.rate,channels:input.channels,channelLayout:input.channels===1?'mono':'stereo',sampleFormat:input.planar?'s16p':'s16',samples:count,planes:input.planar?Array.from({length:input.channels},(_,ch)=>Uint8Array.from({length:count*2},(_,i)=>bytes[(start+Math.floor(i/2))*input.channels*2+ch*2+i%2]!)):[bytes.subarray(start*input.channels*2,(start+count)*input.channels*2)],pts:{value:BigInt(start+input.origin),timeBase:{num:1n,den:BigInt(input.rate)}}};}
 };
 const result=[];
 for await(const frame of trimAudio(source(),Object.fromEntries(Object.entries(input.selection).map(([key,value])=>[key,BigInt(value)])),{maxFrameBytes:4096}))result.push({pts:frame.pts!.value.toString(),samples:frame.samples,planes:frame.planes.map(plane=>Array.from(plane))});
 return Response.json(result);
}};
