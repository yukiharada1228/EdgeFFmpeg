import type {QoiRecoveryCase} from './qoi-recovery-cases.js';
function packet(alpha:boolean,kind:string){
 const header=[113,111,105,102,0,0,0,3,0,0,0,2,alpha?4:3,0],raster=Array.from({length:6}).flatMap((_,i)=>[alpha?255:254,20+i,40+i,60+i,...(alpha?[200+i]:[])]);
 let tail=[0,0,0,0,0,0,0,1];
 if(kind==='signature')header.splice(0,4,17,18,19,20);
 if(kind==='marker')tail=[2,3,4,5,6,7,8,9];
 if(kind==='short-marker')tail=[2,3,4,5];
 if(kind==='literal-tail')tail=alpha?[]:[2];
 if(kind==='extra')raster.push(13,14,15);
 if(kind==='overlong-run'){raster.splice(0,raster.length,253);tail=[2,3,4,5,6];}
 if(kind==='run-tail'){raster.splice(0,raster.length,197);tail=[2,3,4,5,6];}
 return Uint8Array.from([...header,...raster,...tail]);
}
export const qoiFramingCases:QoiRecoveryCase[]=[];
for(const alpha of [false,true])for(const kind of ['signature','marker','short-marker','literal-tail','extra','overlong-run','run-tail'])for(const codec of ['rawvideo','qoi','copy'])for(const format of ['framecrc','image2pipe'])qoiFramingCases.push({name:`${alpha?'rgba':'rgb'}/${kind}/${codec}/${format}`,bytes:packet(alpha,kind),before:['-f','image2pipe','-c:v','qoi'],after:['-c:v',codec,'-f',format]});
