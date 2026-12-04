import {pbmCase,pbmSizes} from './pbm-cases.js';
import {monowTargets} from './monow-cases.js';
import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
export interface PbmCliCase {name:string;bytes:Uint8Array;before:string[];after:string[]}
export const pbmCliTargets=['monow',...monowTargets];
export function pbmCliCases(target:string):PbmCliCase[]{
 const cases:PbmCliCase[]=[];for(const [width,height]of pbmSizes)for(const scalar of [false,true])for(const format of ['rawvideo','framecrc'])for(const rate of ['25','30000/1001']){
  const rows=[0,1,3,7,8,9].map(v=>pbmCase(width,height,v).data),bytes=new Uint8Array(rows.reduce((sum,row)=>sum+row.length,0));let offset=0;for(const row of rows){bytes.set(row,offset);offset+=row.length;}
  cases.push({name:`PBM ${width}x${height} ${target} ${format} scalar${scalar} rate${rate}`,bytes,before:[...(scalar?['-cpuflags','0']:[]),'-f','image2pipe','-c:v','pbm','-framerate',rate],after:['-map','0:v:0','-c:v','rawvideo','-pix_fmt',target,'-f',format]});
 }return cases;
}
export function pbmCliEncodingCases():PbmCliCase[]{
 const cases:PbmCliCase[]=[];for(const [width,height]of pbmSizes)for(const input of ['raw','pbm'])for(const format of ['image2pipe','framecrc','rawvideo'])for(const bitexact of [false,true])for(const rate of ['25','30000/1001']){
  const raw=pngEncoderWire(pngEncoderFrame('monow',width,height,false,0)),one=input==='raw'?raw:pbmCase(width,height,1).data,bytes=new Uint8Array(one.length*3);for(let i=0;i<3;i++)bytes.set(one,i*one.length);
  cases.push({name:`encode PBM ${width}x${height} ${input} ${format} bitexact${bitexact} rate${rate}`,bytes,before:input==='raw'?['-f','rawvideo','-pixel_format','monow','-video_size',`${width}x${height}`,'-framerate',rate]:['-f','image2pipe','-c:v','pbm','-framerate',rate],after:[...(bitexact?['-bitexact']:[]),'-c:v','pbm','-frames:v','2','-f',format]});
 }return cases;
}
export function pbmCliCopyCases():PbmCliCase[]{
 const base=pbmCliCases('monow')[0]!;const cases:PbmCliCase[]=[];for(const format of ['image2pipe','framecrc','rawvideo'])for(const bitexact of [false,true])for(const frames of ['0','1','2','20'])cases.push({...base,name:`copy PBM ${format} bitexact${bitexact} frames${frames}`,after:[...(bitexact?['-bitexact']:[]),'-c:v','copy','-frames:v',frames,'-f',format]});return cases;
}
