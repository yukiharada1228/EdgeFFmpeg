/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 adaptation of the ADPCM_MS (Microsoft ADPCM) paths of libavcodec/adpcm.c
 * (get_nb_samples, adpcm_ms_expand_nibble and the mono/stereo adpcm_decode_frame block layout) and
 * libavcodec/adpcmenc.c (adpcm_encode_init geometry and extradata, adpcm_ms_compress_sample and the
 * non-trellis adpcm_encode_frame block layout), with the libavcodec/adpcm_data.c tables.
 * See ../NOTICE-ADPCM-MS and ../COPYING.LGPLv2.1.
 */
import type {AudioFrameData,MediaPacket} from '@edge-ffmpeg/avutil';
export class AdpcmMsError extends Error {
 constructor(readonly code:'invalid-argument'|'invalid-data'|'resource-limit',message:string){super(message);}
}
/** The block_size AVOption of adpcmenc.c (shared by the ADPCM encoders): AV_OPT_TYPE_INT, default 1024, range 32..8192. */
export const ADPCM_MS_BLOCK_SIZE_MIN=32,ADPCM_MS_BLOCK_SIZE_MAX=8192,ADPCM_MS_BLOCK_SIZE_DEFAULT=1024;
/** ff_adpcm_AdaptationTable. */
const adaptationTable=Object.freeze([230,230,230,230,307,409,512,614,768,614,512,409,307,230,230,230]);
/** ff_adpcm_AdaptCoeff1 (uint8_t) and ff_adpcm_AdaptCoeff2 (int8_t). */
const adaptCoeff1=Object.freeze([64,128,0,48,60,115,98]),adaptCoeff2=Object.freeze([0,-64,0,16,0,-52,-58]);
/** INT_MAX / 768: adpcm_ms_expand_nibble's idelta ceiling. */
const ideltaCeiling=Math.trunc(2147483647/768);
const clip16=(value:number)=>value<-32768?-32768:value>32767?32767:value;
/** sign_extend(bytestream2_get_le16u(), 16). */
const s16=(bytes:Uint8Array,at:number)=>((bytes[at]!|bytes[at+1]!<<8)<<16)>>16;

export interface AdpcmMsEncoderGeometry {
 /** avctx->frame_size: (block_size - 7 * channels) * 2 / channels + 2 samples per channel. */
 readonly frameSize:number;
 /** avctx->block_align: block_size bytes in every packet. */
 readonly blockAlign:number;
 /** avctx->bit_rate: block_align * 8 * sample_rate / frame_size (int64 division). */
 readonly bitRate:bigint;
 /** avctx->extradata (32 bytes): le16 frame_size, le16 wNumCoef = 7, then le16 coeff1 * 4, coeff2 * 4 per predictor. */
 readonly extradata:Uint8Array;
}
/**
 * adpcm_encode_init for ADPCM_MS. block_size must be a power of two (native "block size must be power of 2", AVERROR(EINVAL));
 * the 32..8192 AVOption range belongs to the caller's option parser but is checked here too.
 */
export function adpcmMsEncoderGeometry(blockSize:number,channels:number,sampleRate:number):AdpcmMsEncoderGeometry{
 if(!Number.isSafeInteger(channels)||channels<1||channels>2)throw new AdpcmMsError('invalid-argument','adpcm_ms encodes mono or stereo only');
 if(!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>2147483647)throw new AdpcmMsError('invalid-argument','Invalid adpcm_ms sample rate');
 if(!Number.isSafeInteger(blockSize)||blockSize<ADPCM_MS_BLOCK_SIZE_MIN||blockSize>ADPCM_MS_BLOCK_SIZE_MAX)throw new AdpcmMsError('invalid-argument','Invalid adpcm_ms block size');
 if(blockSize&(blockSize-1))throw new AdpcmMsError('invalid-argument','block size must be power of 2');
 // Each 16-bit sample gives one nibble, plus 7 header bytes (predictor, idelta, sample1, sample2) per channel.
 const frameSize=Math.trunc((blockSize-7*channels)*2/channels)+2;
 const extradata=new Uint8Array(32),view=new DataView(extradata.buffer);
 view.setUint16(0,frameSize,true);view.setUint16(2,7,true);
 for(let i=0;i<7;i++){view.setInt16(4+i*4,adaptCoeff1[i]!*4,true);view.setInt16(6+i*4,adaptCoeff2[i]!*4,true);}
 return Object.freeze({frameSize,blockAlign:blockSize,bitRate:BigInt(blockSize)*8n*BigInt(sampleRate)/BigInt(frameSize),extradata});
}
interface EncoderStatus {sample1:number;sample2:number;coeff1:number;coeff2:number;idelta:number}
/** adpcm_ms_compress_sample: C int arithmetic (truncating division), av_clip_intp2(…, 3), av_clip_int16, idelta floor 16. */
function compressSample(c:EncoderStatus,sample:number):number{
 let predictor=Math.trunc((c.sample1*c.coeff1+c.sample2*c.coeff2)/64);
 const error=sample-predictor,bias=error>=0?Math.trunc(c.idelta/2):-Math.trunc(c.idelta/2);
 let nibble=Math.trunc((error+bias)/c.idelta);
 nibble=(nibble<-8?-8:nibble>7?7:nibble)&0x0f;
 predictor+=(nibble&0x08?nibble-0x10:nibble)*c.idelta;
 c.sample2=c.sample1;c.sample1=clip16(predictor);
 c.idelta=(adaptationTable[nibble]!*c.idelta)>>8;
 if(c.idelta<16)c.idelta=16;
 return nibble;
}
export interface AdpcmMsEncoder {
 readonly channels:number;
 readonly geometry:AdpcmMsEncoderGeometry;
 /**
  * Encodes one frame of exactly frameSize samples per channel (the caller pads a short last frame with silence, as encode.c
  * pad_last_frame does). planes[c] holds the channel's int16 samples. Returns a fresh block_align packet.
  */
 encodeFrame(planes:readonly Int16Array[],signal?:AbortSignal):Uint8Array;
}
/**
 * Stateful ADPCM_MS encoder (non-trellis). Every block uses predictor 0 (coefficients 64, 0) and restarts sample1/sample2 from
 * its first two samples; idelta carries over between blocks exactly as ADPCMChannelStatus does (zero-initialised priv_data,
 * raised to 16 at each block start) and is written as its low 16 bits.
 */
export function createAdpcmMsEncoder(options:{readonly channels:number;readonly sampleRate:number;readonly blockSize?:number}):AdpcmMsEncoder{
 const channels=options.channels,geometry=adpcmMsEncoderGeometry(options.blockSize??ADPCM_MS_BLOCK_SIZE_DEFAULT,channels,options.sampleRate);
 const status:EncoderStatus[]=Array.from({length:channels},()=>({sample1:0,sample2:0,coeff1:0,coeff2:0,idelta:0}));
 const {frameSize,blockAlign}=geometry,stereo=channels===2;
 return Object.freeze({channels,geometry,encodeFrame(planes:readonly Int16Array[],signal?:AbortSignal):Uint8Array{
  signal?.throwIfAborted();
  if(!Array.isArray(planes)||planes.length!==channels||planes.some(plane=>!(plane instanceof Int16Array)||plane.length!==frameSize))throw new AdpcmMsError('invalid-data','adpcm_ms frames must hold frame_size samples per channel');
  const out=new Uint8Array(blockAlign);
  const put16=(at:number,value:number)=>{out[at]=value&255;out[at+1]=(value>>8)&255;};
  let dst=0;
  for(let i=0;i<channels;i++){out[dst++]=0;status[i]!.coeff1=adaptCoeff1[0]!;status[i]!.coeff2=adaptCoeff2[0]!;}
  for(let i=0;i<channels;i++){if(status[i]!.idelta<16)status[i]!.idelta=16;put16(dst,status[i]!.idelta);dst+=2;}
  // Interleaved s16 input: the first sample of every channel becomes sample2, the second sample1.
  for(let i=0;i<channels;i++)status[i]!.sample2=planes[i]![0]!;
  for(let i=0;i<channels;i++){status[i]!.sample1=planes[i]![1]!;put16(dst,status[i]!.sample1);dst+=2;}
  for(let i=0;i<channels;i++){put16(dst,status[i]!.sample2);dst+=2;}
  // One byte per two interleaved samples: high nibble status[0], low nibble status[st].
  let index=2*channels;
  const sample=(n:number)=>planes[n%channels]![Math.trunc(n/channels)]!;
  for(let i=7*channels;i<blockAlign;i++){
   if((i&1023)===0)signal?.throwIfAborted();
   const high=compressSample(status[0]!,sample(index++));
   out[dst++]=high<<4|compressSample(status[stereo?1:0]!,sample(index++));
  }
  if(dst!==blockAlign||index!==frameSize*channels)throw new AdpcmMsError('invalid-data','adpcm_ms block geometry mismatch');
  return out;
 }});
}

export interface AdpcmMsFormat {
 readonly channels:number;readonly sampleRate:number;
 /** Zero/omitted means the supplied packet bounds the block. */
 readonly blockAlign?:number;readonly channelLayout?:string;
}
export interface AdpcmMsOptions {readonly maxFrameBytes:number;readonly signal?:AbortSignal}
export interface AdpcmMsDecodedBlock {readonly frame:AudioFrameData;readonly bytesConsumed:number}
/** get_nb_samples for ADPCM_MS: buf_size clamped to block_align, (buf_size - 6 * ch) * 2 / ch. */
export function adpcmMsBlockSamples(bytes:number,channels:number):number{return Math.trunc((bytes-6*channels)*2/channels);}
interface DecoderStatus {sample1:number;sample2:number;coeff1:number;coeff2:number;idelta:number}
/** adpcm_ms_expand_nibble, including the INT_MAX / 768 idelta ceiling (arithmetic >> of a possibly negative idelta). */
function expandNibble(c:DecoderStatus,nibble:number):number{
 let predictor=Math.trunc((c.sample1*c.coeff1+c.sample2*c.coeff2)/64);
 predictor+=(nibble&0x08?nibble-0x10:nibble)*c.idelta;
 c.sample2=c.sample1;c.sample1=clip16(predictor);
 c.idelta=Math.floor(adaptationTable[nibble]!*c.idelta/256);
 if(c.idelta<16)c.idelta=16;
 if(c.idelta>ideltaCeiling)c.idelta=ideltaCeiling;
 return c.sample1;
}
/**
 * One independently initialised mono or stereo ADPCM_MS block into owned little-endian s16p planes. A block needs its
 * complete 7 * channels header bytes: native reads shorter blocks past the packet into its zero padding, which is refused
 * here instead. bytesConsumed is the block length (bytestream2_tell after the last nibble byte).
 */
export function decodeAdpcmMsBlock(packet:MediaPacket,format:AdpcmMsFormat,options:AdpcmMsOptions):AdpcmMsDecodedBlock{
 const {channels,sampleRate,blockAlign=0,channelLayout}=format,{maxFrameBytes,signal}=options;
 signal?.throwIfAborted();
 if(!Number.isSafeInteger(channels)||channels<1||channels>2||!Number.isSafeInteger(sampleRate)||sampleRate<1||sampleRate>2147483647||!Number.isSafeInteger(blockAlign)||blockAlign<0||blockAlign>2147483647)throw new AdpcmMsError('invalid-data','Invalid ADPCM MS format');
 if(!(packet.data instanceof Uint8Array)||typeof packet.timeBase?.num!=='bigint'||typeof packet.timeBase.den!=='bigint'||packet.timeBase.num<=0n||packet.timeBase.den<=0n||packet.pts!==null&&typeof packet.pts!=='bigint')throw new AdpcmMsError('invalid-data','Invalid ADPCM MS packet');
 const bytes=blockAlign>0?Math.min(packet.data.length,blockAlign):packet.data.length,data=packet.data;
 if(bytes<7*channels)throw new AdpcmMsError('invalid-data','Truncated ADPCM MS block header');
 const samples=adpcmMsBlockSamples(bytes,channels),outputBytes=samples*channels*2;
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||outputBytes>maxFrameBytes)throw new AdpcmMsError('resource-limit','ADPCM MS frame exceeds allocation limit');
 const stereo=channels===2,status:DecoderStatus[]=[];
 let at=0;
 for(let c=0;c<channels;c++){
  const predictor=data[at++]!;
  if(predictor>6)throw new AdpcmMsError('invalid-data',`ERROR: block_predictor[${c}] = ${predictor}`);
  status.push({sample1:0,sample2:0,coeff1:adaptCoeff1[predictor]!,coeff2:adaptCoeff2[predictor]!,idelta:0});
 }
 for(let c=0;c<channels;c++){status[c]!.idelta=s16(data,at);at+=2;}
 for(let c=0;c<channels;c++){status[c]!.sample1=s16(data,at);at+=2;}
 for(let c=0;c<channels;c++){status[c]!.sample2=s16(data,at);at+=2;}
 signal?.throwIfAborted();
 const output=new Uint8Array(outputBytes),planes=Array.from({length:channels},(_,c)=>output.subarray(c*samples*2,(c+1)*samples*2)),views=planes.map(p=>new DataView(p.buffer,p.byteOffset,p.byteLength));
 for(let c=0;c<channels;c++){views[c]!.setInt16(0,status[c]!.sample2,true);views[c]!.setInt16(2,status[c]!.sample1,true);}
 // Interleaved output position n (after the 2 * channels header samples): channel n % channels, sample n / channels.
 let n=2*channels;
 const put=(value:number)=>{views[n%channels]!.setInt16(Math.trunc(n/channels)*2,value,true);n++;};
 for(let count=(samples-2)>>(stereo?0:1);count>0;count--){
  if((count&1023)===0)signal?.throwIfAborted();
  const byte=data[at++]!;
  put(expandNibble(status[0]!,byte>>4));
  put(expandNibble(status[stereo?1:0]!,byte&0x0f));
 }
 const pts=packet.pts===null?null:{value:packet.pts,timeBase:{...packet.timeBase}};
 return {bytesConsumed:at,frame:{channels,sampleRate,channelLayout:channelLayout??(stereo?'stereo':'mono'),sampleFormat:'s16p',samples,planes,pts}};
}
