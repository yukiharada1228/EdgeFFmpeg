import {compileVideoFilterChain,compileVideoFilterGraph,createReplayVideoExecution} from '@edge-ffmpeg/avfilter';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {createDynamicScale} from '../../packages/avfilter/src/activation/dynamic-scale.js';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
export interface ThreadApiRow {description?:string;source:string;target:string;threads:number;engine:string;width:number;height:number;bytes:Uint8Array;arithmetic:PixelArithmetic}
const base={num:1n,den:25n},limits={maxFrameBytes:1048576,maxStateBytes:1048576,maxCheckpointBytes:1048576},EOF=-541478725;
function tight(frame:VideoFrameData){const layout=pixelLayout(frame.pixelFormat,frame.width,frame.height),out=new Uint8Array(layout.bytes);for(const [i,p]of layout.planes.entries())for(let y=0;y<p.height;y++)out.set(frame.planes[i]!.subarray(y*frame.linesizes[i]!,y*frame.linesizes[i]!+p.rowBytes),p.offset+y*p.rowBytes);return out;}
export async function runThreadApi(row:ThreadApiRow):Promise<Uint8Array>{
 const description=row.description??'null',layout=pixelLayout(row.source,row.width,row.height),frames=[0,1].map(n=>decodeRawVideo({streamIndex:0,data:row.bytes.subarray(n*layout.bytes,(n+1)*layout.bytes),pts:BigInt(n),dts:BigInt(n),duration:1n,timeBase:base,flags:1},{width:row.width,height:row.height,pixelFormat:row.source},limits)),geometry={format:row.source,width:row.width,height:row.height},config={arithmetic:row.arithmetic,filterThreads:row.threads},outputs:Uint8Array[]=[];
 const save=(frame:VideoFrameData)=>{if(frame.pts?.timeBase.num!==1n||frame.pts.timeBase.den!==25n||frame.pts.value!==BigInt(outputs.length))throw Error('Threaded graph lost source timestamps');outputs.push(tight(frame));};
 if(row.engine==='linear'){const plan=compileVideoFilterChain(description).plan(row.source,row.width,row.height,{...config,outputPixelFormat:row.target});config.filterThreads=17;try{for(const frame of frames)save(plan.apply(frame,limits));}finally{plan.dispose();}}
 else if(row.engine==='batch'){const plan=compileVideoFilterGraph(description).plan(geometry,[row.target],config);config.filterThreads=17;for(const frame of frames)save(plan.applyBatch([frame],{...limits,maxResidentBytes:16777216})[0]!);}
 else if(row.engine==='replay'){const execution=createReplayVideoExecution(description,[{geometry,timeBase:base,async *open(){yield* frames;}}],[row.target],{...limits,maxResidentBytes:16777216,maxSourceTraversals:4},config);config.filterThreads=17;try{for await(const frame of execution.outputs[0]!.frames)save(frame);}finally{await execution.close();}}
 else if(row.engine==='actor'){const actors=createFrameActors(description,{...config,maxSteps:4096,maxQueuedFrames:8,maxQueuedBytes:16777216,...limits,inputs:[{geometry,timeBase:base,frameRate:{num:25n,den:1n}}],targets:[row.target]});config.filterThreads=17;try{for(const frame of frames)actors.sendFrameInput(0,{kind:'frame',frame,duration:1n});actors.endInput(0,EOF,2n);for(let i=0;i<8;i++){const result=await actors.readFrame(0);if(result.code!==0){if(result.code!==EOF)throw Error('Unexpected actor completion');break;}save(result.event!.frame);}}finally{actors.dispose();}}
 else if(row.engine==='dynamic'){const scale=createDynamicScale({...config,inputWidth:row.width,inputHeight:row.height,pixelFormat:row.source,outputPixelFormat:row.target,width:'iw',height:'ih',numericProfile:row.arithmetic==='x86_64'?'linux-x64':'darwin-arm64',timeBase:base,...limits});config.filterThreads=17;try{for(const frame of frames)save(scale.process({kind:'frame',frame,duration:1n}).frame);}finally{scale.dispose();}}
 else throw Error('Unknown threaded API engine');
 if(outputs.length!==2)throw Error('Incomplete threaded API output');const out=new Uint8Array(outputs.reduce((n,b)=>n+b.length,0));let at=0;for(const b of outputs){out.set(b,at);at+=b.length;}return out;
}
