import {decodeQoi,encodeQoi} from '@edge-ffmpeg/avcodec';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
export default {async fetch(request:Request){
 const row=await request.json() as {width:number;height:number;pixelFormat:string;planes:number[][];linesizes:number[];metadata:Record<string,unknown>;encoded:number[];maxFrameBytes:number;maxPacketBytes:number;maxResidentBytes:number;cancel?:boolean};
 const controller=new AbortController();if(row.cancel)controller.abort(new Error('cancel-qoi'));const options={maxFrameBytes:row.maxFrameBytes,maxPacketBytes:row.maxPacketBytes,maxResidentBytes:row.maxResidentBytes,signal:controller.signal},frame:VideoFrameData={width:row.width,height:row.height,pixelFormat:row.pixelFormat,planes:row.planes.map(p=>Uint8Array.from(p)),linesizes:row.linesizes,metadata:row.metadata,pts:{value:17n,timeBase:{num:1001n,den:30000n}}};
 try{const encoded=encodeQoi(frame,options),decoded=decodeQoi({...encoded,data:Uint8Array.from(row.encoded)},options);return Response.json({encoded:Array.from(encoded.data),decoded:Array.from(decoded.planes[0]!),pixelFormat:decoded.pixelFormat,width:decoded.width,height:decoded.height,pts:decoded.pts!.value.toString(),timeBase:{num:decoded.pts!.timeBase.num.toString(),den:decoded.pts!.timeBase.den.toString()},metadata:decoded.metadata});}
 catch(error){return Response.json({error:error instanceof Error?error.message:String(error)});}
}};
