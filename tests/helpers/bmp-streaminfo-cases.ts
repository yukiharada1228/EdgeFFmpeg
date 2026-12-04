import {encodeBmp} from '@edge-ffmpeg/avcodec';
import {bmpFrameCrcCopyErrors,bmpFrameCrcCopyErrorInput} from './bmp-framecrc-copy-errors.js';
export const bmpStreamInfoOrders=['bad-bad','bad-bad-good','good-bad-bad'] as const;
export function bmpStreamInfoInput(first:number,second:number,order:typeof bmpStreamInfoOrders[number]):Uint8Array{
 const a=bmpFrameCrcCopyErrors[first]!,b=bmpFrameCrcCopyErrors[second]!,badA=bmpFrameCrcCopyErrorInput(a[0],a[1],a[2]),badB=bmpFrameCrcCopyErrorInput(b[0],b[1],b[2]);
 const good=encodeBmp({width:5,height:4,pixelFormat:'bgr24',planes:[new Uint8Array(60)],linesizes:[15],pts:null,metadata:{}},{maxFrameBytes:4096,maxPacketBytes:4096}).data;
 const packets=order==='bad-bad'?[badA,badB]:order==='bad-bad-good'?[badA,badB,good]:[good,badA,badB];
 const input=new Uint8Array(packets.reduce((sum,packet)=>sum+packet.length,0));let at=0;
 for(const packet of packets){input.set(packet,at);at+=packet.length;}
 return input;
}
