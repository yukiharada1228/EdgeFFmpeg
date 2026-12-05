import {decodeImaWavBlock,encodePcm,ImaWavError} from '@edge-ffmpeg/avcodec';
export default {async fetch(request:Request):Promise<Response>{
 const body=await request.text();if(body.length>16384)return new Response('Fixture size limit',{status:400});
 const row=JSON.parse(body) as {data:string;channels:number;bits:2|3|4|5;align:number};
 if(typeof row.data!=='string'||row.data.length>8192)return new Response('Invalid fixture input',{status:400});
 const encoded=Uint8Array.from(atob(row.data),c=>c.charCodeAt(0));
 try{const decoded=decodeImaWavBlock({data:encoded,streamIndex:0,pts:0n,dts:0n,duration:null,timeBase:{num:1n,den:8000n},flags:1},{channels:row.channels,bitsPerCode:row.bits,blockAlign:row.align,sampleRate:8000},{maxFrameBytes:65536,signal:request.signal});
  const packet=encodePcm(decoded.frame,'pcm_s16le',{maxFrameBytes:65536,signal:request.signal});let text='';for(const byte of packet.data)text+=byte.toString(16).padStart(2,'0');
  return Response.json({samples:decoded.frame.samples,format:decoded.frame.sampleFormat,consumed:decoded.bytesConsumed,pcm:text});
 }catch(error){if(error instanceof ImaWavError)return Response.json({error:error.code});throw error;}
}} satisfies ExportedHandler;
