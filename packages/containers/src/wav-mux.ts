import {muxerSoftware} from './reference-metadata.js';
import type {ReferenceMetadataProfile} from './reference-metadata.js';
import type { WriteHandle } from '@edge-ffmpeg/core';
import type { MediaPacket, PcmCodec } from '@edge-ffmpeg/avutil';
import { WavError } from './wav.js';
export type WavPcmCodec = Extract<PcmCodec,'pcm_u8'|'pcm_s16le'|'pcm_s24le'|'pcm_s32le'|'pcm_f32le'|'pcm_f64le'|'pcm_alaw'|'pcm_mulaw'>;
/**
 * WAVE_FORMAT_IMA_ADPCM (0x0011) and WAVE_FORMAT_ADPCM (0x0002): block-aligned packets of frameSize samples and a fact chunk.
 * IMA writes wSamplesPerBlock as its riff extradata; MS writes the encoder's 32-byte extradata (wSamplesPerBlock, wNumCoef and
 * the coefficient pairs), which must be supplied.
 */
export interface WavCodedGeometry { readonly blockAlign: number; readonly frameSize: number; readonly extradata?: Uint8Array }
export type WavCodedCodec = 'adpcm_ima_wav' | 'adpcm_ms';
export interface WavOutputFormat {
  readonly codec: WavPcmCodec;
  readonly channels: number;
  readonly sampleRate: number;
  /** Use bigint for masks above32bits;only the explicit Native profile accepts them. */
  readonly channelMask?: number | bigint | null;
}
/** adpcm_ima_wav / adpcm_ms output: block_align, frame_size (and MS extradata) of the encoder. */
export interface WavCodedOutputFormat extends Omit<WavOutputFormat, 'codec'> { readonly codec: WavCodedCodec; readonly coded: WavCodedGeometry }
export const isWavCodedCodec=(codec:string):codec is WavCodedCodec=>codec==='adpcm_ima_wav'||codec==='adpcm_ms';
type AnyWavOutputFormat = WavOutputFormat | WavCodedOutputFormat;
export interface WavMuxOptions { readonly sampleCount: bigint; readonly metadataProfile?: ReferenceMetadataProfile; readonly bitexact?:boolean; readonly maxWriteBytes: number; readonly signal?: AbortSignal }
const formats: Record<WavPcmCodec, { bits: number; tag: number }> = {
  pcm_alaw:{bits:8,tag:6},pcm_mulaw:{bits:8,tag:7},
  pcm_u8: { bits: 8, tag: 1 }, pcm_s16le: { bits: 16, tag: 1 }, pcm_s24le: { bits: 24, tag: 1 },
  pcm_s32le: { bits: 32, tag: 1 }, pcm_f32le: { bits: 32, tag: 3 }, pcm_f64le: { bits: 64, tag: 3 }
};
export function supportsWavCodec(codec:string):codec is WavPcmCodec{return Object.hasOwn(formats,codec);}
/** Packets of a coded stream: ceil(samples / frameSize), the last one padded by the encoder. */
const codedPackets=(samples:bigint,coded:WavCodedGeometry)=>(samples+BigInt(coded.frameSize)-1n)/BigInt(coded.frameSize);
function codedGeometry(format: AnyWavOutputFormat): (WavCodedGeometry & {readonly tag:number;readonly riffExtradata:Uint8Array}) | null {
  if (!isWavCodedCodec(format.codec)) { if ((format as {coded?:unknown}).coded !== undefined) throw new WavError('invalid-data', 'PCM WAV output has no coded geometry'); return null; }
  const coded = (format as WavCodedOutputFormat).coded, ms = format.codec === 'adpcm_ms';
  // Scoped to the encoders' geometry: power-of-two block_align 32..8192 and frame_size, IMA (block_align - 4 * channels) * 2 / channels + 1,
  // MS (block_align - 7 * channels) * 2 / channels + 2 (av_get_audio_frame_duration2 gives the same value).
  if (!coded || !Number.isSafeInteger(coded.blockAlign) || coded.blockAlign < 32 || coded.blockAlign > 8192 || (coded.blockAlign & (coded.blockAlign - 1)) || (format.channels !== 1 && format.channels !== 2) || coded.frameSize !== (ms ? (coded.blockAlign - 7 * format.channels) * 2 / format.channels + 2 : (coded.blockAlign - 4 * format.channels) * 2 / format.channels + 1)) throw new WavError('invalid-data', `Invalid ${format.codec} WAV geometry`);
  if (ms) {
    // ff_put_wav_header copies par->extradata (adpcm_encode_init's 32 bytes) as the riff extradata.
    const extradata = coded.extradata;
    if (!(extradata instanceof Uint8Array) || extradata.length !== 32 || (extradata[0]! | extradata[1]! << 8) !== coded.frameSize) throw new WavError('invalid-data', 'Invalid adpcm_ms WAV extradata');
    return { blockAlign: coded.blockAlign, frameSize: coded.frameSize, tag: 0x02, riffExtradata: extradata.slice() };
  }
  if (coded.extradata !== undefined) throw new WavError('invalid-data', 'adpcm_ima_wav WAV output has no codec extradata');
  // wSamplesPerBlock (le16).
  return { blockAlign: coded.blockAlign, frameSize: coded.frameSize, tag: 0x11, riffExtradata: Uint8Array.of(coded.frameSize & 255, coded.frameSize >> 8) };
}
function layout(format: AnyWavOutputFormat, samples: bigint, metadataProfile?:ReferenceMetadataProfile,bitexact=false) {
  const coded = codedGeometry(format);
  const encoding = coded ? { bits: 4, tag: coded.tag } : Object.hasOwn(formats, format.codec) ? formats[format.codec as WavPcmCodec] : undefined;
  if (!encoding) throw new WavError('unsupported', 'Unsupported WAV output codec');
  const { bits, tag } = encoding;
  const { channels, sampleRate } = format;
  // ff_put_wav_header: block_align from the codec; bytespersec = (int64_t)sample_rate * blkalign / frame_size stored in an int (low 32 bits).
  const blockAlign = coded ? coded.blockAlign : channels * bits / 8;
  const byteRate = coded ? Number(BigInt.asUintN(32, BigInt(sampleRate) * BigInt(coded.blockAlign) / BigInt(coded.frameSize))) : sampleRate * blockAlign;
  if (!Number.isInteger(channels) || channels < 1 || channels > 0xffff || !Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 0xffffffff || blockAlign > 0xffff || byteRate > 0xffffffff || typeof samples!=='bigint' || samples < 0n) throw new WavError('invalid-data', 'Invalid WAV output format or duration');
  const native=metadataProfile!==undefined,declaredMask=format.channelMask??0;
  if(typeof declaredMask!=='bigint'&&(!Number.isInteger(declaredMask)||declaredMask<0||declaredMask>0xffffffff))throw new WavError('invalid-data','Invalid WAV channel mask');
  const mask=typeof declaredMask==='bigint'?declaredMask:BigInt(declaredMask);
  if(mask<0n||mask>(native?0xffffffffffffffffn:0xffffffffn))throw new WavError('invalid-data','Invalid WAV channel mask');
  // Extensible preserves explicit channel masks and larger/multichannel PCM formats.
  // Scoped reference RIFF layout fields; see NOTICE-REFERENCE-METADATA.
  const canonicalMask=channels===1?4n:channels===2?3n:0n;
  const extensible = native ? mask!==0n&&mask!==canonicalMask||sampleRate>48000||bits>16&&tag!==3 : mask !== 0n || channels > 2 || bits > 16;
  // riff_extradata (wSamplesPerBlock for adpcm_ima_wav, the codec extradata for adpcm_ms), after the WAVEFORMATEXTENSIBLE
  // extension when there is one. Both are even-sized, so no pad byte follows.
  const extradataBytes = coded ? coded.riffExtradata.length : 0;
  const fmtSize = (extensible ? 40 : tag !== 1 ? 18 : 16) + extradataBytes;
  const factSize = tag !== 1 ? 12 : 0;
  const software=muxerSoftware(metadataProfile),softwareBytes=software.length+1,paddedSoftwareBytes=softwareBytes+(softwareBytes&1),infoBodyBytes=12+paddedSoftwareBytes,infoSize=metadataProfile===undefined||bitexact?0:8+infoBodyBytes;
  const headerBytes=12+8+fmtSize+factSize+infoSize+8;
  const dataBytes = coded ? codedPackets(samples, coded) * BigInt(blockAlign) : samples * BigInt(blockAlign);
  const riffSize = BigInt(headerBytes - 8) + dataBytes + (dataBytes & 1n);
  if (dataBytes >= 0xffffffffn || riffSize >= 0xffffffffn || (tag !== 1 && samples > 0xffffffffn)) throw new WavError('unsupported', 'WAV output requires RF64 size support');
  // Size fields native rewrites in its seekable trailer: RIFF at 4, fact count, data size.
  const factOffset=tag!==1?28+fmtSize:null,dataSizeOffset=headerBytes-4;
  return {bits,tag,channels,sampleRate,blockAlign,byteRate,native,mask,extensible,fmtSize,software,softwareBytes,infoBodyBytes,infoSize,headerBytes,dataBytes,riffSize,factOffset,dataSizeOffset,coded};
}
export {layout as wavLayout};
/** Validate the exact finite RIFF header without allocating bytes or opening a writer. */
export function validateWavOutput(format:AnyWavOutputFormat,samples:bigint,options:Pick<WavMuxOptions,'metadataProfile'|'bitexact'>={}):void{
  layout({...format},samples,options.metadataProfile,options.bitexact);
}
/** `placeholder` writes the values native emits before its seekable trailer rewrites them. */
function header(format: AnyWavOutputFormat, samples: bigint, metadataProfile?:ReferenceMetadataProfile,bitexact=false,placeholder=false): { bytes: Uint8Array; blockAlign: number; dataBytes: bigint } {
  const {bits,tag,channels,sampleRate,blockAlign,byteRate,native,mask,extensible,fmtSize,software,softwareBytes,infoBodyBytes,infoSize,headerBytes,dataBytes,riffSize,coded}=layout(format,samples,metadataProfile,bitexact);
  const bytes=new Uint8Array(headerBytes),view=new DataView(bytes.buffer);
  function text(value: string, offset: number): void { for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i); }
  text('RIFF', 0); view.setUint32(4, placeholder?0xffffffff:Number(riffSize), true); text('WAVE', 8); text('fmt ', 12); view.setUint32(16, fmtSize, true);
  view.setUint16(20, extensible ? 0xfffe : tag, true); view.setUint16(22, channels, true); view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true); view.setUint16(32, blockAlign, true); view.setUint16(34, bits, true);
  if (extensible) {
    view.setUint16(36, 22 + (coded ? coded.riffExtradata.length : 0), true); view.setUint16(38, bits, true); view.setUint32(40, Number(native&&mask>=0x40000n?0n:mask), true); view.setUint32(44, tag, true);
    bytes.set([0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71], 48);
    if (coded) bytes.set(coded.riffExtradata, 60);
  } else if (coded) { view.setUint16(36, coded.riffExtradata.length, true); bytes.set(coded.riffExtradata, 38); }
  let offset = 20 + fmtSize;
  if (tag !== 1) { text('fact', offset); view.setUint32(offset + 4, 4, true); view.setUint32(offset + 8, placeholder?0:wavFactSamples(native,samples), true); offset += 12; }
  if(infoSize){text('LIST',offset);view.setUint32(offset+4,infoBodyBytes,true);text('INFO',offset+8);text('ISFT',offset+12);view.setUint32(offset+16,softwareBytes,true);text(software,offset+20);offset+=infoSize;}
  text('data', offset); view.setUint32(offset + 4, placeholder?0xffffffff:Number(dataBytes), true);
  return { bytes, blockAlign, dataBytes };
}
export {header as wavHeader};
/** Fact count: native rescales maxpts-minpts+last_duration; with no packet the INT64_MAX minimum wraps to1. */
export const wavFactSamples=(native:boolean,samples:bigint):number=>native&&samples===0n?1:Number(samples);
/** Contiguous zero-based stream-zero packet timing; equivalent rational time bases are accepted. */
export function checkWavPacketTiming(packet:MediaPacket,written:bigint,blockAlign:number,sampleRate:number):void{
  const samplePosition = written / BigInt(blockAlign), duration = BigInt(packet.data.byteLength / blockAlign);
  const time = packet.timeBase;
  const matches = (value: bigint | null, expected: bigint): boolean => value !== null && value * time.num * BigInt(sampleRate) === expected * time.den;
  if (packet.streamIndex !== 0 || time.num <= 0n || time.den <= 0n || !matches(packet.pts, samplePosition) || !matches(packet.dts, samplePosition) || !matches(packet.duration, duration)) throw new WavError('invalid-data', 'Discontinuous or invalid PCM packet timestamps');
}
/** One encoder packet per block: pts/dts at index * frameSize, duration frameSize except the last (the remaining samples). */
function checkCodedPacket(packet:MediaPacket,index:bigint,coded:WavCodedGeometry,samples:bigint,sampleRate:number,codec:WavCodedCodec):void{
  const frame=BigInt(coded.frameSize),start=index*frame,remaining=samples-start,duration=remaining<frame?remaining:frame,time=packet.timeBase;
  const matches=(value:bigint|null,expected:bigint):boolean=>value!==null&&value*time.num*BigInt(sampleRate)===expected*time.den;
  if(packet.data.byteLength!==coded.blockAlign||packet.streamIndex!==0||time.num<=0n||time.den<=0n||duration<1n||!matches(packet.pts,start)||!matches(packet.dts,start)||!matches(packet.duration,duration))throw new WavError('invalid-data',`Discontinuous or invalid ${codec} packets`);
}
/** Finite PCM (or adpcm_ima_wav / adpcm_ms) WAV mux. Owns the supplied output transaction and aborts it on any failure.
 * Input must be a single contiguous stream starting at sample zero. No input packets are retained.
 */
export async function muxWav(output: WriteHandle, format: AnyWavOutputFormat, packets: AsyncIterable<MediaPacket>, options: WavMuxOptions): Promise<void> {
  try {
    const { signal, maxWriteBytes, sampleCount, metadataProfile, bitexact } = options;
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(maxWriteBytes) || maxWriteBytes <= 0) throw new WavError('resource-limit', 'Invalid WAV write limit');
    // Snapshot caller metadata before the first await.
    const stableFormat = { ...format };
    const { bytes, blockAlign, dataBytes } = header(stableFormat, sampleCount, metadataProfile, bitexact);
    const coded = codedGeometry(stableFormat);
    async function write(bytes: Uint8Array): Promise<void> {
      for (let offset = 0; offset < bytes.length; offset += maxWriteBytes) {
        signal?.throwIfAborted();
        await output.write(bytes.subarray(offset, offset + maxWriteBytes));
        signal?.throwIfAborted();
      }
    }
    await write(bytes);
    let written = 0n;
    for await (const packet of packets) {
      signal?.throwIfAborted();
      const length = packet.data.byteLength;
      if (!length || length % blockAlign !== 0 || written + BigInt(length) > dataBytes) throw new WavError('invalid-data', 'Invalid PCM packet length');
      if (coded) checkCodedPacket(packet, written / BigInt(blockAlign), coded, sampleCount, stableFormat.sampleRate, stableFormat.codec as WavCodedCodec);
      else checkWavPacketTiming(packet, written, blockAlign, stableFormat.sampleRate);
      await write(packet.data); written += BigInt(length);
    }
    if (written !== dataBytes) throw new WavError('invalid-data', 'PCM byte count does not match declared duration');
    if (dataBytes & 1n) await write(new Uint8Array(1));
    signal?.throwIfAborted();
    await output.commit();
  } catch (error) {
    try { await output.abort(error); }
    catch (abortError) { throw new AggregateError([error, abortError], 'WAV mux failed and output abort failed'); }
    throw error;
  }
}
