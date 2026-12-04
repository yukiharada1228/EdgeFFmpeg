import {encodeRawVideo} from '@edge-ffmpeg/avcodec';
import {palettedColorFrame} from './bmp-color-cases.js';
import {packedRgbFrame} from './packed-rgb-cases.js';
export const indexedColorSources=['pal8','rgb555le','rgb565le','rgb444le'] as const;
export function rawIndexedColorInput(format:typeof indexedColorSources[number],width:number,height:number):Uint8Array{
 const packets:Uint8Array[]=[];
 for(let index=0;index<4;index++){
  const frame=format==='pal8'?palettedColorFrame(width,height):packedRgbFrame(format,width,height);
  for(const plane of frame.planes)for(let at=0;at<plane.length;at++)plane[at]=(plane[at]!+index*43)&255;
  packets.push(encodeRawVideo(frame,{num:30000n,den:1001n},{maxFrameBytes:65536}).data);
 }
 const input=new Uint8Array(packets.reduce((sum,packet)=>sum+packet.length,0));let at=0;
 for(const packet of packets){input.set(packet,at);at+=packet.length;}
 return input;
}
export const indexedColorSelections=[
 {name:'all',before:[],after:[]},
 {name:'two',before:[],after:['-frames:v','2']},
 {name:'output-time',before:[],after:['-ss','0.02','-t','0.05']},
 {name:'input-time',before:['-ss','0.02'],after:['-frames:v','2']},
 {name:'zero',before:[],after:['-frames:v','0']}
] as const;
