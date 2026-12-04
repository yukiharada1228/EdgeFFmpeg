import {encodeBmp} from '@edge-ffmpeg/avcodec';
import {bmpFrameCrcCopyErrorInput} from './bmp-framecrc-copy-errors.js';
export interface BmpStreamInfoLimitCase {name:string;rate:string;input:Uint8Array;byteLimit?:number}
export function bmpStreamInfoLimitCases():BmpStreamInfoLimitCase[]{
 const good=encodeBmp({width:5,height:4,pixelFormat:'bgr24',planes:[new Uint8Array(60)],linesizes:[15],pts:null,metadata:{}},{maxFrameBytes:4096,maxPacketBytes:4096}).data;
 const join=(packets:Uint8Array[])=>{const data=new Uint8Array(packets.reduce((sum,packet)=>sum+packet.length,0));let at=0;for(const packet of packets){data.set(packet,at);at+=packet.length;}return data;};
 const rows:BmpStreamInfoLimitCase[]=[];
 for(const rate of ['25','30000/1001','7/3','1/10','10000001/2000000'])for(const count of [1,2,10,11,12,124,125,126,149,150]){
  const packets=Array.from({length:count},(_,index)=>{const data=bmpFrameCrcCopyErrorInput(28,0,2);new DataView(data.buffer).setInt32(18,7+index,true);return data;});
  rows.push({name:`time-${rate}-${count}`,rate,input:join([...packets,good])});
 }
 for(const [a,b]of [[2500000,2499999],[2500000,2500000],[4999999,90],[5000000,90]] as const){
  const packets=[a,b].map((size,index)=>{const data=new Uint8Array(size),head=bmpFrameCrcCopyErrorInput(28,0,2);data.set(head);const view=new DataView(data.buffer);view.setUint32(2,size,true);view.setInt32(18,7+index,true);return data;});
  rows.push({name:`bytes-${a}-${b}`,rate:'25',input:join([...packets,good]),...(a>=5000000?{byteLimit:a}:a+b>=5000000?{byteLimit:a+b}:{})});
 }
 return rows;
}
