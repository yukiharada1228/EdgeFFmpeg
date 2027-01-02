import {muxerSoftware} from './reference-metadata.js';
import type {ReferenceMetadataProfile} from './reference-metadata.js';
import type { WriteHandle } from '@edge-ffmpeg/core';
import type { MediaPacket, AudioOutputCodec, AudioPacketSchedule, PacketSideData } from '@edge-ffmpeg/avutil';
import { rawPcmCodec } from './raw-pcm.js';
import { deinterleavePcm, isPlanarPcmCodec, PLANAR_PCM_SAMPLE_BYTES } from '@edge-ffmpeg/avcodec';

export class FrameCrcError extends Error {}
export interface FrameCrcAudioFormat {
  /** A PCM codec, a planar PCM codec, adpcm_ima_wav, adpcm_ms, adpcm_ima_qt, adpcm_swf, adpcm_yamaha, mp2, pcm_dvd or pcm_bluray. */
  readonly codec: AudioOutputCodec;
  /** Channel count; required for a planar PCM codec, whose packets arrive as the packed codec's bytes and are regrouped
   * by channel per Native packet (pcm.c ENCODE_PLANAR) before they are checksummed. */
  readonly channels?: number;
  /** Codec extradata (adpcm_ms); absent for PCM, adpcm_ima_wav and mp2, so no #extradata line. */
  readonly extradata?: Uint8Array;
  readonly sampleRate: number;
  /** FFmpeg channel-layout description supplied by the stream planner. */
  readonly channelLayout: string;
}
export interface FrameCrcOptions {
  readonly maxWriteBytes: number;
  readonly bitexact?: boolean;
  readonly metadataProfile?: ReferenceMetadataProfile;
  readonly signal?: AbortSignal;
  /** Regroup contiguous zero-based PCM chunks without buffering a whole packet. */
  readonly framing?: {
    readonly blockAlign: number;
    readonly samplesPerPacket: bigint;
    readonly firstPacketSamples?: bigint;
    readonly sampleCount: bigint;
    readonly startPts?: bigint;
    readonly packetSchedule?:AudioPacketSchedule;
    readonly sections?:readonly {readonly samples:bigint;readonly span:bigint;readonly firstPacketSamples?:bigint}[];
  };
  /** Per-packet listing flavour; absent, framecrc (crcenc.c framecrc_write_packet). framemd5/framehash pass theirs (hashenc.c). */
  readonly listing?: PacketListing;
}
/** One row's checksum, fed every payload byte of the packet in order. */
export interface PacketRowChecksum {update(data:Uint8Array,signal?:AbortSignal):void;
  /** Text after the size column, excluding the newline; sideData is the packet's AVPacketSideData list (", S=" suffix). */
  finish(flags:number,sideData?:readonly PacketSideData[]):string}
/**
 * The muxer-specific parts of a per-packet listing: lines before ff_framehash_write_header (#software and the stream lines),
 * lines after it, and the row checksum. Row ordering, timestamps and regrouping are shared.
 */
export interface PacketListing {readonly preamble:string;readonly columns:string;row():PacketRowChecksum;
  /** The '#extradata' line for a stream with extradata, written after the preamble and before #software. */
  extradata(data:Uint8Array):string}
/** av_packet_side_data_name for the side data types packets here can carry. */
export const packetSideDataName:Readonly<Record<PacketSideData['type'],string>>=Object.freeze({skip_samples:'Skip Samples',strings_metadata:'Strings Metadata'});
/** framecrc: seed-0 Adler-32 as 0x%08x, then F=0x%X for non-key flags, then ', S=%d' and per side data ', name, %8zu, 0x%08x' (seed-0 Adler-32). */
/** framecrc_write_header: '#extradata 0: %8d, 0x%08x' (seed-0 Adler-32) before ff_framehash_write_header. */
export const frameCrcListing:PacketListing=Object.freeze({preamble:'',columns:'',extradata(data:Uint8Array){return `#extradata 0: ${String(data.length).padStart(8)}, 0x${updateChecksum(data,0).toString(16).padStart(8,'0')}\n`;},row(){
  let crc=0;
  return {update(data:Uint8Array,signal?:AbortSignal){crc=updateChecksum(data,crc,signal);},finish(flags:number,sideData?:readonly PacketSideData[]){
    const side=sideData?.length?`, S=${sideData.length}`+sideData.map(entry=>`, ${packetSideDataName[entry.type]}, ${String(entry.data.length).padStart(8)}, 0x${updateChecksum(entry.data,0).toString(16).padStart(8,'0')}`).join(''):'';
    return `0x${crc.toString(16).padStart(8,'0')}${flags===1?'':`, F=0x${flags.toString(16).toUpperCase()}`}${side}`;
  }};
}});
/** Adler-32 with the framecrc seed (zero), independently defined by modular sums. */
export function frameCrcChecksum(data: Uint8Array,signal?:AbortSignal): number {
  return updateChecksum(data, 0,signal);
}
function updateChecksum(data: Uint8Array, seed: number,signal?:AbortSignal): number {
  let a = seed & 65535, b = seed >>> 16;
  for (let index=0;index<data.length;index++) { if((index&4095)===0)signal?.throwIfAborted();a = (a + data[index]!) % 65521; b = (b + a) % 65521; }
  return (b * 65536 + a) >>> 0;
}
const minInt64 = -(1n << 63n), maxInt64 = (1n << 63n) - 1n;
function integer(value: bigint | null): string {
  if (value !== null && (value < minInt64 || value > maxInt64)) throw new FrameCrcError('Timestamp exceeds signed 64-bit range');
  return String(value ?? minInt64);
}
/**
 * Single PCM audio stream framecrc output. Without framing, packet boundaries
 * are semantic input: the caller must supply encoder/demuxer framing, rather
 * than arbitrary I/O chunks. No extradata or side-data representation yet.
 */
export async function muxFrameCrc(output: WriteHandle, format: FrameCrcAudioFormat, packets: AsyncIterable<MediaPacket>, options: FrameCrcOptions): Promise<void> {
  try {
    const { maxWriteBytes, signal } = options;
    signal?.throwIfAborted();
    const software=muxerSoftware(options.metadataProfile);
    if (!Number.isSafeInteger(maxWriteBytes) || maxWriteBytes < 1 || !Number.isInteger(format.sampleRate) || format.sampleRate < 1 || format.sampleRate > 2147483647 || (format.codec !== 'adpcm_ima_wav' && format.codec !== 'adpcm_ms' && format.codec !== 'adpcm_ima_qt' && format.codec !== 'adpcm_swf' && format.codec !== 'adpcm_yamaha' && format.codec !== 'mp2' && format.codec !== 'pcm_dvd' && format.codec !== 'pcm_bluray' && !isPlanarPcmCodec(format.codec) && rawPcmCodec(format.codec.slice(4)) !== format.codec) || (isPlanarPcmCodec(format.codec) && (!Number.isInteger(format.channels) || format.channels! < 1 || format.channels! > 64)) || (format.extradata !== undefined && (!(format.extradata instanceof Uint8Array) || format.extradata.length < 1 || format.extradata.length > 65536)) || !/^[a-zA-Z0-9 .()+_-]{1,128}$/.test(format.channelLayout)) throw new FrameCrcError('Invalid framecrc audio parameters');
    const framing = options.framing;
    // Planar codecs: packets are the packed codec's bytes; each Native packet is regrouped by channel before hashing.
    const planar = isPlanarPcmCodec(format.codec) ? {channels:format.channels!,sampleBytes:PLANAR_PCM_SAMPLE_BYTES[format.codec]} : null;
    if (planar && framing && framing.blockAlign !== planar.channels * planar.sampleBytes) throw new FrameCrcError('Invalid planar framecrc framing');
    if (framing && (!Number.isSafeInteger(framing.blockAlign) || framing.blockAlign < 1 || framing.samplesPerPacket < 1n || framing.sampleCount < 0n || (framing.firstPacketSamples ?? framing.samplesPerPacket) < 1n || (framing.firstPacketSamples ?? framing.samplesPerPacket) > framing.samplesPerPacket || !framing.packetSchedule && framing.samplesPerPacket * BigInt(framing.blockAlign) > 2147483647n)) throw new FrameCrcError('Invalid framecrc framing');
    const sections=framing?.sections?Array.from(framing.sections,section=>section?{...section}:section):undefined;
    if(sections&&(!Array.isArray(sections)||sections.length>65||sections.some(section=>!section||typeof section.samples!=='bigint'||section.samples<1n||typeof section.span!=='bigint'||section.span<1n||(section.firstPacketSamples!==undefined&&(typeof section.firstPacketSamples!=='bigint'||section.firstPacketSamples<1n||section.firstPacketSamples>section.span))||section.span*BigInt(framing!.blockAlign)>2147483647n)||sections.reduce((sum,section)=>sum+section.samples,0n)!==framing!.sampleCount))throw new FrameCrcError('Invalid framecrc packet sections');
    const plan=framing?.packetSchedule,packetSchedule=plan?{sampleCount:plan.sampleCount,packetCount:plan.packetCount,samplesForPackets:plan.samplesForPackets.bind(plan)}:undefined;
    if(packetSchedule&&(sections||typeof packetSchedule.sampleCount!=='bigint'||packetSchedule.sampleCount!==framing!.sampleCount||typeof packetSchedule.packetCount!=='bigint'||packetSchedule.packetCount<0n||packetSchedule.packetCount>packetSchedule.sampleCount||(packetSchedule.packetCount===0n)!==(packetSchedule.sampleCount===0n)||packetSchedule.samplesForPackets(0n)!==0n||packetSchedule.samplesForPackets(packetSchedule.packetCount)!==packetSchedule.sampleCount))throw new FrameCrcError('Invalid framecrc packet schedule');
    const encoder = new TextEncoder();
    const write = async (text: string) => {
      const bytes = encoder.encode(text);
      for (let offset = 0; offset < bytes.length; offset += maxWriteBytes) {
        signal?.throwIfAborted();
        await output.write(bytes.subarray(offset, offset + maxWriteBytes));
        signal?.throwIfAborted();
      }
    };
    const listing = options.listing ?? frameCrcListing;
    await write(listing.preamble);
    if (format.extradata) await write(listing.extradata(format.extradata));
    if (!options.bitexact) await write('#software: '+software+'\n');
    await write(`#tb 0: 1/${format.sampleRate}\n#media_type 0: audio\n#codec_id 0: ${format.codec}\n#sample_rate 0: ${format.sampleRate}\n#channel_layout_name 0: ${format.channelLayout}\n`);
    await write(listing.columns);
    const row = async (dts: bigint | null, pts: bigint | null, duration: bigint | null, size: number, sum: PacketRowChecksum, flags: number, sideData?: readonly PacketSideData[]) => {
      await write(`0, ${integer(dts).padStart(10)}, ${integer(pts).padStart(10)}, ${integer(duration ?? 0n).padStart(8)}, ${String(size).padStart(8)}, ${sum.finish(flags, sideData)}\n`);
    };
    let received = 0n, emitted = 0n, groupSamples = 0n, checksum = listing.row();
    // A planar group is held whole (at most one Native packet) until its row is written.
    let held: Uint8Array[] = [];
    let scheduledPacket=0n;
    const scheduledLimit=()=>{if(!packetSchedule||scheduledPacket===packetSchedule.packetCount)return 1n;const next=packetSchedule.samplesForPackets(scheduledPacket+1n);if(typeof next!=='bigint'||next<=emitted||next>framing!.sampleCount||(next-emitted)*BigInt(framing!.blockAlign)>2147483647n)throw new FrameCrcError('Invalid framecrc scheduled packet');return next-emitted;};
    let groupLimit = framing?.firstPacketSamples ?? framing?.samplesPerPacket ?? 1n;
    if(packetSchedule)groupLimit=scheduledLimit();
    let sectionIndex=0,sectionRemaining=sections?.[0]?.samples??0n;
    if(sections?.length){const first=sections[0]!.firstPacketSamples??sections[0]!.span;groupLimit=sectionRemaining<first?sectionRemaining:first;}
    for await (const packet of packets) {
      signal?.throwIfAborted();
      if (packet.streamIndex !== 0 || packet.timeBase.num <= 0n || packet.timeBase.den !== packet.timeBase.num * BigInt(format.sampleRate) || !Number.isInteger(packet.flags) || packet.flags < 0 || packet.flags > 0x7fffffff || packet.data.length > 0x7fffffff) throw new FrameCrcError('Invalid framecrc packet');
      if (!framing) {
        const sideData = packet.sideData;
        if (sideData !== undefined && (!Array.isArray(sideData) || sideData.length > 64 || sideData.some(entry => !entry || !Object.hasOwn(packetSideDataName, entry.type) || !(entry.data instanceof Uint8Array)))) throw new FrameCrcError('Invalid framecrc packet side data');
        const sum = listing.row(); sum.update(planar ? deinterleavePcm(packet.data,planar.channels,planar.sampleBytes) : packet.data,signal);
        await row(packet.dts,packet.pts,packet.duration,packet.data.length,sum,packet.flags,sideData);
        continue;
      }
      if (packet.sideData?.length) throw new FrameCrcError('Regrouped PCM framecrc chunks carry no side data');
      const align = framing.blockAlign;
      if (packet.data.length % align !== 0) throw new FrameCrcError('Unaligned PCM framecrc chunk');
      const samples = BigInt(packet.data.length / align);
      if (!packet.data.length || packet.data.length % align !== 0 || packet.pts !== received || packet.dts !== received || packet.duration !== samples || packet.flags !== 1 || received + samples > framing.sampleCount) throw new FrameCrcError('Invalid contiguous PCM framecrc chunks');
      received += samples;
      let offset = 0;
      while (offset < packet.data.length) {
        signal?.throwIfAborted();
        const available = BigInt((packet.data.length - offset) / align);
        const count = available < groupLimit - groupSamples ? available : groupLimit - groupSamples;
        const bytes = Number(count) * align;
        if (planar) held.push(packet.data.slice(offset,offset + bytes));
        else checksum.update(packet.data.subarray(offset,offset + bytes),signal);
        offset += bytes; groupSamples += count;
        if (groupSamples === groupLimit || (received === framing.sampleCount && offset === packet.data.length)) {
          if (planar) {
            const group = new Uint8Array(held.reduce((sum,part)=>sum+part.length,0));
            let at = 0; for (const part of held) { group.set(part,at); at += part.length; }
            held = [];
            checksum.update(deinterleavePcm(group,planar.channels,planar.sampleBytes),signal);
          }
          const pts = (framing.startPts ?? 0n) + emitted;
          await row(pts,pts,groupSamples,Number(groupSamples) * align,checksum,1);
          emitted += groupSamples;
          if(packetSchedule){scheduledPacket++;groupLimit=scheduledLimit();}
          else if(sections){sectionRemaining-=groupSamples;let span=sections[sectionIndex]?.span??1n;if(sectionRemaining===0n){sectionIndex++;sectionRemaining=sections[sectionIndex]?.samples??0n;span=sections[sectionIndex]?.firstPacketSamples??sections[sectionIndex]?.span??1n;}groupLimit=sectionRemaining>0n&&sectionRemaining<span?sectionRemaining:span;}
          else groupLimit=framing.samplesPerPacket;
          groupSamples = 0n; checksum = listing.row();
        }
      }
    }
    if (framing && (received !== framing.sampleCount || emitted !== framing.sampleCount || (packetSchedule&&scheduledPacket!==packetSchedule.packetCount))) throw new FrameCrcError('Framecrc sample count mismatch');
    signal?.throwIfAborted();
    await output.commit();
  } catch (error) {
    try { await output.abort(error); } catch (abortError) { throw new AggregateError([error,abortError],'Framecrc output and abort failed'); }
    throw error;
  }
}
