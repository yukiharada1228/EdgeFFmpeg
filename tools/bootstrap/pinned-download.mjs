import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
/** Retry transport failures without ever returning bytes that miss the reviewed pin. */
export async function downloadPinnedArchive(source,expected,{fetchImpl=fetch,attempts=3,timeoutMs=30000,maxBytes=8388608,retryDelayMs=250,log=()=>{}}={}){
 if(typeof source!=='string'||!/^https:\/\//.test(source)||typeof expected!=='string'||!/^[a-f0-9]{64}$/.test(expected)||!Number.isInteger(attempts)||attempts<1||attempts>3||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||!Number.isSafeInteger(maxBytes)||maxBytes<1||!Number.isSafeInteger(retryDelayMs)||retryDelayMs<0)throw Error('Invalid pinned archive download settings');
 let last;
 for(let attempt=1;attempt<=attempts;attempt++){
  try{
   const response=await fetchImpl(source,{signal:AbortSignal.timeout(timeoutMs),cache:'no-store',headers:{'accept-encoding':'identity'}});
   if(!response.ok){await response.body?.cancel();throw Error('HTTP '+response.status);}
   const length=Number(response.headers.get('content-length'));if(Number.isFinite(length)&&length>maxBytes){await response.body?.cancel();throw Error('Archive content length exceeds byte limit');}
   if(!response.body)throw Error('Archive response has no body');
   const reader=response.body.getReader(),chunks=[];let total=0;
   try{for(;;){const next=await reader.read();if(next.done)break;total+=next.value.byteLength;if(total>maxBytes){await reader.cancel();throw Error('Archive body exceeds byte limit');}chunks.push(next.value);}}finally{reader.releaseLock();}
   const bytes=Buffer.concat(chunks,total),actual=createHash('sha256').update(bytes).digest('hex');
   if(actual!==expected)throw Error(`Archive hash mismatch: sha256=${actual}, bytes=${total}, content-type=${response.headers.get('content-type')??'unset'}`);
   return bytes;
  }catch(error){last=error;if(attempt<attempts){log(`Pinned archive attempt ${attempt}/${attempts} failed: ${error instanceof Error?error.message:String(error)}; retrying the same pinned source`);await delay(retryDelayMs*attempt);}}
 }
 throw new Error(`Pinned archive download failed after ${attempts} attempts: ${last instanceof Error?last.message:String(last)}`,{cause:last});
}
