import {ffmpegReferenceMuxerSoftware} from '@edge-ffmpeg/containers';
import {pixelLayout,reduceBoundedRational} from '@edge-ffmpeg/avutil';
import type {MediaPacket,Rational} from '@edge-ffmpeg/avutil';
import type {WriteHandle} from '@edge-ffmpeg/core';
import {frameCrcChecksum} from '@edge-ffmpeg/containers';
import type {PacketListing} from '@edge-ffmpeg/containers';
/** The framecrc stream time base is avpriv_set_pts_info's av_reduce of the encoder time base; the packet timestamps keep
 * their values (av_packet_rescale_ts between equal rationals). */
export async function muxTimedRawVideo(output:WriteHandle,packets:AsyncIterable<MediaPacket>,options:{readonly width:number;readonly height:number;readonly pixelFormat:string;readonly timeBase:Rational;readonly sampleAspectRatio?:Rational;readonly framecrc:boolean;readonly listing?:PacketListing;readonly bitexact:boolean;readonly maxWriteBytes:number;readonly signal:AbortSignal}){
 const {signal,timeBase}=options,layout=pixelLayout(options.pixelFormat,options.width,options.height);let count=0n,previous:bigint|null=null;
 try{
  if(!Number.isSafeInteger(options.maxWriteBytes)||options.maxWriteBytes<1||timeBase.num<=0n||timeBase.den<=0n)throw new Error('Invalid timed rawvideo mux configuration');
  const write=async(data:Uint8Array)=>{for(let offset=0;offset<data.length;offset+=options.maxWriteBytes){signal.throwIfAborted();await output.write(data.subarray(offset,offset+options.maxWriteBytes));signal.throwIfAborted();}},text=new TextEncoder();
  // framemd5/framehash (hashenc.c, format_version 2) add their preamble and column lines around the framehash header.
  const listing=options.listing;
  if(options.framecrc){if(listing)await write(text.encode(listing.preamble));if(!options.bitexact)await write(text.encode('#software: '+ffmpegReferenceMuxerSoftware+'\n'));const stream=reduceBoundedRational(timeBase.num,timeBase.den);await write(text.encode(`#tb 0: ${stream.num}/${stream.den}\n#media_type 0: video\n#codec_id 0: rawvideo\n#dimensions 0: ${layout.width}x${layout.height}\n#sar 0: ${options.sampleAspectRatio?.num??0n}/${options.sampleAspectRatio?.den??1n}\n`));if(listing)await write(text.encode(listing.columns));}
  for await(const packet of packets){signal.throwIfAborted();if(packet.streamIndex!==0||packet.flags!==1||packet.data.length!==layout.bytes||packet.timeBase.num!==timeBase.num||packet.timeBase.den!==timeBase.den||packet.pts===null||packet.dts!==packet.pts||packet.duration===null||packet.duration<0n)throw new Error('Invalid timed rawvideo output packet');
   // ffmpeg_mux.c mux_fixup_ts: framecrc/framemd5/framehash (AVFMT_TS_NONSTRICT) raise a DTS below the previous one to it, PTS too (PTS
   // equals DTS here); rawvideo (AVFMT_NOTIMESTAMPS) ignores timestamps. Non-monotonic pts reach the muxer with -fps_mode passthrough.
   const stamp:bigint=previous!==null&&packet.pts<previous?previous:packet.pts;
   previous=stamp;if(options.framecrc){const pts=String(stamp).padStart(10);let checksum:string;if(listing){const row=listing.row();row.update(packet.data,signal);checksum=row.finish(packet.flags);}else checksum='0x'+frameCrcChecksum(packet.data,signal).toString(16).padStart(8,'0');await write(text.encode(`0, ${pts}, ${pts}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, ${checksum}\n`));}else await write(packet.data);count++;
  }
  signal.throwIfAborted();await output.commit();return count;
 }catch(error){try{await output.abort(error);}catch(cleanup){throw new AggregateError([error,cleanup],'Timed rawvideo mux and cleanup failed');}throw error;}
}
