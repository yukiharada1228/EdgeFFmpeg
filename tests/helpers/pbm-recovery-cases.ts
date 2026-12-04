import {pbmCase} from './pbm-cases.js';
export function pbmRecoveryCases(){
 const a=pbmCase(9,9,0).data,b=pbmCase(9,9,7).data,rows:{name:string;bytes:Uint8Array}[]=[];
 for(const text of ['x','xx','xxx','\n','\n\n','P','P4','P4\n','P4\n0 3\n','P4\n3 0\n','#junk\n','Pbroken\n','P4\nfoo 3\n'])for(const where of ['prefix','middle','suffix']){const junk=Buffer.from(text);rows.push({name:where+' '+JSON.stringify(text),bytes:Buffer.concat(where==='prefix'?[junk,a]:where==='middle'?[a,junk,b]:[a,junk])});}
 for(const length of [4089,4090,4091,4092,4093,4094,4095,4096,4097,8190,8192]){
  rows.push({name:'ASCII boundary '+length,bytes:Buffer.concat([Buffer.from('P1\n1 1\n1\n#'+'x'.repeat(length)+'\n'),pbmCase(1,1,0).data])});
  rows.push({name:'binary boundary '+length,bytes:Buffer.concat([pbmCase(1,length,0).data,b])});
 }
 for(const extra of [1,2,3,7,31])rows.push({name:'CRLF trailing '+extra,bytes:Buffer.concat([pbmCase(9,9,2).data,Buffer.alloc(extra,120)])});
 for(const count of [1,2,3,8]){const row=pbmCase(9,9,0).data;rows.push({name:'truncated binary '+count,bytes:row.subarray(0,row.length-count)});}
 return rows;
}
