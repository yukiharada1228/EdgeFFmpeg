// SPDX-License-Identifier: LGPL-2.1-or-later
/* Encoding Ogg muxers: FLAC (the encoder.flac port) written by the ogg and oga muxers of pinned FFmpeg 9.0.2
 * (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavformat/oggenc.c. ogg_build_flac_headers takes the encoder's initial
 * STREAMINFO (avctx->extradata at init), so one encoding pass suffices: the flushed STREAMINFO flacenc.c sends as
 * AV_PKT_DATA_NEW_EXTRADATA on an empty packet is dropped by ogg_write_packet. Also the muxer AVOptions
 * (serial_offset, page_duration). See ../../NOTICE-OGG.
 */
import type {WriteHandle} from '@edge-ffmpeg/core';
import type {AudioOutputCodec,MediaPacket,PcmCodec} from '@edge-ffmpeg/avutil';
import {FlacEncoder,FlacEncoderError,getPcmFormat} from '@edge-ffmpeg/avcodec';
import {containerRefusal,defineContainer} from '../registry-descriptor.js';
import type {ContainerEncoding,ContainerOption,ContainerOutputStream} from '../registry-descriptor.js';
import {flacEncoderOptions,parseFlacEncoderOptions,usesLevinson} from '../flac/encode-mux.js';
import {OggMuxer,OGG_LAVF_IDENT} from './mux.js';

const EINVAL=234,ERANGE=222;
/** LIBAVCODEC_IDENT of the pinned reference (set_encoder_id's prefix without bitexact). */
const LAVC_IDENT='Lavc63.1.102';
const printG=(value:bigint):string=>{const number=Number(value);if(Math.abs(number)<1e6)return String(number);const [mantissa,exponent]=number.toExponential(5).split('e') as [string,string];return `${mantissa.replace(/\.?0+$/,'')}e${exponent[0]}${exponent.slice(1).padStart(2,'0')}`;};
const integer=(option:ContainerOption,min:bigint,max:bigint):bigint=>{
  const value=option.value??'';
  if(!/^[+-]?\d{1,19}$/.test(value))throw containerRefusal(`Unsupported value for ${option.name}: ${value}`);
  const parsed=BigInt(value);
  if(parsed<min||parsed>max)throw containerRefusal(`Value ${parsed}.000000 for parameter '${option.name.slice(1)}' out of range [${printG(min)} - ${printG(max)}]`,ERANGE);
  return parsed;
};
export interface OggMuxerSettings {readonly serialOffset:number;readonly pageDuration:bigint}
/** The ogg muxer AVOptions (last occurrence wins): serial_offset 0..INT_MAX, page_duration 0..INT64_MAX microseconds. */
export function parseOggMuxerOptions(options:readonly ContainerOption[]):OggMuxerSettings{
  let serialOffset=0n,pageDuration=1000000n;
  for(const option of options){
    if(option.name==='-serial_offset')serialOffset=integer(option,0n,2147483647n);
    else if(option.name==='-page_duration')pageDuration=integer(option,0n,(1n<<63n)-1n);
    else throw containerRefusal(`Unsupported output option: ${option.name}`);
  }
  return Object.freeze({serialOffset:Number(serialOffset),pageDuration});
}
const muxerOptionNames=['-serial_offset','-page_duration'];
const sampleFormat=(codec:PcmCodec):'s16'|'s32'=>codec==='pcm_s16le'?'s16':'s32';
const pcmInput=(codec:AudioOutputCodec):PcmCodec=>{if(codec==='adpcm_ima_wav'||codec==='adpcm_ms'||codec==='mp2'||codec==='pcm_dvd'||codec==='pcm_bluray'||codec.endsWith('_planar'))throw new FlacEncoderError('invalid-arguments',`FLAC encoder input cannot be ${codec}`);return codec as PcmCodec;};
/** Regroup intermediate PCM packets into encoder frames of frameSize samples (the last may be shorter). */
async function* encoderFrames(packets:AsyncIterable<MediaPacket>,blockAlign:number,frameSize:number,signal:AbortSignal):AsyncIterable<{readonly data:Uint8Array;readonly samples:number}>{
  const buffer=new Uint8Array(frameSize*blockAlign);let used=0;
  for await(const packet of packets){
    signal.throwIfAborted();
    const data=packet.data;if(data.length%blockAlign)throw new FlacEncoderError('invalid-arguments','Invalid FLAC encoder PCM packet');
    for(let at=0;at<data.length;){const count=Math.min(buffer.length-used,data.length-at);buffer.set(data.subarray(at,at+count),used);used+=count;at+=count;if(used===buffer.length){yield {data:buffer,samples:frameSize};used=0;}}
  }
  if(used)yield {data:buffer.subarray(0,used),samples:used/blockAlign};
}
export interface OggEncodeMuxOptions {readonly maxWriteBytes:number;readonly signal:AbortSignal;readonly encoding:ContainerEncoding;readonly muxer:'ogg'|'oga'}
/** Encode intermediate PCM packets to FLAC and write them as an Ogg file, then commit; abort once on any failure. */
export async function muxOggFlacEncoded(output:WriteHandle,stream:ContainerOutputStream,packets:AsyncIterable<MediaPacket>,options:OggEncodeMuxOptions):Promise<void>{
  const {maxWriteBytes,signal,encoding}=options;
  try{
    signal.throwIfAborted();
    if(!Number.isSafeInteger(maxWriteBytes)||maxWriteBytes<1)throw new RangeError('Invalid Ogg write budget');
    const flacOptions=stream.options.filter(option=>!muxerOptionNames.includes(option.name)),settings=parseFlacEncoderOptions(flacOptions),muxerSettings=parseOggMuxerOptions(stream.options.filter(option=>muxerOptionNames.includes(option.name)));
    const format=sampleFormat(pcmInput(stream.codec)),blockAlign=stream.channels*getPcmFormat(pcmInput(stream.codec)).bytesPerSample;
    const encoder=new FlacEncoder({sampleRate:stream.sampleRate,channels:stream.channels,sampleFormat:format,frameSize:encoding.frameSize,...settings});
    // set_encoder_id writes the stream "encoder" tag; mux.c sets (or, under bitexact, removes) the global one, which
    // ogg_init's av_dict_copy(..., AV_DICT_DONT_OVERWRITE) then leaves out.
    const muxer=new OggMuxer({codec:'flac',extradata:encoder.extradata,sampleRate:stream.sampleRate,initialPadding:0,metadata:[{key:'encoder',value:(stream.bitexact?'Lavc ':LAVC_IDENT+' ')+'flac'}]},
      {bitexact:stream.bitexact,globalMetadata:stream.bitexact?[]:[{key:'encoder',value:OGG_LAVF_IDENT}],serialOffset:muxerSettings.serialOffset,pageDuration:muxerSettings.pageDuration});
    const write=async(pages:readonly Uint8Array[])=>{for(const page of pages)for(let at=0;at<page.length;at+=maxWriteBytes){signal.throwIfAborted();await output.write(page.slice(at,Math.min(page.length,at+maxWriteBytes)));}};
    await write(muxer.header());
    let pts=0n;
    for await(const frame of encoderFrames(packets,blockAlign,encoder.frameSize,signal)){
      const data=encoder.encode(frame.data,frame.samples);
      await write(muxer.packet({data,pts,duration:BigInt(frame.samples)}));
      pts+=BigInt(frame.samples);
    }
    encoder.finish();
    if(pts!==stream.samples)throw new FlacEncoderError('invalid-arguments','FLAC encoder input differs from the planned sample count');
    await write(muxer.trailer());
    signal.throwIfAborted();await output.commit();
  }catch(error){
    try{await output.abort(error);}catch(abortError){throw new AggregateError([error,abortError],'Ogg output and abort failed');}
    throw error;
  }
}
function intermediate(source:PcmCodec):PcmCodec|null{
  const format=getPcmFormat(source).sampleFormat;
  return format==='s16'?'pcm_s16le':format==='s32'?'pcm_s32le':null;
}
const invalid=(message:string)=>containerRefusal(message,EINVAL);
function oggDescriptor<const N extends 'ogg'|'oga'>(name:N,label:string){
  return defineContainer({
    name,
    mux:{label,extensions:['.'+name],defaultCodec:'pcm_s16le',options:[...flacEncoderOptions,...muxerOptionNames],scratchBytes:0,
      supports:(codec:AudioOutputCodec)=>codec==='pcm_s16le'||codec==='pcm_s32le',
      refuse:()=>containerRefusal(`${label} output is implemented for FLAC encoding (-c:a flac, the default) and for Ogg/FLAC stream copy only`),
      validate:(stream:ContainerOutputStream)=>{
        parseFlacEncoderOptions(stream.options.filter(option=>!muxerOptionNames.includes(option.name)));
        parseOggMuxerOptions(stream.options.filter(option=>muxerOptionNames.includes(option.name)));
        if(stream.channels<1||stream.channels>8)throw invalid(`${stream.channels} channels not supported (max 8)`);
        if(stream.sampleRate>=1048576)throw invalid(`${stream.sampleRate} Hz not supported`);
      },
      write:(output:WriteHandle,stream:ContainerOutputStream,packets:AsyncIterable<MediaPacket>,{maxWriteBytes,signal,encoding}:{maxWriteBytes:number;signal:AbortSignal;encoding?:ContainerEncoding})=>{
        if(!encoding)throw new FlacEncoderError('invalid-arguments','The Ogg muxer needs the FLAC encoder');
        return muxOggFlacEncoded(output,stream,packets,{maxWriteBytes,signal,encoding,muxer:name});
      },
      encoder:{codec:'flac',
        refuseCodec:(codec:string)=>containerRefusal(codec==='vorbis'||codec==='libvorbis'||codec==='opus'||codec==='libopus'?`${codec} encoding is not implemented (only FLAC is encoded into ${label})`:`${label} output is implemented for FLAC encoding (-c:a flac, the default) and for Ogg/FLAC stream copy only; ${codec} is not supported`),
        input:intermediate,
        refuseInput:(source:PcmCodec)=>containerRefusal(`FLAC encoding from ${source} needs a sample format conversion, which is not implemented`),
        // The CLI copies the input's global metadata, and ogg_init copies it into the stream's VorbisComment.
        refuseSource:(input:{readonly name:string;readonly headerless?:boolean},info:{readonly tags?:boolean})=>input.headerless||input.name==='wav'&&!info.tags?null:containerRefusal(input.name==='wav'?`Input metadata for the ${label} muxer is not implemented`:`FLAC encoding into ${label} from ${input.name} input is not implemented (its metadata is not carried)`),
        validate:(stream:ContainerOutputStream,frameSize:number,numericProfile:string)=>{
          if(frameSize>0&&(frameSize<16||frameSize>65535))throw invalid(`invalid block size: ${frameSize}`);
          if(numericProfile!=='darwin-arm64'&&usesLevinson(parseFlacEncoderOptions(stream.options.filter(option=>!muxerOptionNames.includes(option.name)))))throw containerRefusal(`FLAC Levinson LPC arithmetic is only verified against the darwin-arm64 reference, not ${numericProfile}; use -compression_level 0-2 or -lpc_type fixed`);
        },
        scratchBytes:(stream:Pick<ContainerOutputStream,'codec'|'channels'|'sampleRate'|'options'>,frameSize:number)=>{
          const settings=parseFlacEncoderOptions(stream.options.filter(option=>!muxerOptionNames.includes(option.name))),blockAlign=stream.channels*getPcmFormat(pcmInput(stream.codec)).bytesPerSample;
          return FlacEncoder.stateBytes({channels:stream.channels,sampleRate:stream.sampleRate,frameSize,compressionLevel:settings.compressionLevel})+frameSize*blockAlign+2*65536+4096;
        }}
    }
  });
}
/** Registered by registry.ts: the ogg (.ogg) and oga (.oga) muxers for FLAC encoding on the PCM path. */
export const ogg=oggDescriptor('ogg','Ogg');
export const oga=oggDescriptor('oga','Ogg Audio');
