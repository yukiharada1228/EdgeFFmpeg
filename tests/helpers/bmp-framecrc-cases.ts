import {encodeBmp} from '@edge-ffmpeg/avcodec';
import {bmpColorInput,bmpColorSources} from './bmp-color-cases.js';
import {packedRgbFormats,packedRgbFrame} from './packed-rgb-cases.js';
import type {PackedRgbFormat} from './packed-rgb-cases.js';
export const bmpFrameCrcSources=[...bmpColorSources,...packedRgbFormats] as const;
export const bmpFrameCrcRates=[null,'30000/1001','7/3'] as const;
export function bmpFrameCrcInput(source:typeof bmpFrameCrcSources[number],width:number):Uint8Array{
 const packed=(packedRgbFormats as readonly string[]).includes(source);
 const original=packed?encodeBmp(packedRgbFrame(source as PackedRgbFormat,width,3),{maxFrameBytes:65536,maxPacketBytes:65536}).data:bmpColorInput(source as typeof bmpColorSources[number],width,3);
 const packets=[0,1,2].map(index=>{
  const data=original.slice(),view=new DataView(data.buffer,data.byteOffset,data.byteLength),offset=view.getUint32(10,true),depth=view.getUint16(28,true),stride=Math.ceil(width*depth/32)*4;
  for(let y=0;y<3;y++)for(let x=0;x<width*depth/8;x++)if(depth!==32||x%4!==3)data[offset+y*stride+x]=(data[offset+y*stride+x]!+index*43)&255;
  return data;
 });
 const input=new Uint8Array(packets.reduce((sum,packet)=>sum+packet.length,0));let at=0;
 for(const packet of packets){input.set(packet,at);at+=packet.length;}
 return input;
}
export function bmpFrameCrcArguments(rate:typeof bmpFrameCrcRates[number],codec:'rawvideo'|'bmp'|'copy'|null,target:string|null,limit:number,bitexact:boolean,scalar:boolean){
 return {before:[...(scalar?['-cpuflags','0']:[]),'-f','image2pipe','-c:v','bmp',...(rate?['-framerate',rate]:[])],after:[...(codec?['-c:v',codec]:[]),...(target?['-pix_fmt',target]:[]),'-frames:v',String(limit),...(bitexact?['-bitexact']:[]),'-f','framecrc']};
}
