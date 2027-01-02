import {ExecutionError} from '@edge-ffmpeg/core';
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import type {AudioOutputCodec,MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import type {FrameCrcOptions} from './framecrc.js';
/** Demuxed stream facts the PCM backend reads; WavInfo, RawPcmInfo and every container info extend it. */
export interface ContainerStreamInfo {
  readonly codec:string;readonly channels:number;readonly sampleRate:number;readonly channelMask:number|null;
  readonly blockAlign:number;readonly durationSamples:bigint;
  /** True when the native demuxer exports global metadata (tags, comments) for this input: refused unless the muxer sets dropsMetadata, since nothing carries tags to a muxer. */
  readonly metadata?:boolean;
  /** Global metadata the native demuxer exports beyond its software tag (WAV LIST/INFO other than ISFT, bext, ...),
   * known only to demuxers that detect it; encoding muxers that would write it refuse such inputs. */
  readonly tags?:boolean;
  /** The stream's native `encoder` metadata tag, which fftools copies to the output stream on stream copy (muxers that write stream metadata read it as ContainerOutputStream.streamEncoder). */
  readonly streamEncoder?:string;
}
/** An opened finite input: packets start at an exact sample frame and carry at most maxPacketBytes. */
export interface ContainerInput<I extends ContainerStreamInfo=ContainerStreamInfo> {readonly info:I;packets(startSample?:bigint,maxPacketBytes?:number):AsyncIterable<MediaPacket>}
/** Input -ar/-ac/-guess_layout_max (44100 Hz mono when absent); only headerless formats accept declarations. */
export interface ContainerDeclaration {readonly sampleRate:number;readonly channels:number;
  /** False when -guess_layout_max is below the channel count: no default layout mask. */
  readonly guessLayout:boolean}
export interface ContainerOpenOptions {readonly maxReadBytes:number;readonly signal:AbortSignal;readonly declared:ContainerDeclaration;
  /** Input -ss in microseconds (0n when absent), so a demuxer can refuse a seek whose native semantics it does not mirror. */
  readonly seek:bigint}
/** Magic detection of an undeclared input. */
export interface ContainerProbe {
  /** Fixed probe order, ascending; equal values resolve by name. Exact, non-overlapping magics may share a value; an overlapping head needs its own. */
  readonly precedence:number;
  /** Match on the first four bytes (read-only). Only a matching head may read further. */
  head(bytes:Uint8Array):boolean;
  /** Bounded confirmation after a head match (w64's GUIDs); absent, the head decides. */
  confirm?(input:ReadHandle,maxReadBytes:number,signal?:AbortSignal):Promise<boolean>;
}
/** Hooks are methods so a typed demuxer registers under the erased registry type. */
export interface ContainerDemuxer<I extends ContainerStreamInfo=ContainerStreamInfo> {
  readonly probe?:ContainerProbe;
  /** Lower-case input extensions ('.rso') that select the format when no probe matches; only for native demuxers without read_probe. */
  readonly extensions?:readonly string[];
  /** Header bytes held while the input is open: inputHeaderBytes of the PCM memory plan. */
  readonly headerBytes:number;
  open(source:ReadHandle,options:ContainerOpenOptions):Promise<ContainerInput<I>>;
  /** Native input packet span in samples (time ranges, packet schedules, framecrc regrouping). Absent: the PCM default for the rate (pcmPacketSpan). */
  packetSpan?(info:I):bigint;
  /** Input -ss at or beyond the end selects nothing, as native does, instead of failing as unimplemented. */
  readonly seekBeyondEnd?:boolean;
  /** Native input -ss lands on a packet boundary at or before the target (a NUT syncpoint) rather than on the exact sample, and decoding
   * trims the first packet: decoded output then starts with the rest of the packet holding the target. Stream copy with input -ss is refused. */
  readonly packetSeek?:boolean;
}
export interface ContainerOption {readonly name:string;readonly value:string|null}
export type ContainerFraming=NonNullable<FrameCrcOptions['framing']>;
/** The encoded output stream every muxer hook receives. */
export interface ContainerOutputStream {
  readonly codec:AudioOutputCodec;readonly channels:number;readonly sampleRate:number;
  /** Encoder geometry of a compressed codec (adpcm_ima_wav: block_align bytes per packet, frame_size samples per block); absent for PCM. */
  readonly coded?:CodedAudioGeometry;
  /** Source layout mask (WAVEFORMATEXTENSIBLE, AIFF CHAN); null after channel conversion. */
  readonly channelMask:number|null;
  /** Mask for muxers that always write a layout: the source mask, else the default layout when it is guessed or converted. */
  readonly layoutMask:number|bigint|null;
  /** Native channel layout name; '' when the mask has none. */
  readonly channelLayout:string;
  /** Exact output sample count. */
  readonly samples:bigint;
  readonly bitexact:boolean;
  /** -c copy: packets are the demuxed ones and no encoder identifies itself (no stream "encoder" metadata). */
  readonly streamCopy?:boolean;
  /** An asetpts retiming chain feeds Native frames without framing; their timestamps are not the Native mux timestamps. */
  readonly retimed?:boolean;
  /** This format's own output options (mux.options), in command order. */
  readonly options:readonly ContainerOption[];
  /** The output stream's `encoder` metadata as fftools sets it: "Lavc63.1.102 <codec>" when encoding ("Lavc <codec>" when bitexact),
   * the input stream's tag on stream copy, else null. Absent when the processing path does not plan it (only the finite PCM backend
   * sets it); muxers that write stream metadata (nut) read it and refuse an absent value. */
  readonly streamEncoder?:string|null;
}
/** extradata: the encoder's AVCodecParameters extradata (adpcm_ms: 32 bytes), printed by framecrc/framemd5/framehash and written by WAV. */
export interface CodedAudioGeometry {readonly blockAlign:number;readonly frameSize:number;readonly extradata?:Uint8Array;
  /** Variable-size packets (mp2): avctx->bit_rate, the packet count, the exact byte total of every packet and the muxed
   * duration (last pts + last duration - first pts) in samples, known before the first packet so headers can be sized. */
  readonly variable?:CodedAudioTotals}
export interface CodedAudioTotals {readonly bitRate:bigint;readonly packets:bigint;readonly dataBytes:bigint;readonly durationSamples:bigint}
export interface ContainerMuxOptions {readonly maxWriteBytes:number;readonly signal:AbortSignal;
  /** The command's resident-byte budget, for muxers that must hold their output until the trailer (matroska). */
  readonly maxResidentBytes?:number;
  /** Packet boundaries of the selected range, for per-packet muxers (framecrc); absent, each packet is one Native packet with its own timestamps. */
  readonly framing?:ContainerFraming;
  /** Present for an encoding muxer (mux.encoder): its frame size and a second, identical pass over the packets. */
  readonly encoding?:ContainerEncoding}
/** The reference whose CPU and compiler floating point the backend follows (ExpressionNumericProfile). */
export type ContainerNumericProfile='darwin-arm64'|'linux-x64';
/** What the backend gives an encoding muxer besides the PCM packets. */
export interface ContainerEncoding {
  /** avctx->frame_size as ffmpeg sets it: the first filtered frame's sample count (the input packet span when nothing is selected). */
  readonly frameSize:number;
  /** A fresh iteration of exactly the samples `packets` carries, so a header that depends on the encoded stream (FLAC STREAMINFO) is known before the output's first byte. */
  replay():AsyncIterable<MediaPacket>;
}
/** A muxer that owns its codec (FLAC): the backend feeds it decoded samples as intermediate PCM in the encoder's input sample format. */
export interface ContainerEncoder {
  /** The -c value that selects the encoder; it is also the default. */
  readonly codec:string;
  /** Refusal for any other -c value, before the input opens. */
  refuseCodec(codec:string):Error;
  /** The intermediate PCM codec carrying the encoder input format for a decoded source codec, or null when that needs an unimplemented conversion. */
  input(source:PcmCodec):PcmCodec|null;
  /** Refusal for a source codec input() rejects. */
  refuseInput(source:PcmCodec):Error;
  /** Refusal for an input container or stream whose metadata the encoding muxer would carry but does not port; null accepts. */
  refuseSource?(input:ContainerDescriptor,info:ContainerStreamInfo):Error|null;
  /** Encoder-open refusals that depend on the frame size (avcodec_open2 errors) or on the reference whose floating
   * point the backend follows (numericProfile), before the output is created. */
  validate?(stream:ContainerOutputStream,frameSize:number,numericProfile:ContainerNumericProfile):void;
  /** Encoder and regrouping state held while writing (replaces mux.scratchBytes in the memory plan). */
  scratchBytes(stream:Pick<ContainerOutputStream,'codec'|'channels'|'sampleRate'|'options'>,frameSize:number):number;
}
export interface ContainerMuxer {
  /** Name in `<label> muxer does not support <codec>` and in the supported-output listing. */
  readonly label:string;
  /** Position in the supported-output listing, never routing; unordered muxers follow by name. */
  readonly order?:number;
  /** Lower-case output extensions ('.wav') that select the format without -f. */
  readonly extensions?:readonly string[];
  /** Codec when no -c is given: a PCM codec, or 'mp2' (the mp2 muxer's default mp2 encoder). */
  readonly defaultCodec:PcmCodec|'mp2';
  /** The native default codec when it is not implemented here (avi: ac3) or not muxed here (nut: mp2): a command without -c is refused
   * with `<label> default audio codec <name> is not implemented` before any output, instead of using defaultCodec. */
  readonly nativeDefaultCodec?:string;
  /** Refusal message when no -c is given because the native default encoder is not PCM (matroska); absent, defaultCodec applies. */
  readonly requiresCodec?:string;
  /** Encodings written; checked before the output policy. A compressed codec is accepted only by muxers that name it. */
  supports(codec:AudioOutputCodec):boolean;
  /** Error for an unsupported codec (native status); default unsupported-command `<label> muxer does not support <codec>`. */
  refuse?(codec:AudioOutputCodec,stream?:{readonly channels:number;readonly sampleRate:number}):Error;
  /** Output options only this format accepts ('-hash'); every other format refuses them as unsupported output options. */
  readonly options?:readonly string[];
  /** Header and trailer bytes held while writing: outputScratchBytes of the PCM memory plan. */
  readonly scratchBytes:number;
  /** The native muxer writes no input metadata (raw, framecrc, w64), so inputs with info.metadata are accepted. Absent, they are refused before the output policy. */
  readonly dropsMetadata?:boolean;
  /** AVFMT_NOFILE (nullenc.c): the output URL is never checked, opened or published, so -y/-n and the path rules do not apply; write receives a handle that refuses every write. */
  readonly noFile?:boolean;
  /** Every refusal that needs no output (geometry, size fields, option values), after the input opens and before the output is created. */
  validate?(stream:ContainerOutputStream,framing?:ContainerFraming):void;
  /** Writes the stream and commits the output, or aborts it on any failure. */
  write(output:WriteHandle,stream:ContainerOutputStream,packets:AsyncIterable<MediaPacket>,options:ContainerMuxOptions):Promise<void>;
  /** The muxer encodes: packets are intermediate PCM (encoder.input) and write() receives options.encoding. Filters, conversions, seeks and frame limits are refused for it. */
  readonly encoder?:ContainerEncoder;
}
/** One container format, registered under its -f name. A demux-only format omits mux; an output-only format omits demux. */
export interface ContainerDescriptor {
  readonly name:string;
  /** Headerless PCM: never detected, takes input declarations, defers a failed first read past the output checks, and is listed as "an explicit raw PCM format". */
  readonly headerless?:boolean;
  readonly demux?:ContainerDemuxer;
  readonly mux?:ContainerMuxer;
}
/** Freezes the descriptor, its demuxer, muxer, probe and lists, and keeps its literal type (ContainerName, DetectableContainerName). */
export function defineContainer<const D extends ContainerDescriptor>(descriptor:D):D{
  const {demux,mux}=descriptor;
  if(demux){Object.freeze(demux.probe);Object.freeze(demux.extensions);Object.freeze(demux);}
  if(mux){Object.freeze(mux.extensions);Object.freeze(mux.options);Object.freeze(mux.encoder);Object.freeze(mux);}
  return Object.freeze(descriptor);
}
/** The ADPCM block encoders of adpcmenc.c that the PCM output path feeds (frame_size blocks of s16 samples). */
export const isAdpcmEncoderCodec=(codec:string):boolean=>codec==='adpcm_ima_wav'||codec==='adpcm_ms'||codec==='adpcm_ima_qt'||codec==='adpcm_swf'||codec==='adpcm_yamaha';
/** The refusal error class of the PCM backend: unsupported-command, exit 1 unless a native status is given. */
export function containerRefusal(message:string,exitCode?:number):ExecutionError{return new ExecutionError('unsupported-command',message,exitCode===undefined?{}:{exitCode});}
