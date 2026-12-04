import {encodeBmp} from '@edge-ffmpeg/avcodec';
export function bmpStreamInfoFormatCases():{name:string;input:Uint8Array}[]{
 const options={maxFrameBytes:4096,maxPacketBytes:4096},good=encodeBmp({width:5,height:4,pixelFormat:'bgr24',planes:[new Uint8Array(60)],linesizes:[15],pts:null,metadata:{}},options).data;
 const join=(first:Uint8Array)=>{const data=new Uint8Array(first.length+good.length);data.set(first);data.set(good,first.length);return data;},cases:{name:string;input:Uint8Array}[]=[];
 const base32=encodeBmp({width:3,height:3,pixelFormat:'bgra',planes:[new Uint8Array(36)],linesizes:[12],pts:null,metadata:{}},options).data;
 const masks32=[[0xff000000,0xff0000,0xff00,0xff],[0xff0000,0xff00,0xff,0xff000000],[0xff00,0xff0000,0xff000000,0xff],[0xff,0xff00,0xff0000,0xff000000],[0,0,0,0],[255,255,255,0]];
 for(const [index,masks]of masks32.entries()){
  const data=new Uint8Array(base32.length+16);data.set(base32.subarray(0,54));data.set(base32.subarray(54),70);const view=new DataView(data.buffer);view.setUint32(2,data.length,true);view.setUint32(10,70,true);view.setUint32(14,56,true);view.setUint32(30,3,true);for(const [channel,mask]of masks.entries())view.setUint32(54+channel*4,mask,true);
  cases.push({name:'mask32-'+index,input:join(data)});
 }
 for(const [index,[compression,masks]]of ([[3,[63488,2016,31]],[3,[31744,992,31]],[3,[3840,240,15]],[3,[0,0,0]],[1,[63488,2016,31]],[2,[63488,2016,31]]] as const).entries()){
  const data=encodeBmp({width:3,height:3,pixelFormat:'rgb565le',planes:[new Uint8Array(18)],linesizes:[6],pts:null,metadata:{}},options).data,view=new DataView(data.buffer);view.setUint32(30,compression,true);for(const [channel,mask]of masks.entries())view.setUint32(54+channel*4,mask,true);cases.push({name:'mask16-'+index,input:join(data)});
 }
 for(const depth of [1,4,8])for(const palette of depth===8?[false]:[false,true]){
  const format=palette?'pal8':'bgr24',frame={width:3,height:3,pixelFormat:format,planes:palette?[new Uint8Array(9),new Uint8Array(1024)]:[new Uint8Array(27)],linesizes:palette?[3,1024]:[9],pts:null,metadata:{}},data=encodeBmp(frame,options).data;
  new DataView(data.buffer).setUint16(28,depth,true);cases.push({name:`depth-${depth}-palette-${palette}`,input:join(data)});
 }
 return cases;
}
