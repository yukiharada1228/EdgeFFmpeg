import type { ReadHandle } from '@edge-ffmpeg/core';
import type { MediaPacket } from '@edge-ffmpeg/avutil';
export class WavError extends Error {
  constructor(readonly code: 'invalid-data' | 'unsupported' | 'resource-limit', message: string) { super(message); }
}
export interface WavOptions { readonly maxReadBytes: number; readonly maxChunks?: number; readonly signal?: AbortSignal }
export interface ImaWavStreamInfo {
 readonly bitsPerCode:2|3|4|5;readonly blockSamples:number;readonly decodedSamples:bigint;
 readonly byteRate:number;readonly factSamples:bigint|null;readonly hasMetadata:boolean;
}
export interface WavInfo {
  readonly codec: string; readonly channels: number; readonly sampleRate: number;
  readonly bitsPerSample: number; readonly blockAlign: number; readonly channelMask: number | null;
  readonly dataOffset: bigint; readonly dataBytes: bigint; readonly durationSamples: bigint;
  readonly imaWav?:ImaWavStreamInfo;
  /** WAVE_FORMAT_ADPCM (tag 2) mono/stereo input: block geometry and the advisory fact count. */
  readonly adpcmMs?:AdpcmMsStreamInfo;
  readonly adpcmYamaha?:AdpcmYamahaStreamInfo;
  /** Present (true) when native wavdec would export global metadata beyond the software tag: a LIST/INFO entry other
   * than ISFT or a zero-code entry, another LIST type, or any chunk besides fmt/fact/data/JUNK/PAD/LIST (bext, id3, ...). */
  readonly tags?: true;
  /** Set together with tags, for the registry rule that refuses tagged inputs for muxers without dropsMetadata (see infoExportsTags). */
  readonly metadata?: boolean;
}
/** WAVE_FORMAT_YAMAHA_ADPCM (tag 0x20, 4 bits) mono/stereo input: wavdec's packet grouping and the advisory fact count.
 * av_get_exact_bits_per_sample is 4, so wavdec's duration is always data_size * 8 / (channels * 4). */
export interface AdpcmYamahaStreamInfo {readonly byteRate:number;readonly factSamples:bigint|null;readonly hasMetadata:boolean;
 /** ff_pcm_default_packet_size: block_align << av_log2(clip(4 * sample_rate * channels / 8 / block_align / 10, 1, ...)). */
 readonly packetBytes:number}
/** ADPCM_MS block geometry: get_nb_samples' (block_align - 6 * channels) * 2 / channels samples per whole block. */
export interface AdpcmMsStreamInfo {
 readonly blockSamples:number;readonly decodedSamples:bigint;
 readonly byteRate:number;readonly factSamples:bigint|null;readonly hasMetadata:boolean;
}
/** Decoded samples of one ADPCM block of `bytes` (<= block_align) bytes; 0 when the block cannot be decoded. */
export function wavAdpcmBlockSamples(info:Pick<WavInfo,'channels'|'imaWav'|'adpcmMs'>,bytes:number):number{
  if(info.adpcmMs)return bytes<7*info.channels?0:Math.trunc((bytes-6*info.channels)*2/info.channels);
  if(!info.imaWav)return 0;
  const header=info.channels*4,bits=info.imaWav.bitsPerCode;
  return bytes<header?0:1+Math.floor((bytes-header)/([4,12,4,20][bits-2]!*info.channels))*[16,32,8,32][bits-2]!;
}
export interface WavInput {
  readonly info: WavInfo;
  /** PCM starts at an exact sample frame. IMA packets start at the containing
   * compressed block and retain whole blocks within the packet-byte budget. */
  packets(startSample?: bigint, maxPacketBytes?: number): AsyncIterable<MediaPacket>;
}
const fourcc = (data: Uint8Array, offset = 0): string => String.fromCharCode(...data.subarray(offset, offset + 4));
/** Independently implemented RIFF/WAVE reader. No FFmpeg source translation. */
export async function openWav(input: ReadHandle, options: WavOptions): Promise<WavInput> {
  const { maxReadBytes, signal } = options;
  input=Object.freeze({size:input.size,readAt:input.readAt.bind(input)});
  const maxChunks = options.maxChunks ?? 4096;
  if (!Number.isSafeInteger(maxReadBytes) || maxReadBytes <= 0 || !Number.isSafeInteger(maxChunks) || maxChunks <= 0) throw new WavError('resource-limit', 'Invalid WAV read limits');
  if (input.size < 12n) throw new WavError('invalid-data', 'Truncated RIFF header');
  async function readExact(offset: bigint, length: number): Promise<Uint8Array> {
    signal?.throwIfAborted();
    if (offset < 0n || offset + BigInt(length) > input.size) throw new WavError('invalid-data', 'Read exceeds input bounds');
    const result = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      signal?.throwIfAborted();
      const requested = Math.min(length - filled, maxReadBytes);
      const chunk = await input.readAt(offset + BigInt(filled), requested, signal);
      signal?.throwIfAborted();
      if (!chunk.length || chunk.length > requested) throw new WavError('invalid-data', 'Unexpected input read length');
      result.set(chunk, filled); filled += chunk.length;
    }
    return result;
  }
  const header = await readExact(0n, 12);
  if (['RF64', 'BW64', 'RIFX'].includes(fourcc(header))) throw new WavError('unsupported', 'Extended or big-endian WAV is not yet supported');
  if (fourcc(header) !== 'RIFF' || fourcc(header, 8) !== 'WAVE') throw new WavError('invalid-data', 'Expected RIFF/WAVE');
  const riffLength = new DataView(header.buffer).getUint32(4, true);
  if (riffLength === 0xffffffff) throw new WavError('unsupported', 'Streaming WAV with unknown size is not yet supported');
  const end = BigInt(riffLength) + 8n;
  if (end < 12n || end > input.size) throw new WavError('invalid-data', 'Invalid RIFF size');
  let format: Omit<WavInfo, 'dataOffset' | 'dataBytes' | 'durationSamples' | 'imaWav' | 'adpcmMs' | 'adpcmYamaha'> | undefined;
  let data: { offset: bigint; bytes: bigint } | undefined;
  let hasMetadata=false,tags=false;
  // wavdec reads LIST/INFO through ff_read_riff_info into s->metadata. An INFO list holding only ISFT (the "encoder" tag
  // every non-bitexact Lavf WAV carries) or zero-code entries exports nothing a muxer writes: libavformat/mux.c
  // init_muxer replaces or, under bitexact, deletes the global "encoder" key. Anything else in the list, and any other
  // ancillary chunk (bext, ID3, cue/adtl chapters, ...), is conservatively treated as exported metadata.
  const infoExportsTags=async(payload:bigint,length:number):Promise<boolean>=>{
    if(length<4||fourcc(await readExact(payload,4))!=='INFO')return true;
    const end=payload+BigInt(length);let cur=payload+4n;
    while(cur+8n<=end){
      if(++chunks>maxChunks)throw new WavError('resource-limit','WAV chunk count exceeds limit');
      const sub=await readExact(cur,8),code=new DataView(sub.buffer).getUint32(0,true),size=BigInt(new DataView(sub.buffer).getUint32(4,true));
      if(cur+8n+size>end)return true;
      if(code!==0&&fourcc(sub)!=='ISFT')return true;
      cur+=8n+size+(size&1n);
    }
    return false;
  };
  let imaBits:2|3|4|5|undefined,imaByteRate=0,factSamples:bigint|null=null,msAdpcm=false,yamaha=false;
  let offset = 12n, chunks = 0;
  while (offset < end) {
    if (++chunks > maxChunks) throw new WavError('resource-limit', 'WAV chunk count exceeds limit');
    if (end - offset < 8n) throw new WavError('invalid-data', 'Truncated chunk header');
    const chunkHeader = await readExact(offset, 8);
    const id = fourcc(chunkHeader), length = new DataView(chunkHeader.buffer).getUint32(4, true);
    const payload = offset + 8n, next = payload + BigInt(length) + BigInt(length & 1);
    if (next > end) throw new WavError('invalid-data', 'WAV chunk exceeds RIFF bounds');
    if (id === 'fmt ') {
      if (format) throw new WavError('unsupported', 'Multiple WAV format chunks');
      if (data) throw new WavError('unsupported', 'Format chunk after audio data');
      if (length < 16) throw new WavError('invalid-data', 'Truncated WAV format');
      const bytes = await readExact(payload, Math.min(length, 40));
      const view = new DataView(bytes.buffer);
      let tag = view.getUint16(0, true);
      const channels = view.getUint16(2, true), sampleRate = view.getUint32(4, true);
      const byteRate = view.getUint32(8, true), blockAlign = view.getUint16(12, true), bitsPerSample = view.getUint16(14, true);
      let channelMask: number | null = null;
      if (tag === 0xfffe) {
        if (length < 40 || view.getUint16(16, true) < 22 || view.getUint16(16, true) + 18 > length) throw new WavError('invalid-data', 'Truncated extensible WAV format');
        const expectedSuffix = [0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71];
        if (!expectedSuffix.every((value, i) => bytes[28 + i] === value)) throw new WavError('unsupported', 'Unsupported WAV subtype GUID');
        tag = view.getUint32(24, true);
        const validBits = view.getUint16(18, true);
        if (validBits !== 0 && validBits !== bitsPerSample) throw new WavError('unsupported', 'Packed valid-bit WAV samples are not yet supported');
        const declaredMask = view.getUint32(20, true);
        channelMask = declaredMask.toString(2).replaceAll('0', '').length === channels ? declaredMask : null;
      }
      const supported = tag === 1 ? [8, 16, 24, 32] : tag === 3 ? [32, 64] : tag === 6 || tag === 7 ? [8] : tag===17?[2,3,4,5]:tag===2||tag===0x20?[4]:[];
      if (!supported.includes(bitsPerSample)) throw new WavError('unsupported', `Unsupported WAV encoding: ${tag}/${bitsPerSample}`);
      if(tag===2){
        // ADPCM_MS: the decoder takes up to six channels (planar above two); this port decodes mono and stereo blocks.
        if(channels<1||channels>2)throw new WavError('unsupported',`ADPCM MS WAV with ${channels} channels is not yet supported`);
        if(!sampleRate||sampleRate>2147483647||blockAlign<7*channels)throw new WavError('invalid-data','Invalid ADPCM MS WAV dimensions or block alignment');
        msAdpcm=true;imaByteRate=byteRate;format={codec:'adpcm_ms',channels,sampleRate,bitsPerSample,blockAlign,channelMask};
      }else if(tag===0x20){
        // ADPCM_YAMAHA: adpcm_decode_init takes one or two channels ("Invalid number of channels" otherwise).
        if(channels<1||channels>2)throw new WavError('unsupported',`ADPCM Yamaha WAV with ${channels} channels is not supported`);
        if(!sampleRate||sampleRate>2147483647||blockAlign<1)throw new WavError('invalid-data','Invalid ADPCM Yamaha WAV dimensions or block alignment');
        yamaha=true;imaByteRate=byteRate;format={codec:'adpcm_yamaha',channels,sampleRate,bitsPerSample,blockAlign,channelMask};
      }else if(tag===17){
        if(channels<1||channels>2||!sampleRate||sampleRate>2147483647||blockAlign<4*channels)throw new WavError('invalid-data','Invalid IMA WAV dimensions or block alignment');
        imaBits=bitsPerSample as 2|3|4|5;imaByteRate=byteRate;format={codec:'adpcm_ima_wav',channels,sampleRate,bitsPerSample,blockAlign,channelMask};
      }else{
      if (!channels || !sampleRate || blockAlign !== channels * (bitsPerSample / 8) || byteRate !== sampleRate * blockAlign) throw new WavError('invalid-data', 'Invalid PCM alignment or sample rate');
      if (blockAlign > maxReadBytes) throw new WavError('resource-limit', 'A sample frame exceeds the read budget');
      const codec = tag === 6 ? 'pcm_alaw' : tag === 7 ? 'pcm_mulaw' : tag === 3 ? `pcm_f${bitsPerSample}le` : bitsPerSample === 8 ? 'pcm_u8' : `pcm_s${bitsPerSample}le`;
      format = { codec, channels, sampleRate, bitsPerSample, blockAlign, channelMask };
      }
    } else if(id==='fact'&&factSamples===null&&length>=4){
      const bytes=await readExact(payload,4);factSamples=BigInt(new DataView(bytes.buffer).getUint32(0,true));
    } else if (id === 'data') {
      if (data) throw new WavError('unsupported', 'Multiple WAV data chunks');
      if (!format) throw new WavError('unsupported', 'WAV data before format');
      data = { offset: payload, bytes: BigInt(length) };
    }
    if(!['fmt ','fact','data','JUNK','PAD '].includes(id)){hasMetadata=true;if(!tags)tags=id==='LIST'||id==='list'?await infoExportsTags(payload,length):true;}
    offset = next;
  }
  if (!format || !data) throw new WavError('invalid-data', 'Missing WAV format or data');
  if (imaBits===undefined&&!msAdpcm&&!yamaha&&data.bytes % BigInt(format.blockAlign) !== 0n) throw new WavError('invalid-data', 'Incomplete PCM sample frame');
  let durationSamples=data.bytes/BigInt(format.blockAlign),imaWav:ImaWavStreamInfo|undefined,adpcmMs:AdpcmMsStreamInfo|undefined,adpcmYamaha:AdpcmYamahaStreamInfo|undefined;
  if(yamaha){
    durationSamples=data.bytes*8n/BigInt(format.channels*4);
    const blocks=Math.max(1,Math.min(Math.trunc(2147483647/format.blockAlign),Math.trunc(4*format.sampleRate*format.channels/8/format.blockAlign/10)));
    adpcmYamaha=Object.freeze({byteRate:imaByteRate,factSamples,hasMetadata,packetBytes:format.blockAlign*2**Math.floor(Math.log2(blocks))});
  }
  if(imaBits!==undefined||msAdpcm){
    const coded={channels:format.channels,...(imaBits!==undefined?{imaWav:{bitsPerCode:imaBits} as ImaWavStreamInfo}:{adpcmMs:{} as AdpcmMsStreamInfo})};
    const blockSamples=wavAdpcmBlockSamples(coded,format.blockAlign);
    const full=data.bytes/BigInt(format.blockAlign),tail=Number(data.bytes%BigInt(format.blockAlign));
    const decodedSamples=full*BigInt(blockSamples)+BigInt(wavAdpcmBlockSamples(coded,tail));
    // wavdec.c sample_count rules with bits_per_coded_sample (2..5 for IMA, 4 for MS) and av_get_bits_per_sample() = 4.
    const codedBits=imaBits??4;
    let nominal=factSamples??0n;
    if(nominal>0n&&format.channels>1&&nominal%BigInt(format.channels)===0n&&imaByteRate>0&&Math.abs(8*Number(data.bytes)*format.channels*format.sampleRate/Number(nominal)/(imaByteRate*8)-1)<0.3)nominal/=BigInt(format.channels);
    if(nominal>0n&&data.bytes*8n/nominal/BigInt(format.channels)>BigInt(codedBits+1))nominal=0n;
    durationSamples=nominal||data.bytes*8n/BigInt(format.channels*4);
    if(imaBits!==undefined)imaWav=Object.freeze({bitsPerCode:imaBits,blockSamples,decodedSamples,byteRate:imaByteRate,factSamples,hasMetadata});
    else adpcmMs=Object.freeze({blockSamples,decodedSamples,byteRate:imaByteRate,factSamples,hasMetadata});
  }
  const info: WavInfo = Object.freeze({ ...format, dataOffset: data.offset, dataBytes: data.bytes, durationSamples,...(imaWav?{imaWav}:{}),...(adpcmMs?{adpcmMs}:{}),...(adpcmYamaha?{adpcmYamaha}:{}),...(tags?{tags:true as const,metadata:true}:{}) });
  const timeBase = Object.freeze({ num: 1n, den: BigInt(info.sampleRate) });
  return Object.freeze({
    info,
    async *packets(startSample = 0n, maxPacketBytes = maxReadBytes): AsyncIterable<MediaPacket> {
      if (!Number.isSafeInteger(maxPacketBytes) || maxPacketBytes < info.blockAlign || maxPacketBytes > maxReadBytes) throw new WavError('resource-limit', 'Invalid WAV packet limit');
      // WAV uses the PCM demuxer's ten-packets/second power-of-two rule.
      // The codec's nominal bit width is four even for extended 2/3/5-bit codes.
      const coded=info.imaWav??info.adpcmMs;
      const desiredBlocks=coded?Math.max(1,Math.floor(info.sampleRate*info.channels/20/info.blockAlign)):1;
      const nativeBytes=coded?info.blockAlign*2**Math.floor(Math.log2(desiredBlocks)):maxPacketBytes;
      const packetBytes = Math.floor(Math.min(maxPacketBytes,nativeBytes) / info.blockAlign) * info.blockAlign;
      if(coded){
        if(startSample<0n)throw new WavError('invalid-data',info.adpcmMs?'Invalid ADPCM MS seek sample':'Invalid IMA WAV seek sample');
        let block=startSample/BigInt(coded.blockSamples),position=block*BigInt(info.blockAlign);
        while(position<info.dataBytes){const length=Number(info.dataBytes-position<BigInt(packetBytes)?info.dataBytes-position:BigInt(packetBytes)),bytes=await readExact(info.dataOffset+position,length);
          let duration=0n;for(let at=0;at<length;at+=info.blockAlign)duration+=BigInt(wavAdpcmBlockSamples(info,Math.min(info.blockAlign,length-at)));
          const pts=block*BigInt(coded.blockSamples);yield {streamIndex:0,data:bytes,pts,dts:pts,duration,timeBase,flags:1};position+=BigInt(length);block+=BigInt(Math.ceil(length/info.blockAlign));
        }return;
      }
      if (startSample < 0n || startSample > info.durationSamples) throw new WavError('invalid-data', 'Seek sample outside WAV data');
      let position = startSample * BigInt(info.blockAlign);
      while (position < info.dataBytes) {
        const length = Number(info.dataBytes - position < BigInt(packetBytes) ? info.dataBytes - position : BigInt(packetBytes));
        const bytes = await readExact(info.dataOffset + position, length);
        const pts = position / BigInt(info.blockAlign);
        yield { streamIndex: 0, data: bytes, pts, dts: pts, duration: BigInt(length / info.blockAlign), timeBase, flags: 1 };
        position += BigInt(length);
      }
    }
  });
}
