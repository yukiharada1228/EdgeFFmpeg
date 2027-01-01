// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from FFmpeg 9.0.2 libavformat/wavdec.c (wav_probe, wav_read_header,
// next_tag, set_spdif), libavformat/riffdec.c (ff_get_wav_header,
// parse_waveformatex, compute_bitrate, ff_read_riff_info, ff_wav_codec_get_id)
// and libavformat/riff.c (ff_riff_info_conv); see NOTICE-FFPROBE.
import { channelLayoutName } from '@edge-ffmpeg/avutil';
import { audioCodecs } from './codecs.js';
import { Dict, metadataConv } from './dict.js';
import { cString, fourcc, ProbeInvalidData, rl16, rl32 } from './io.js';
import type { ProbeReader } from './io.js';
import { FFprobeRefusal } from './options.js';
import { AV_NOPTS_VALUE, fourccString } from './show.js';
import type { ProbeFormat, ProbePacket, ProbeProgram, ProbeStream } from './show.js';
import { estimateTimings } from './timing.js';
import type { FormatTiming, StreamTiming } from './timing.js';

const riffInfoConv = [
  { native: 'IART', generic: 'artist' }, { native: 'ICMT', generic: 'comment' }, { native: 'ICOP', generic: 'copyright' },
  { native: 'ICRD', generic: 'date' }, { native: 'IGNR', generic: 'genre' }, { native: 'ILNG', generic: 'language' },
  { native: 'INAM', generic: 'title' }, { native: 'IPRD', generic: 'album' }, { native: 'IPRT', generic: 'track' },
  { native: 'ITRK', generic: 'track' }, { native: 'ISFT', generic: 'encoder' }, { native: 'ISMP', generic: 'timecode' },
  { native: 'ITCH', generic: 'encoded_by' },
];
/** The 12-byte tails of the KSDATAFORMAT_SUBTYPE base GUIDs parse_waveformatex accepts. */
const subtypeBases = [
  [0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71], // FF_MEDIASUBTYPE_BASE_GUID
  [0x21, 0x07, 0xd3, 0x11, 0x86, 0x44, 0xc8, 0xc1, 0xca, 0x00, 0x00, 0x00], // FF_AMBISONIC_BASE_GUID
  [0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0x00, 0xaa, 0x38, 0x9b, 0x71], // FF_BROKEN_BASE_GUID
];

/** wav_probe: AVPROBE_SCORE_MAX - 1 for a RIFF/RIFX WAVE header longer than 32 bytes. */
export function wavProbeScore(head: Uint8Array): number {
  if (head.length <= 32 || fourcc(head, 8) !== 'WAVE') return 0;
  const id = fourcc(head, 0);
  if (id === 'RIFF' || id === 'RIFX') return 99;
  if ((id === 'RF64' || id === 'BW64') && fourcc(head, 12) === 'ds64') return 100;
  return 0;
}

/** ff_wav_codec_get_id for the PCM tags in scope (ff_get_pcm_codec_id with sflags ~1 / float). */
function wavCodec(tag: number, bps: number): string | null {
  if (tag === 1) return ({ 8: 'pcm_u8', 16: 'pcm_s16le', 24: 'pcm_s24le', 32: 'pcm_s32le' } as Record<number, string>)[bps] ?? null;
  if (tag === 3) return ({ 32: 'pcm_f32le', 64: 'pcm_f64le' } as Record<number, string>)[bps] ?? null;
  if (tag === 6 && bps === 8) return 'pcm_alaw';
  if (tag === 7 && bps === 8) return 'pcm_mulaw';
  return null;
}

interface WavFormat {
  codec: string; codecTag: number; channels: number; sampleRate: number; bitRate: bigint;
  blockAlign: number; bitsPerCodedSample: number; channelMask: bigint | null; extradataSize: number;
}

/** ff_get_wav_header followed by the scope checks; `payload` holds the whole chunk. */
function parseFmt(payload: Uint8Array, size: number): WavFormat {
  if (size < 14) throw new ProbeInvalidData(); // avpriv_request_sample logs at warning level
  const id = rl16(payload, 0);
  if (id === 0x0165) throw new FFprobeRefusal('XMA WAV is not supported by the ffprobe port');
  const channels = rl16(payload, 2), sampleRate = rl32(payload, 4) | 0, blockAlign = rl16(payload, 12);
  let bitRate = BigInt(rl32(payload, 8)) * 8n;
  let bitsPerCodedSample = size === 14 ? 8 : rl16(payload, 14);
  let codecTag = id === 0xfffe ? 0 : id, codec = id === 0xfffe ? null : wavCodec(id, bitsPerCodedSample);
  let maskChannels = 0, channelMask: bigint | null = null, extradataSize = 0;
  if (size >= 18) {
    let remaining = size - 18, cbSize = Math.min(remaining, rl16(payload, 16));
    if (cbSize >= 22 && id === 0xfffe) {
      const validBits = rl16(payload, 18);
      if (validBits && validBits !== bitsPerCodedSample) throw new FFprobeRefusal('WAVEFORMATEXTENSIBLE with wValidBitsPerSample different from the container size is not supported');
      if (validBits) bitsPerCodedSample = validBits;
      const mask = BigInt(rl32(payload, 20));
      if (mask) { channelMask = mask; maskChannels = mask.toString(2).replaceAll('0', '').length; }
      const tail = Array.from(payload.subarray(28, 40));
      if (!subtypeBases.some(base => base.every((value, i) => tail[i] === value))) throw new FFprobeRefusal('WAVEFORMATEXTENSIBLE with a non-PCM subformat GUID is not supported');
      codecTag = rl32(payload, 24);
      codec = wavCodec(codecTag, bitsPerCodedSample);
      cbSize -= 22; remaining -= 22;
    }
    if (cbSize > 0) extradataSize = cbSize;
  }
  if (sampleRate <= 0) throw new ProbeInvalidData(`Invalid sample rate: ${sampleRate}`);
  if (codec === null) throw new FFprobeRefusal(`WAV format tag 0x${id.toString(16).padStart(4, '0')} with ${bitsPerCodedSample} bits per sample is not supported by the ffprobe port`);
  if (!channels) throw new FFprobeRefusal('WAV with zero channels is not supported by the ffprobe port');
  // "ignore WAVEFORMATEXTENSIBLE layout if different from channel count"
  if (channelMask !== null && maskChannels !== channels) channelMask = null;
  const blockExpected = Math.floor((bitsPerCodedSample + 7) / 8) * channels;
  if (blockAlign !== blockExpected) throw new FFprobeRefusal('WAV block_align inconsistent with the PCM sample size is not supported');
  const expectedBitRate = BigInt(sampleRate) * BigInt(blockExpected) * 8n;
  if (bitRate / 8n !== expectedBitRate / 8n) bitRate = expectedBitRate;
  if (codec === 'pcm_s32le' && extradataSize === 2 && rl16(payload, size - 2) === 1) throw new FFprobeRefusal('pcm_f16le WAV is not supported by the ffprobe port');
  return { codec, codecTag, channels, sampleRate, bitRate, blockAlign, bitsPerCodedSample, channelMask, extradataSize };
}

/** ff_read_riff_info over [start, start + size). */
async function readRiffInfo(reader: ProbeReader, start: bigint, size: bigint, metadata: Dict): Promise<void> {
  const end = start + size;
  let cur = start;
  while (cur <= end - 8n) {
    let header = await reader.read(cur, 8);
    let at = cur + 8n;
    if (header.length < 8) {
      // avio_feof: a partial read leaves the missing bytes zero.
      const padded = new Uint8Array(8); padded.set(header);
      if (rl32(padded, 0) || rl32(padded, 4)) throw new ProbeWarningStop();
      return;
    }
    let code = rl32(header, 0), chunkSize = BigInt(rl32(header, 4));
    const tooBig = (value: bigint, position: bigint) => value > end || end - value < position || value === 0xffffffffn;
    if (tooBig(chunkSize, cur)) {
      header = await reader.read(cur - 1n, 8);
      at = cur + 7n;
      if (header.length < 8) return;
      code = rl32(header, 0); chunkSize = BigInt(rl32(header, 4));
      if (tooBig(chunkSize, cur)) return; // "too big INFO subchunk"
    }
    chunkSize += chunkSize & 1n;
    if (!code) {
      if (chunkSize) cur = at + chunkSize;
      else if (at >= reader.size) return;
      else cur = at;
      continue;
    }
    if (chunkSize > 1n << 24n) throw new FFprobeRefusal('RIFF INFO values larger than 16 MiB are not supported');
    const value = await reader.read(at, Number(chunkSize));
    const key = cString(Uint8Array.of(code & 0xff, (code >>> 8) & 0xff, (code >>> 16) & 0xff, code >>> 24));
    metadata.set(key, cString(value));
    cur = at + chunkSize;
  }
}

/** Internal: ff_read_riff_info returned early (its status is ignored by wav_read_header). */
class ProbeWarningStop extends Error {}

/** The 64 KiB set_spdif window: IEC 61937 bursts would turn the stream into AC-3/DTS. */
function containsSpdifSync(data: Uint8Array): boolean {
  for (let i = 0; i + 3 < data.length; i++) if (data[i] === 0x72 && data[i + 1] === 0xf8 && data[i + 2] === 0x1f && data[i + 3] === 0x4e) return true;
  return false;
}

/** `programs`: the AVPrograms, when the demuxer port models them (required for -show_programs on inputs with nb_programs > 0). */
export interface ProbedFile { readonly streams: ProbeStream[]; readonly format: Omit<ProbeFormat, 'filename'>; readonly packets?: readonly ProbePacket[]; readonly programs?: readonly ProbeProgram[] }

export async function probeWav(reader: ProbeReader, probeScore: number): Promise<ProbedFile> {
  const fileSize = reader.size;
  const head = await reader.read(0n, 12);
  const start = head.length >= 4 ? fourcc(head, 0) : '';
  if (start === 'RIFX' || start === 'RF64' || start === 'BW64') throw new FFprobeRefusal(`${start} WAV is not supported by the ffprobe port`);
  if (start !== 'RIFF') {
    // avio_rl32 at end of file yields zero bytes for the missing tail.
    const tag = new Uint8Array(4); tag.set(head.subarray(0, 4));
    throw new ProbeInvalidData(`invalid start code ${fourccString(rl32(tag, 0))} in RIFF header`);
  }
  if (head.length < 12 || fourcc(head, 8) !== 'WAVE') throw new ProbeInvalidData('invalid format in RIFF header');
  let position = 12n, format: WavFormat | null = null, dataOffset = -1n, dataSize = 0n, dataEnd = 0n, sampleCount = 0n;
  let metadata = new Dict();
  for (;;) {
    const header = await reader.read(position, 8);
    if (header.length < 8) break; // avio_feof after next_tag
    const tag = fourcc(header, 0), size = BigInt(rl32(header, 4)), payload = position + 8n;
    let next = payload + size + (size & 1n);
    switch (tag) {
      case 'fmt ':
        if (!format) {
          if (payload + size > fileSize) throw new FFprobeRefusal('Truncated WAV fmt chunk is not supported by the ffprobe port');
          format = parseFmt(await reader.read(payload, Number(size)), Number(size));
        }
        break;
      case 'data':
        if (size > 0n && size !== 0xffffffffn) { dataSize = size; dataEnd = payload + size; next = dataEnd + (size & 1n); }
        else throw new FFprobeRefusal('WAV data chunk of unknown or zero size is not supported by the ffprobe port');
        dataOffset = payload;
        break;
      case 'fact':
        if (!sampleCount) {
          const value = await reader.read(payload, 4);
          if (value.length < 4) throw new FFprobeRefusal('Truncated WAV fact chunk is not supported by the ffprobe port');
          sampleCount = BigInt(rl32(value, 0));
        }
        break;
      case 'LIST': case 'list': {
        if (size < 4n) throw new ProbeInvalidData('too short LIST tag');
        const type = await reader.read(payload, 4);
        if (type.length === 4 && fourcc(type, 0) === 'INFO') {
          try { await readRiffInfo(reader, payload + 4n, size - 4n, metadata); }
          catch (error) { if (!(error instanceof ProbeWarningStop)) throw error; }
        }
        break;
      }
      case 'XMA2': case 'bext': case 'SMV0': case 'ID3 ': case 'id3 ': case 'cue ':
        throw new FFprobeRefusal(`WAV '${tag.trim()}' chunks are not supported by the ffprobe port`);
    }
    if (next >= fileSize) break;
    position = next;
  }
  if (!format) throw new ProbeInvalidData("no 'fmt ' or 'XMA2' tag found");
  if (dataOffset < 0n) throw new ProbeInvalidData("no 'data' tag found");
  const codec = audioCodecs.get(format.codec)!;
  const channels = BigInt(format.channels);
  if (format.bitRate > 0n && dataSize > 0n && sampleCount > 0n && channels > 1n && sampleCount % channels === 0n) {
    if (Math.abs(8.0 * Number(dataSize) * format.channels * format.sampleRate / Number(sampleCount) / Number(format.bitRate) - 1.0) < 0.3) sampleCount /= channels;
  }
  if (dataSize > 0n && sampleCount && ((dataSize << 3n) / sampleCount) / channels > BigInt(format.bitsPerCodedSample + 1)) sampleCount = 0n;
  // PCM codecs have an exact bit width, so the data size wins whenever the data chunk fits in the file.
  if (dataEnd <= fileSize) sampleCount = (dataSize << 3n) / (channels * BigInt(codec.bitsPerSample));
  if (format.codecTag === 1) {
    const window = await reader.read(dataOffset, 1 << 16);
    if (containsSpdifSync(window)) throw new FFprobeRefusal('WAV PCM carrying IEC 61937 (S/PDIF) bursts is not supported by the ffprobe port');
  }
  metadata = metadataConv(metadata, riffInfoConv);
  const stream: StreamTiming = { timeBase: { num: 1, den: format.sampleRate }, startTime: AV_NOPTS_VALUE, duration: sampleCount ? sampleCount : AV_NOPTS_VALUE, bitRate: format.bitRate };
  const timing: FormatTiming = { startTime: AV_NOPTS_VALUE, duration: AV_NOPTS_VALUE, bitRate: 0n };
  estimateTimings([stream], timing, fileSize, dataOffset);
  return {
    streams: [{
      index: 0, codecName: codec.name, codecLongName: codec.longName, profile: null, codecType: 'audio', codecTag: format.codecTag, mimeCodecString: null,
      audio: { sampleFormat: codec.sampleFormat, sampleRate: format.sampleRate, channels: format.channels, channelLayout: format.channelMask === null ? null : channelLayoutName(format.channelMask), bitsPerSample: codec.bitsPerSample, initialPadding: 0 },
      rFrameRate: { num: 0, den: 0 }, avgFrameRate: { num: 0, den: 0 }, timeBase: stream.timeBase, startTime: stream.startTime, duration: stream.duration,
      bitRate: stream.bitRate, bitsPerRawSample: codec.bitsPerRawSample, nbFrames: 0n, extradataSize: format.extradataSize, disposition: 0, tags: null,
    }],
    format: { nbStreams: 1, formatName: 'wav', formatLongName: 'WAV / WAVE (Waveform Audio)', startTime: timing.startTime, duration: timing.duration, size: fileSize, bitRate: timing.bitRate, probeScore, tags: metadata.count ? metadata : null },
  };
}
