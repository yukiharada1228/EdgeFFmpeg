import {planVideoCheckpointCommand,createVideoCheckpointPipeline} from '@edge-ffmpeg/avformat';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import type {VideoCheckpointPipelineLimits} from '@edge-ffmpeg/avformat';
export async function runCheckpointThreads(argv:string[],bytes:Uint8Array,arithmetic:PixelArithmetic,limits:VideoCheckpointPipelineLimits):Promise<Uint8Array>{
 let reads=0;const input={size:BigInt(bytes.length),async readAt(at:bigint,n:number){reads++;return bytes.slice(Number(at),Number(at)+Math.min(n,17));}};
 const plan=planVideoCheckpointCommand(argv,input,{arithmetic,unitFrames:1,unitPackets:1,limits});if(reads)throw Error('Planner read input');
 let pipeline=createVideoCheckpointPipeline(plan.config,input),state=await pipeline.create(),head={revision:0,inputPosition:'0',outputPosition:'0'};const chunks:Uint8Array[]=[];
 try{while(!state.finished){const unit=await pipeline.process(state,head);if(unit.output)chunks.push(unit.output);head={revision:head.revision+1,inputPosition:unit.inputPosition,outputPosition:String(BigInt(head.outputPosition)+BigInt(unit.output?.length??0))};const snapshot=pipeline.serialize(state);pipeline.dispose(state);pipeline=createVideoCheckpointPipeline(plan.config,input);state=await pipeline.restore(snapshot,head);}const length=chunks.reduce((n,b)=>n+b.length,0);if(BigInt(length)!==plan.pipeline.outputBytes)throw Error('Output bound differs');const output=new Uint8Array(length);let at=0;for(const chunk of chunks){output.set(chunk,at);at+=chunk.length;}return output;}finally{pipeline.dispose(state);}
}
