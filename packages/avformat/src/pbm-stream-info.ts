// SPDX-License-Identifier: LGPL-2.1-or-later
// Pinned demux.c stream-info analysis model; see ../NOTICE-PBM.
import type {ReadHandle} from '@edge-ffmpeg/core';
import type {Rational} from '@edge-ffmpeg/avutil';
import {rescale} from '@edge-ffmpeg/avutil';
import {openPbmStream} from '@edge-ffmpeg/containers';
export async function probePbmStreamInfo(source:ReadHandle,streamOptions:{parserMode:'native';frameRate:Rational;maxPacketBytes:number;maxReadBytes:number;signal:AbortSignal}){
 const endProbe=new Error('PBM metadata probe complete'),options={rate:streamOptions.frameRate};
 let stop=false,readEnd=0n,limit=0n,bytes=0,count=0n;
 const probe=openPbmStream({...source,async readAt(at,length,abort){if(stop&&at>=limit)throw endProbe;const result=await source.readAt(at,length,abort);const end=at+BigInt(result.length);if(end>readEnd)readEnd=end;return result;}},streamOptions),scanner=probe[Symbol.asyncIterator]();
 try{for(;;){const next=await scanner.next();if(next.done)break;bytes+=next.value.data.length;count++;if(!stop&&(bytes>=5000000||count>1n&&rescale(count,{num:options.rate.den,den:options.rate.num},{num:1n,den:1000000n})>=5000000n)){stop=true;limit=readEnd;}}}catch(error){if(error!==endProbe)throw error;}finally{await scanner.return?.();}
 return {...(probe.dimensions??{width:0,height:0}),pixelFormatKnown:probe.pixelFormatKnown??false};
}
