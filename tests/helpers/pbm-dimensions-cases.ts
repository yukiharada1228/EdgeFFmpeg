import type {PbmCliCase} from './pbm-cli-cases.js';
import {pbmCase} from './pbm-cases.js';
export {monowTargets as pbmDimensionTargets} from './monow-cases.js';
export function pbmDimensionCases(target:string):PbmCliCase[]{
 const rows:PbmCliCase[]=[];for(const sizes of [[[3,5],[9,9],[3,5]],[[16,16],[7,11],[9,9]],[[1,1],[9,9],[1,1]],[[9,9],[1,1],[16,16]]])for(const scalar of [false,true])for(const format of ['rawvideo','framecrc','image2pipe'])for(const limit of [null,1,2]){
  const bytes=Buffer.concat(sizes.map(([w,h],i)=>pbmCase(w!,h!,i===1?4:0).data));rows.push({name:`PBM dimension ${sizes.map(x=>x.join('x')).join('/')} ${target} scalar${scalar} ${format} limit${limit}`,bytes,before:[...(scalar?['-cpuflags','0']:[]),'-f','pbm_pipe','-framerate','30000/1001'],after:['-c:v','rawvideo','-pix_fmt',target,...(limit===null?[]:['-frames:v',String(limit)]),'-bitexact','-f',format]});
 }return rows;
}
