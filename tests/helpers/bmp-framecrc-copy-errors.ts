import {encodeBmp} from '@edge-ffmpeg/avcodec';
export const bmpFrameCrcCopyErrors=[[18,0,4],[22,0,4],[26,0,2],[28,0,2],[28,6,2],[30,10,4],[10,5000,4],[28,16,2],[18,1000000,4],[22,2147483648,4],[18,2147483647,4],[30,3,4]] as const;
export function bmpFrameCrcCopyErrorInput(offset:number,value:number,kind:2|4):Uint8Array{
 const input=encodeBmp({width:3,height:3,pixelFormat:'bgr24',planes:[new Uint8Array(27)],linesizes:[9],pts:null,metadata:{}},{maxFrameBytes:4096,maxPacketBytes:4096}).data;
 const view=new DataView(input.buffer,input.byteOffset,input.byteLength);if(kind===2)view.setUint16(offset,value,true);else view.setUint32(offset,value,true);return input;
}
