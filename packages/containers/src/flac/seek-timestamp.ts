/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Pinned FFmpeg flacdec.c flac_read_timestamp scheduling adaptation.
 * See ../../NOTICE-FLAC-PARSER. This deliberately discards unconsumed raw packet
 * tails like Native seeking; ordinary demux scheduling is unchanged.
 */
import {createFlacDescriptorParser,PARSER_FLAG_USE_CODEC_TS} from '@edge-ffmpeg/avcodec';
import {createFlacIntakeDiscovery} from './discovery.js';
import type {FlacRangeSource,FlacDiscoveryOptions} from './types.js';
export interface FlacSeekTimestamp {readonly position:bigint;readonly timestamp:bigint}
export async function readFlacSeekTimestamp(source:FlacRangeSource,start:bigint,options:Omit<FlacDiscoveryOptions,'startOffset'|'allowInputGaps'> & {readonly maxParserCalls?:number}):Promise<FlacSeekTimestamp|null>{
 const reader:FlacRangeSource=Object.freeze({size:source.size,readAt:source.readAt.bind(source)});
 const {signal,maxParserCalls=1000000}=options;
 if(typeof start!=='bigint'||start<0n||start>reader.size||!Number.isSafeInteger(maxParserCalls)||maxParserCalls<1)throw RangeError('Invalid FLAC timestamp lookup bounds');
 signal.throwIfAborted();const discovery=createFlacIntakeDiscovery(reader,{...options,startOffset:start,allowInputGaps:true}),parser=createFlacDescriptorParser({discover:discovery.discover,flags:PARSER_FLAG_USE_CODEC_TS,allowInputGaps:true,maxHeaders:128,maxCrcQueries:4096,maxLogicalFifoBytes:0x7fffffff});
 let physical=start;
 try{for(let calls=0;calls<maxParserCalls;calls++){
  signal.throwIfAborted();const bytes=Number(reader.size-physical<1024n?reader.size-physical:1024n);
  const result=await parser.parse({offset:physical,bytes,pos:start});physical+=BigInt(bytes);signal.throwIfAborted();
  if(result.packet&&result.parserPts!==null)return Object.freeze({position:result.nextFrameOffset-result.packet.bytes,timestamp:result.parserPts});
  if(bytes===0&&!result.packet)return null;
 }throw RangeError('FLAC timestamp parser call budget exceeded');}finally{parser.close();discovery.close();}
}
