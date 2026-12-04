import {pbmCase} from './pbm-cases.js';
import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
import type {PbmCliCase} from './pbm-cli-cases.js';
export const pbmFilterSpecs=['null','copy','vflip','format=gray,hflip','transpose=1','scale=7:11','format=gray,negate','scale=7:11,vflip,format=rgb24'];
export function pbmFilterCases(spec:string):PbmCliCase[]{
 const rows:PbmCliCase[]=[];for(const size of [[3,5],[9,9],[16,16]])for(const scalar of [false,true])for(const target of ['monow','monob','gray','rgb24','yuv420p'])for(const mux of ['rawvideo','framecrc']){
  const [w,h]=size as [number,number],one=pbmCase(w,h,0).data,two=pbmCase(w,h,4).data,bytes=new Uint8Array(one.length+two.length);bytes.set(one);bytes.set(two,one.length);
  rows.push({name:`${spec} ${w}x${h} ${target} ${mux} scalar${scalar}`,bytes,before:[...(scalar?['-cpuflags','0']:[]),'-f','pbm_pipe','-framerate','30000/1001'],after:['-vf',spec,'-c:v','rawvideo','-pix_fmt',target,'-bitexact','-f',mux]});
 }return rows;
}
export function pbmRawFilterCases(source:string):PbmCliCase[]{
 const rows:PbmCliCase[]=[];for(const spec of pbmFilterSpecs)for(const scalar of [false,true])for(const mux of ['image2pipe','framecrc']){const bytes=pngEncoderWire(pngEncoderFrame(source,9,9,false,0));rows.push({name:`raw ${source} ${spec} ${mux} scalar${scalar}`,bytes,before:[...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size','9x9','-framerate','25'],after:['-vf',spec,'-c:v','pbm','-bitexact','-f',mux]});}return rows;
}

export function pbmChangingFilterCases(spec:string):PbmCliCase[]{
 const rows:PbmCliCase[]=[];for(const target of ['monow','monob','gray','rgb24'])for(const scalar of [false,true])for(const mux of ['rawvideo','framecrc','image2pipe']){const parts=[[3,5],[9,9],[7,11]].map(([w,h],i)=>pbmCase(w!,h!,i).data),bytes=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let at=0;for(const p of parts){bytes.set(p,at);at+=p.length;}rows.push({name:`changing ${spec} ${target} ${mux} scalar${scalar}`,bytes,before:[...(scalar?['-cpuflags','0']:[]),'-f','pbm_pipe'],after:['-vf',spec,'-c:v',mux==='image2pipe'?'pbm':'rawvideo',...(mux==='image2pipe'?[]:['-pix_fmt',target]),'-bitexact','-f',mux]});}return rows;
}
