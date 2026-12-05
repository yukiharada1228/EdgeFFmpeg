import {spawnSync} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
/** Native's threaded frame-limit stop may race a queued decoder error. Keep
 * every boundary case and sample eight actual traces, with exact bytes and
 * publication state attached to each status. Ordinary cases use one trace. */
export function bmpDecodeErrorNative(binary:string,before:string[],input:string,after:string[],output:string,name:string){
 const samples=Array.from({length:name.startsWith('tail/')?8:1},(_,i)=>{const path=output+'.'+i,result=spawnSync(binary,['-v','error',...before,'-i',input,...after,path],{timeout:10000,maxBuffer:1048576});if(result.error||result.signal)throw result.error??Error('Native terminated: '+result.signal);const published=existsSync(path);return {...result,stdout:published?readFileSync(path):Buffer.alloc(0),published};});
 return {...samples[0]!,samples};
}
