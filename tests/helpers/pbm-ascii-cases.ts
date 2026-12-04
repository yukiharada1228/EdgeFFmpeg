import {pbmCase,pbmSizes} from './pbm-cases.js';
import {monowTargets} from './monow-cases.js';
import type {PbmCliCase} from './pbm-cli-cases.js';
export const pbmAsciiTargets=['monow',...monowTargets];
export function pbmAsciiStream(width:number,height:number,variant:number):Uint8Array{
 const rows=variant===0?[4,5,6]:variant===1?[4,7,5,8,6,9]:[6,4];
 const suffixes=variant===2?['\n# P4 P1 digits 019\n\t','\n# final P4 31 without newline']:rows.map((_,i)=>i===rows.length-1?'\n# EOF P4 31':'\n# between P1 31\n');
 return Buffer.concat(rows.map((v,i)=>Buffer.concat([pbmCase(width,height,v).data,Buffer.from(v>=4&&v<=6?suffixes[i]??'':'')])));
}
export function pbmAsciiCases(target:string):PbmCliCase[]{
 const cases:PbmCliCase[]=[];for(const [width,height]of pbmSizes)for(const scalar of [false,true])for(const format of ['rawvideo','framecrc'])for(const variant of [0,1,2])cases.push({name:`P1 ${width}x${height} ${target} ${format} scalar${scalar} variant${variant}`,bytes:pbmAsciiStream(width,height,variant),before:[...(scalar?['-cpuflags','0']:[]),'-f','image2pipe','-c:v','pbm','-framerate','30000/1001'],after:['-c:v','rawvideo','-pix_fmt',target,'-f',format]});return cases;
}
export function pbmAsciiCopyEncodeCases():PbmCliCase[]{
 const cases:PbmCliCase[]=[];for(const [width,height]of pbmSizes)for(const variant of [0,1,2])for(const codec of ['copy','pbm'])for(const format of ['image2pipe','framecrc'])for(const limit of [0,1,2,20])cases.push({name:`P1 ${width}x${height} variant${variant} ${codec} ${format} limit${limit}`,bytes:pbmAsciiStream(width,height,variant),before:['-f','image2pipe','-c:v','pbm','-framerate','25'],after:['-c:v',codec,'-frames:v',String(limit),'-f',format]});return cases;
}
