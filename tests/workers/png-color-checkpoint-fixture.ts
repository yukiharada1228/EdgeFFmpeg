import type {R2Bucket} from '@cloudflare/workers-types';
import {colorCheckpointFrames,colorCheckpointPlan,colorCheckpointLimits as limits,colorCheckpointSplits} from '../helpers/png-color-checkpoint.js';
import {pngEncoderWire} from '../helpers/png-encode-cases.js';
interface Spec {bytes:number[];filter:string;arithmetic:'aarch64'|'x86_64'}
const digest=async(bytes:Uint8Array)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array(bytes))),n=>n.toString(16).padStart(2,'0')).join('');
const join=(parts:readonly Uint8Array[])=>{const bytes=new Uint8Array(parts.reduce((sum,p)=>sum+p.length,0));let at=0;for(const part of parts){bytes.set(part,at);at+=part.length;}return bytes;};
export default {async fetch(request:Request,env:{MEDIA_BUCKET:R2Bucket}){
 try{
  const spec=await request.json() as Spec,input=Uint8Array.from(spec.bytes);if(input.length>1048576)throw Error('Input budget');const prefix='color-filter/'+await digest(join([input,new TextEncoder().encode(JSON.stringify([spec.filter,spec.arithmetic]))]))+'/',phase=new URL(request.url).pathname;
  if(phase==='/prepare')await env.MEDIA_BUCKET.put(prefix+'input',input);const stored=await env.MEDIA_BUCKET.get(prefix+'input');if(!stored||stored.size>1048576)throw Error('Missing input');const owned=new Uint8Array(await stored.arrayBuffer());if(await digest(owned)!==await digest(input))throw Error('Input fingerprint mismatch');const frames=await colorCheckpointFrames(owned);
  if(phase==='/prepare'){
   const plan=colorCheckpointPlan(spec.filter,frames[0]!,spec.arithmetic),parts:Uint8Array[]=[];try{for(const [i,frame]of frames.entries()){parts.push(pngEncoderWire(plan.apply(frame,limits)));const position=i+1;if(colorCheckpointSplits.includes(position)){const bytes=plan.checkpoint(limits),prefixBytes=join(parts),stateHash=await digest(bytes),prefixHash=await digest(prefixBytes);await env.MEDIA_BUCKET.put(prefix+'states/'+stateHash,bytes);await env.MEDIA_BUCKET.put(prefix+'prefixes/'+prefixHash,prefixBytes);await env.MEDIA_BUCKET.put(prefix+'handoff-'+position,JSON.stringify({position,stateHash,prefixHash}));}}return Response.json({prepared:true,frames:String(plan.frames)});}finally{plan.dispose();}
  }
  if(phase!=='/resume')throw Error('Unknown phase');const outputs:number[][]=[];
  for(const split of colorCheckpointSplits){const handoff=await env.MEDIA_BUCKET.get(prefix+'handoff-'+split);if(!handoff||handoff.size>1024)throw Error('Missing handoff');const m=await handoff.json<{position:number;stateHash:string;prefixHash:string}>();if(m.position!==split||!/^[a-f0-9]{64}$/.test(m.stateHash)||!/^[a-f0-9]{64}$/.test(m.prefixHash))throw Error('Invalid handoff');const state=await env.MEDIA_BUCKET.get(prefix+'states/'+m.stateHash),committed=await env.MEDIA_BUCKET.get(prefix+'prefixes/'+m.prefixHash);if(!state||state.size>1048576||!committed||committed.size>1048576)throw Error('Handoff budget');const bytes=new Uint8Array(await state.arrayBuffer()),prefixBytes=new Uint8Array(await committed.arrayBuffer());if(await digest(bytes)!==m.stateHash||await digest(prefixBytes)!==m.prefixHash)throw Error('Handoff digest mismatch');const plan=colorCheckpointPlan(spec.filter,frames[0]!,spec.arithmetic);
   try{plan.restore(bytes,{...limits,expectedFrames:BigInt(split)});const parts:Uint8Array[]=[prefixBytes];for(let i=split;i<frames.length;i++)parts.push(pngEncoderWire(plan.apply(frames[i]!,limits)));if(plan.frames!==35n)throw Error('Final position mismatch');outputs.push(Array.from(join(parts)));}finally{plan.dispose();}
  }
  return Response.json({outputs,frames:'35',splits:colorCheckpointSplits});
 }catch(error){return Response.json({error:error instanceof Error?error.message:String(error)},{status:400});}
}};
