import type {PbmCliCase} from './pbm-cli-cases.js';
import {pbmCase} from './pbm-cases.js';
export const pbmDecodeRecoveryNames=['V','VB','VBW','VBBW','VBBBW','GAPS','BV','BBV','BBBV','B','EMPTY','TAIL','TRUNC','LOST'] as const;
export function pbmDecodeRecoveryCases(name:string):PbmCliCase[]{
 const a=pbmCase(9,9,0).data,b=Buffer.concat([Buffer.from('xx'),a]),w=pbmCase(9,9,7).data,sequences:Record<string,Uint8Array[]>={V:[a],VB:[a,b],VBW:[a,b,w],VBBW:[a,b,b,w],VBBBW:[a,b,b,b,w],GAPS:[a,b,b,w,b,b,a,b,b,w],BV:[b,a],BBV:[b,b,a],BBBV:[b,b,b,a],B:[b],EMPTY:[],TAIL:[a,Buffer.from('x')],TRUNC:[a,Buffer.from('P4\n9 9\n')],LOST:[a,Buffer.from('x'),w]},cases:PbmCliCase[]=[];
 for(const format of ['rawvideo','framecrc','image2pipe'])for(const xerror of [false,true])for(const limit of [null,0,1,2])for(const codec of ['rawvideo','pbm'])cases.push({name:`PBM decode ${name} ${format} xerror${xerror} limit${limit} ${codec}`,bytes:Buffer.concat(sequences[name]!),before:[...(xerror?['-xerror']:[]),'-f','image2pipe','-c:v','pbm'],after:['-c:v',codec,...(limit===null?[]:['-frames:v',String(limit)]),'-bitexact','-f',format]});return cases;
}
export {pbmCliTargets as pbmDecodeTargets} from './pbm-cli-cases.js';
export function pbmDecodeConversionCases(target:string):PbmCliCase[]{
 const cases:PbmCliCase[]=[];for(const row of pbmDecodeRecoveryCases('GAPS').filter(row=>row.name.includes('xerrorfalse limitnull rawvideo')))for(const rate of ['25','30000/1001'])for(const scalar of [false,true])cases.push({...row,name:row.name+' '+target+' rate'+rate+' scalar'+scalar,before:[...(scalar?['-cpuflags','0']:[]),...row.before,'-framerate',rate],after:[...row.after,'-pix_fmt',target]});return cases;
}
