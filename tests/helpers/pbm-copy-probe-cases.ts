import {pbmRecoveryCases} from './pbm-recovery-cases.js';
import type {PbmCliCase} from './pbm-cli-cases.js';
export function pbmCopyProbeCases():PbmCliCase[]{
 const cases:PbmCliCase[]=[];for(const count of [30,40,41,42,70,125,126,127,200,1000])for(const rate of ['25','30000/1001'])for(const limit of [0,1]){const rows:Uint8Array[]=[];for(let i=0;i<count;i++){const last=i===count-1,width=last?9:1,height=last?9:100;rows.push(Buffer.from(`P4\n${width} ${height}\n`),Buffer.alloc(Math.ceil(width/8)*height));}cases.push({name:`PBM metadata packets${count} rate${rate} limit${limit}`,bytes:Buffer.concat(rows),before:['-f','image2pipe','-c:v','pbm','-framerate',rate],after:['-c:v','copy','-frames:v',String(limit),'-bitexact','-f','framecrc']});}return cases;
}

export function pbmCopyRecoveryCases(){return [...pbmRecoveryCases(),...[0,1,2].map(size=>({name:'copy short input '+size,bytes:Buffer.alloc(size,120)}))];}
