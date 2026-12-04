import type {VideoFrameData,MediaPacket} from '@edge-ffmpeg/avutil';
export const qoiOptions={maxFrameBytes:1048576,maxPacketBytes:1048576,maxResidentBytes:4194304};
export function qoiPacket(data:Uint8Array):MediaPacket{return {streamIndex:0,data,pts:17n,dts:17n,duration:1n,timeBase:{num:1001n,den:30000n},flags:1};}
export function qoiFrame(pixelFormat:'rgb24'|'rgba',width:number,height:number,pattern:string,padding=0,linear=false):VideoFrameData{
 const channels=pixelFormat==='rgba'?4:3,stride=width*channels+padding,data=new Uint8Array(stride*height).fill(231);let seed=0x12345678;
 const palette=[[0,0,0,255],[255,255,255,255],[0,0,0,0],[1,2,3,4],[255,0,255,128],[17,34,51,255]];
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){const n=y*width+x;let values:number[];
  if(pattern==='black')values=[0,0,0,255];else if(pattern==='alpha')values=[0,0,0,n&255];else if(pattern==='palette')values=palette[n%palette.length]!;else if(pattern==='ramp')values=[n&255,(n+1)&255,(n+2)&255,255];else if(pattern==='luma')values=[(n*13)&255,(n*13+5)&255,(n*13+2)&255,255];else if(pattern==='wrap')values=[(255-n)&255,n&255,(127+n)&255,255];else {values=[];for(let c=0;c<4;c++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;values.push(seed>>>24);}}
  data.set(values.slice(0,channels),y*stride+x*channels);
 }
 return {width,height,pixelFormat,planes:[data],linesizes:[stride],pts:{value:17n,timeBase:{num:1001n,den:30000n}},metadata:linear?{colorTransfer:'linear'}:{}};
}
export function qoiVisible(frame:VideoFrameData):Uint8Array{const channels=frame.pixelFormat==='rgba'?4:3,row=frame.width*channels,bytes=new Uint8Array(row*frame.height);for(let y=0;y<frame.height;y++)bytes.set(frame.planes[0]!.subarray(y*frame.linesizes[0]!,y*frame.linesizes[0]!+row),y*row);return bytes;}
export const qoiPatterns=['black','alpha','palette','ramp','luma','wrap','random'];
