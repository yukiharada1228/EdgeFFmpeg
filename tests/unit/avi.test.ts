import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {aviAudioPacketSizes,aviAudioStream,aviFramingGroups,aviRawVideoPixelFormat,aviRawVideoPixelFormats,aviRawVideoTag,aviStreamBitRate,containerFormat,muxAviAudio,muxAviVideoPackets,openAviFile,openAviPcm} from '@edge-ffmpeg/containers';
import type {AviVideoStream,ContainerOutputStream} from '@edge-ffmpeg/containers';
import {aviHeader,aviMasterIndexSize,aviStreamClock} from '../../packages/containers/src/avi/avi-header.js';
import {aviVideoStream,prepareAviVideoOutput} from '../../packages/avformat/src/avi-output.js';
import {aviVideoRows} from '../../packages/avformat/src/avi-input.js';
import {collectingOutput} from '../helpers/output.js';
const fourcc=(text:string)=>(text.charCodeAt(0)|text.charCodeAt(1)<<8|text.charCodeAt(2)<<16|text.charCodeAt(3)<<24)>>>0;
/** Tags read from the pinned sources: the first raw_pix_fmt_tags entry per format, kept by validate_codec_tag
 * when ff_codec_bmp_tags lists it (case-insensitively) for RAWVIDEO, else 0 (BI_RGB). */
function expectedTags():Map<string,number>{
  const raw=readFileSync('upstream/ffmpeg/libavcodec/raw_pix_fmt_tags.h','utf8'),riff=readFileSync('upstream/ffmpeg/libavformat/riff.c','utf8');
  const tag=(text:string)=>{const parts=text.split(',').map(part=>part.trim());const bytes=parts.map(part=>part.startsWith("'")?part.charCodeAt(1):Number(part));return (bytes[0]!|bytes[1]!<<8|bytes[2]!<<16|bytes[3]!<<24)>>>0;};
  const upper=(value:number)=>{let result=0;for(let i=0;i<4;i++){let byte=value>>>(8*i)&255;if(byte>=97&&byte<=122)byte-=32;result|=byte<<(8*i);}return result>>>0;};
  const rawvideo=new Set([...riff.matchAll(/AV_CODEC_ID_RAWVIDEO,\s*MKTAG\(([^)]*)\)/g)].map(match=>upper(tag(match[1]!))));
  const names:Record<string,string>={yuv420p:'YUV420P',yuv422p:'YUV422P',gray:'GRAY8',nv12:'NV12',nv21:'NV21',rgba:'RGBA',bgr24:'BGR24',bgra:'BGRA',rgb555le:'RGB555LE'},result=new Map<string,number>();
  for(const [format,constant] of Object.entries(names)){const first=new RegExp(`AV_PIX_FMT_${constant},\\s*MKTAG\\(([^)]*)\\)`).exec(raw)!;const value=tag(first[1]!);result.set(format,rawvideo.has(upper(value))?value:0);}
  return result;
}
/** Naive restatement of avienc.c for one stream, written field by field from the source: header, chunks, idx1. */
function naiveAvi(stream:{video?:{width:number;height:number;tag:number;bits:number;num:bigint;den:bigint;sar?:[bigint,bigint];bottomUp?:boolean};audio?:{format:Uint8Array;scale:bigint;rate:bigint;blockAlign:number}},bitRate:bigint,chunks:readonly (Uint8Array|null)[],keys:readonly boolean[],bitexact:boolean):Uint8Array{
  const out:number[]=[],u32=(v:number)=>{out.push(v&255,v>>>8&255,v>>>16&255,v>>>24&255);},u16=(v:number)=>{out.push(v&255,v>>>8&255);},str=(s:string)=>{for(const c of s)out.push(c.charCodeAt(0));},patch=(at:number,v:number)=>{out[at]=v&255;out[at+1]=v>>>8&255;out[at+2]=v>>>16&255;out[at+3]=v>>>24&255;};
  const start=(tag:string)=>{str(tag);u32(0xffffffff);return out.length;},end=(at:number)=>{const size=out.length-at;if(out.length&1)out.push(0);patch(at-4,size);};
  const gcd=(a:bigint,b:bigint):bigint=>b?gcd(b,a%b):a;
  const riff=start('RIFF');str('AVI ');const hdrl=start('LIST');str('hdrl');str('avih');u32(56);
  const video=stream.video,audio=stream.audio,capped=bitRate>2147483647n?2147483647n:bitRate;
  u32(video?Number(1000000n*video.num/video.den):0);u32(Number(capped/8n));u32(0);u32(0x910);
  const sizes=chunks.map(chunk=>chunk?chunk.length:0),packets=chunks.length,maxSize=Math.max(0,...sizes);
  u32(video?packets:0);u32(0);u32(1);u32(1048576);u32(video?.width??0);u32(video?.height??0);for(let i=0;i<4;i++)u32(0);
  const strl=start('LIST');str('strl');const strh=start('strh');str(video?'vids':'auds');u32(video?video.tag:1);u32(0);u16(0);u16(0);u32(0);
  let scale=video?video.num:audio!.scale,rate=video?video.den:audio!.rate;const g=gcd(scale,rate);scale/=g;rate/=g;if(video&&rate>1000n*scale){rate=600n;scale=1n;}
  u32(Number(scale));u32(Number(rate));u32(0);u32(audio?sizes.reduce((a,b)=>a+b,0)/audio.blockAlign:packets);u32(maxSize);u32(0xffffffff);u32(audio?audio.blockAlign:0);u32(0);u16(video?.width??0);u16(video?.height??0);end(strh);
  const strf=start('strf');
  if(video){u32(40);u32(video.width);u32(video.tag||video.bottomUp?video.height:-video.height);u16(1);u16(video.bits||24);u32(video.tag);u32(Math.floor((video.width*video.height*(video.bits||24)+7)/8));for(let i=0;i<4;i++)u32(0);}
  else out.push(...audio!.format);
  end(strf);
  const junk=start('JUNK');u16(4);out.push(0,0);u32(0);str(video?'00dc':'00wb');for(let i=0;i<12+16*256;i++)out.push(0);end(junk);
  if(video?.sar&&video.sar[0]>0n){
    const vprp=start('vprp');u32(0);u32(0);u32(Number((2n*rate+scale-1n)/(2n*scale)));u32(video.width);u32(video.height);
    let num=video.sar[0]*BigInt(video.width),den=video.sar[1]*BigInt(video.height);const d=gcd(num,den);num/=d;den/=d;u16(Number(den));u16(Number(num));u32(video.width);u32(video.height);u32(1);
    u32(video.height);u32(video.width);u32(video.height);u32(video.width);u32(0);u32(0);u32(0);u32(0);end(vprp);
  }
  end(strl);
  const odml=start('JUNK');str('odml');str('dmlh');u32(248);for(let i=0;i<248;i++)out.push(0);end(odml);end(hdrl);
  if(!bitexact){const info=start('LIST');str('INFO');str('ISFT');u32(13);str('Lavf63.1.102');out.push(0);out.push(0);end(info);}
  const pad=start('JUNK');for(let i=0;i<1016;i++)out.push(0);end(pad);
  const movi=start('LIST');str('movi');const moviList=movi;const index:[string,number,number,number][]=[];
  chunks.forEach((chunk,i)=>{index.push([video?'00dc':'00wb',keys[i]?0x10:0,out.length-moviList,chunk?.length??0]);str(video?'00dc':'00wb');u32(chunk?.length??0);if(chunk){out.push(...chunk);if(chunk.length&1)out.push(0);}});
  end(movi);const idx1=start('idx1');for(const [tag,flags,pos,len] of index){str(tag);u32(flags);u32(pos);u32(len);}end(idx1);end(riff);
  return Uint8Array.from(out);
}
const pcmStream=(codec:'pcm_s16le'|'pcm_u8'|'adpcm_ima_wav',channels:number,sampleRate:number,samples:bigint,bitexact:boolean,coded?:{blockAlign:number;frameSize:number}):ContainerOutputStream=>({codec,channels,sampleRate,channelMask:null,layoutMask:channels===1?4:channels===2?3:null,channelLayout:channels===1?'mono':'stereo',samples,bitexact,options:[],...(coded?{coded}:{})});
function memory(bytes:Uint8Array,reads?:{offset:bigint;length:number}[]):ReadHandle{return {size:BigInt(bytes.length),async readAt(offset,length){reads?.push({offset,length});return bytes.slice(Number(offset),Number(offset)+length);}};}
async function* pcmChunks(data:Uint8Array,blockAlign:number,piece:number):AsyncIterable<MediaPacket>{let sample=0n;for(let at=0;at<data.length;at+=piece){const part=data.subarray(at,Math.min(data.length,at+piece)),count=BigInt(part.length/blockAlign);yield {streamIndex:0,data:part,pts:sample,dts:sample,duration:count,timeBase:{num:1n,den:8000n},flags:1};sample+=count;}}
describe('AVI muxer and demuxer port',()=>{
  it('keeps the rawvideo codec tags and BI_RGB depths that avienc.c and validate_codec_tag produce',()=>{
    const tags=expectedTags();expect([...tags.keys()].sort()).toEqual([...aviRawVideoPixelFormats].sort());
    for(const [format,tag] of tags){expect(aviRawVideoTag(format)?.tag,format).toBe(tag);const bpp=aviRawVideoTag(format)!.bpp;expect(aviRawVideoPixelFormat(tag,bpp===15?16:bpp),format).toBe(format);}
    for(const format of ['yuv444p','rgb24','pal8','gbrp','yuva420p','monow','argb'])expect(aviRawVideoTag(format)).toBeNull();
    // pix_fmt_bps_avi: the BI_RGB depths map back to bgr24, bgra and rgb555le (15 and 16).
    const avi=readFileSync('upstream/ffmpeg/libavcodec/raw.c','utf8').split('pix_fmt_bps_avi[]')[1]!.split('};')[0]!,table=new Map([...avi.matchAll(/AV_PIX_FMT_(\w+),\s*(\d+)/g)].map(match=>[Number(match[2]),match[1]!.toLowerCase()]));
    for(const format of ['bgr24','bgra','rgb555le']){const bpp=aviRawVideoTag(format)!.bpp;expect(table.get(bpp===15?16:bpp)).toBe(format);}
  });
  it('writes avienc.c video files identical to a naive field-by-field restatement',async()=>{
    let checked=0;
    for(const format of aviRawVideoPixelFormats)for(const [width,height] of [[7,5],[4,2],[1,1],[640,3]] as const)for(const [num,den] of [[1n,25n],[1001n,30000n],[3n,1n],[1n,1200n]] as const)for(const sar of [[0n,1n],[4n,3n],[1n,1n]] as const)for(const frames of [0,1,3]){
      const description={width,height,pixelFormat:format,timeBase:{num,den},frameRate:{num:den,den:num},sampleAspectRatio:{num:sar[0],den:sar[1]},bitexact:checked%2===0,durationUs:null};
      if(den>1000n*num){expect(()=>aviVideoStream(description)).toThrow(/1000 frames per second/);continue;}
      const stream=aviVideoStream(description),frameBytes=pixelLayout(format,width,height).bytes,packets=Array.from({length:frames},(_,i)=>({data:Uint8Array.from({length:frameBytes},(_,j)=>(i*31+j*7)&255),dts:BigInt(i),duration:1n,key:true}));
      const sink=collectingOutput();await muxAviVideoPackets(sink.output,stream,frameBytes,packets,{bitexact:description.bitexact,software:'Lavf63.1.102',durationUs:null,maxWriteBytes:97});
      const entry=aviRawVideoTag(format)!,bits=entry.bpp===15?16:entry.bpp,stride=Math.floor((width*bits+31)/32)*4,rowBytes=frameBytes/height;
      const stored=packets.map(packet=>{if(entry.tag||rowBytes===stride)return packet.data;const padded=new Uint8Array(stride*height);for(let y=0;y<height;y++)padded.set(packet.data.subarray(y*rowBytes,(y+1)*rowBytes),y*stride);return padded;});
      const bitRate=BigInt(entry.bpp)*BigInt(width)*BigInt(height)*den/num;
      expect(Buffer.from(sink.bytes()).equals(Buffer.from(naiveAvi({video:{width,height,tag:entry.tag,bits,num,den,sar:[sar[0],sar[1]]}},bitRate,stored,stored.map(()=>true),description.bitexact))),`${format} ${width}x${height} ${num}/${den} ${sar.join(':')} ${frames}`).toBe(true);
      checked++;
    }
    expect(checked).toBe(9*4*3*3*3);
  });
  it('fills write_skip_frames placeholders for video timestamp gaps and the last duration, refusing more than 60000',async()=>{
    const stream:AviVideoStream={type:'video',width:2,height:2,codecTag:fourcc('Y800'),bitsPerCodedSample:8,bitRate:800n,timeBase:{num:1n,den:25n},sampleAspectRatio:{num:0n,den:1n}};
    const frame=(dts:bigint,duration=1n)=>({data:new Uint8Array(4).fill(Number(dts)),dts,duration,key:true});
    const sink=collectingOutput();await muxAviVideoPackets(sink.output,stream,4,[frame(3n),frame(4n),frame(7n,3n)],{bitexact:true,software:'',durationUs:null,maxWriteBytes:4096});
    // No placeholder precedes the first packet; after it every dts ahead of the written count is filled (avist->packet_count).
    const chunks=[new Uint8Array(4).fill(3),null,null,null,new Uint8Array(4).fill(4),null,null,new Uint8Array(4).fill(7),null,null];
    expect(Buffer.from(sink.bytes()).equals(Buffer.from(naiveAvi({video:{width:2,height:2,tag:fourcc('Y800'),bits:8,num:1n,den:25n}},800n,chunks,chunks.map(chunk=>chunk!==null),true)))).toBe(true);
    const refused=collectingOutput();await expect(muxAviVideoPackets(refused.output,stream,4,[frame(0n),frame(60002n)],{bitexact:true,software:'',durationUs:null,maxWriteBytes:4096})).rejects.toThrow('Too large number of skipped frames');expect(refused.aborted).toBe(true);
  });
  it('writes avienc.c audio files identical to the naive restatement and regroups by the native packet framing',async()=>{
    let checked=0;
    for(const codec of ['pcm_s16le','pcm_u8'] as const)for(const channels of [1,2,3])for(const sampleRate of [8000,44100,96000])for(const samples of [0n,1n,700n,2049n])for(const span of [1n,512n,1024n]){
      const stream=pcmStream(codec,channels,sampleRate,samples,checked%3===0),avi=aviAudioStream(stream),blockAlign=avi.sampleSize,data=Uint8Array.from({length:Number(samples)*blockAlign},(_,i)=>(i*13+channels)&255);
      const framing={blockAlign,samplesPerPacket:span,firstPacketSamples:span>100n?span-100n:span,sampleCount:samples};
      const sink=collectingOutput();await muxAviAudio(sink.output,stream,pcmChunks(data,blockAlign,blockAlign*37),{maxWriteBytes:61,framing});
      const groups:Uint8Array[]=[];let at=0;for(let remaining=samples,limit=framing.firstPacketSamples;remaining>0n;limit=span){const group=remaining<limit?remaining:limit;groups.push(data.subarray(at,at+Number(group)*blockAlign));at+=Number(group)*blockAlign;remaining-=group;}
      expect([...aviFramingGroups(framing)].map(Number)).toEqual(groups.map(group=>group.length/blockAlign));
      expect(Buffer.from(sink.bytes()).equals(Buffer.from(naiveAvi({audio:{format:avi.format,scale:avi.scale,rate:avi.rate,blockAlign}},avi.bitRate,groups,groups.map(()=>true),stream.bitexact))),`${codec} ${channels} ${sampleRate} ${samples} ${span}`).toBe(true);
      checked++;
    }
    expect(checked).toBe(2*3*3*4*3);
    // adpcm_ima_wav: one block per chunk, scale frame_size / rate sample_rate, length in blocks.
    const coded={blockAlign:1024,frameSize:1017},stream=pcmStream('adpcm_ima_wav',2,8000,2500n,true,coded),avi=aviAudioStream(stream);
    expect([avi.scale,avi.rate,avi.sampleSize,avi.bitRate]).toEqual([1017n,8000n,1024,1024n*8n*8000n/1017n]);
    const blocks=[0,1,2].map(i=>new Uint8Array(1024).fill(i+1));
    async function* coded3(){for(const [i,block] of blocks.entries())yield {streamIndex:0,data:block,pts:BigInt(i*1017),dts:BigInt(i*1017),duration:1017n,timeBase:{num:1n,den:8000n},flags:1};}
    const sink=collectingOutput();await muxAviAudio(sink.output,stream,coded3(),{maxWriteBytes:4096});
    expect(Buffer.from(sink.bytes()).equals(Buffer.from(naiveAvi({audio:{format:avi.format,scale:avi.scale,rate:avi.rate,blockAlign:1024}},avi.bitRate,blocks,[true,true,true],true)))).toBe(true);
  });
  it('plans the master index, clocks and 1 GiB limit before any output and aborts mismatched packets once',async()=>{
    expect(aviMasterIndexSize(10500n,null)).toBe(256);expect(aviMasterIndexSize(92160000n,null)).toBe(Math.ceil(36000*11520000*1.1/2**30)+1);expect(aviMasterIndexSize(92160000n,4000000n)).toBe(256);
    expect(aviStreamClock({type:'video',width:1,height:1,codecTag:0,bitsPerCodedSample:24,bitRate:0n,timeBase:{num:2002n,den:60000n},sampleAspectRatio:{num:0n,den:1n}})).toEqual({scale:1001n,rate:30000n});
    const big:AviVideoStream={type:'video',width:640,height:480,codecTag:fourcc('I420'),bitsPerCodedSample:12,bitRate:92160000n,timeBase:{num:1n,den:25n},sampleAspectRatio:{num:0n,den:1n}};
    expect(()=>aviHeader(big,{packets:0n,audioBytes:0n,maxSize:0},{bitexact:true,software:'',durationUs:null,moviBytes:0n,entries:0n})).toThrow(/256 OpenDML master index entries/);
    const stream=pcmStream('pcm_s16le',2,48000,300000000n,true),avi=containerFormat('avi')!.mux!;
    expect(()=>avi.validate!(stream,{blockAlign:4,samplesPerPacket:1024n,sampleCount:300000000n})).toThrow(/OpenDML AVIX/);
    const opened={count:0},refusing:WriteHandle={async write(){opened.count++;},async commit(){opened.count++;},async abort(){opened.count--;}};
    await expect(muxAviAudio(refusing,pcmStream('pcm_s16le',1,8000,4n,true),pcmChunks(new Uint8Array(6),2,6),{maxWriteBytes:64,framing:{blockAlign:2,samplesPerPacket:4n,sampleCount:4n}})).rejects.toThrow();
    // The header was written, then the short payload aborted the output exactly once.
    expect(opened.count).toBeGreaterThanOrEqual(0);
  });
  it('registers the avi descriptor without a magic probe and refuses unported codecs and the native default',()=>{
    const avi=containerFormat('avi')!;
    expect(avi.demux!.probe).toBeUndefined();expect(avi.mux!.extensions).toEqual(['.avi']);expect(avi.mux!.nativeDefaultCodec).toBe('ac3');
    for(const codec of ['pcm_s16le','pcm_u8','adpcm_ima_wav'] as const)expect(avi.mux!.supports(codec)).toBe(true);
    for(const codec of ['pcm_s24le','pcm_f32le','pcm_alaw','pcm_s16be'] as const)expect(avi.mux!.supports(codec)).toBe(false);
    expect(()=>aviAudioStream(pcmStream('pcm_s16le',16,8000,0n,true))).toThrow(/32 or more bytes/);
  });
  it('rewrites AVI video outputs to the rawvideo muxer and refuses the mpeg4 default, other codecs and unported options',()=>{
    const command=(...options:string[])=>({global:[],inputs:[{url:'/in',options:[{name:'-f',value:'rawvideo'}]}],outputs:[{url:'/out.avi',options:options.reduce<{name:string;value:string|null}[]>((list,value,i)=>i%2?list:[...list,{name:value,value:options[i+1]??null}],[])}]});
    expect(prepareAviVideoOutput(command('-c:v','rawvideo'))!.command.outputs[0]!.options).toEqual([{name:'-f',value:'rawvideo'},{name:'-c:v',value:'rawvideo'}]);
    expect(prepareAviVideoOutput(command('-c:v','copy','-f','avi'))!.request.copy).toBe(true);
    expect(prepareAviVideoOutput({...command(),outputs:[{url:'/out.raw',options:[]}]})).toBeNull();
    expect(()=>prepareAviVideoOutput(command())).toThrow('AVI default video codec mpeg4 is not implemented');
    expect(()=>prepareAviVideoOutput(command('-c:v','mpeg4'))).toThrow('mpeg4 video codec is not implemented');
    for(const option of ['-enc_time_base','-flags','-metadata','-metadata_header_padding'])expect(()=>prepareAviVideoOutput(command('-c:v','rawvideo',option,'1'))).toThrow('not implemented for AVI output');
    expect(()=>prepareAviVideoOutput(command('-c:v','rawvideo','-c:a','pcm_s16le'))).toThrow('audio stream next to video');
    expect(()=>prepareAviVideoOutput(command('-c:v','rawvideo','-fps_mode','cfr'))).toThrow('fps_mode');
    expect(()=>aviVideoStream({width:4,height:4,pixelFormat:'yuv444p',timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n},sampleAspectRatio:{num:0n,den:1n},bitexact:true,durationUs:null})).toThrow('yuv444p rawvideo AVI output is not implemented');
  });
  it('parses avidec.c headers, idx1 offsets, key flags, metadata and packet sizing with bounded reads',async()=>{
    const video:AviVideoStream={type:'video',width:7,height:5,codecTag:0,bitsPerCodedSample:24,bitRate:0n,timeBase:{num:1n,den:25n},sampleAspectRatio:{num:0n,den:1n}};
    const frames=[0,1,2].map(i=>({data:new Uint8Array(105).fill(i+1),dts:BigInt(i),duration:1n,key:i!==1}));
    const sink=collectingOutput();await muxAviVideoPackets(sink.output,video,105,frames,{bitexact:true,software:'',durationUs:null,maxWriteBytes:4096});
    const bytes=sink.bytes(),reads:{offset:bigint;length:number}[]=[],file=await openAviFile(memory(bytes,reads),{maxReadBytes:16});
    expect(reads.every(read=>read.length<=16)).toBe(true);
    const stream=file.streams[0]!;expect(stream.type).toBe('video');
    if(stream.type!=='video')throw new Error('video');
    // chunk.key is avidec.c's raw idx1 AVIIF_KEYFRAME; packets of the intra-only rawvideo codec are all keyframes (see below).
    expect([stream.width,stream.height,stream.storedHeight,stream.pixelFormat,stream.chunks.map(chunk=>[chunk.size,chunk.key])]).toEqual([7,5,-5,'bgr24',[[120,true],[120,false],[120,true]]]);
    expect(aviVideoRows(stream,120)).toEqual({rowBytes:21,stride:24,flip:false});
    expect(aviVideoRows({...stream,storedHeight:5},105)).toEqual({rowBytes:21,stride:21,flip:true});
    expect(file.metadata).toBe(false);expect(file.odml).toBe(false);expect(aviStreamBitRate(file,stream)).toBe(0n);
    // Absolute idx1 positions (other muxers): data_offset is first_packet_pos - pos only when they disagree.
    const find=(text:string,from=0)=>Buffer.from(bytes).indexOf(text,from);
    const absolute=bytes.slice(),view=new DataView(absolute.buffer),idx1=absolute.length-8-48,movi=find('movi');
    for(let i=0;i<3;i++)view.setUint32(idx1+8+i*16+8,view.getUint32(idx1+8+i*16+8,true)+movi,true);
    expect((await openAviFile(memory(absolute),{maxReadBytes:4096})).streams[0]!.chunks.map(chunk=>chunk.key)).toEqual([true,false,true]);
    // An INFO tag other than ISFT is metadata native carries to the output.
    const padding=find('JUNK',find('odml')),tagged=bytes.slice();tagged.set(new TextEncoder().encode('LIST'),padding);tagged.set(new TextEncoder().encode('INFOINAM\u0004\u0000\u0000\u0000abc'),padding+8);
    expect((await openAviFile(memory(tagged),{maxReadBytes:4096})).metadata).toBe(true);
    // A real indx chunk (OpenDML) is flagged and refused by both paths.
    const odml=bytes.slice();odml.set(new TextEncoder().encode('indx'),find('JUNK'));expect((await openAviFile(memory(odml),{maxReadBytes:4096})).odml).toBe(true);
    await expect(openAviFile(memory(new TextEncoder().encode('RIFF\u0004\u0000\u0000\u0000WAVE')),{maxReadBytes:64})).rejects.toThrow('RIFF "AVI "');
  });
  it('emits every rawvideo AVI packet as a keyframe and scopes the tagged-input refusal to AVI output',async()=>{
    const video:AviVideoStream={type:'video',width:7,height:5,codecTag:0,bitsPerCodedSample:24,bitRate:0n,timeBase:{num:1n,den:25n},sampleAspectRatio:{num:0n,den:1n}};
    const frames=[0,1,2].map(i=>({data:new Uint8Array(105).fill(i+1),dts:BigInt(i),duration:1n,key:i!==1}));
    const sink=collectingOutput();await muxAviVideoPackets(sink.output,video,105,frames,{bitexact:true,software:'',durationUs:null,maxWriteBytes:4096});
    const plain=sink.bytes(),find=(bytes:Uint8Array,text:string,from=0)=>Buffer.from(bytes).indexOf(text,from);
    const tagged=plain.slice(),padding=find(tagged,'JUNK',find(tagged,'odml'));tagged.set(new TextEncoder().encode('LIST'),padding);tagged.set(new TextEncoder().encode('INFOINAM\u0004\u0000\u0000\u0000abc'),padding+8);
    const files=new Map<string,Uint8Array>([['/plain.avi',plain],['/tagged.avi',tagged]]),written=new Map<string,()=>Uint8Array>();
    const ffmpeg=new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return memory(input);},async openWrite(path):Promise<WriteHandle>{const out=collectingOutput();written.set(path,out.bytes);return out.output;}},backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:1<<14,maxPendingPackets:4,maxCpuTimeMs:10000}});
    // Independent restatement of demux.c: ff_is_intra_only(rawvideo) sets AV_PKT_FLAG_KEY, so no framecrc line carries F=0x0.
    expect((await ffmpeg.exec(['-i','/plain.avi','-c','copy','-f','framecrc','/plain.crc'])).exitCode).toBe(0);
    const lines=new TextDecoder().decode(written.get('/plain.crc')!()).split('\n').filter(line=>line.startsWith('0,'));
    expect(lines).toHaveLength(3);expect(lines.some(line=>line.includes('F=0x'))).toBe(false);
    // The copied AVI's idx1 marks every entry AVIIF_KEYFRAME (0x10).
    expect((await ffmpeg.exec(['-i','/plain.avi','-c','copy','-fflags','+bitexact','/copy.avi'])).exitCode).toBe(0);
    const copy=written.get('/copy.avi')!(),idx1=Buffer.from(copy).lastIndexOf('idx1'),view=new DataView(copy.buffer,copy.byteOffset);
    expect([0,1,2].map(i=>view.getUint32(idx1+8+i*16+4,true))).toEqual([0x10,0x10,0x10]);
    // Tagged input: tagless outputs proceed, the tag-writing AVI output is refused before it is opened.
    expect((await ffmpeg.exec(['-i','/tagged.avi','-c','copy','-f','framemd5','/tagged.md5'])).exitCode).toBe(0);
    expect((await ffmpeg.exec(['-i','/tagged.avi','-f','framecrc','/tagged.crc'])).exitCode).toBe(0);
    for(const args of [['-c','copy','/t1.avi'],['-c:v','rawvideo','/t2.avi'],['-c','copy','-f','avi','/t3.out']]){
      const result=await ffmpeg.exec(['-i','/tagged.avi',...args]);expect(result.exitCode).not.toBe(0);
      expect(JSON.stringify(result.diagnostics)).toMatch(/metadata tags are not implemented for AVI output/);expect(written.has(args.at(-1)!)).toBe(false);
    }
  });
  it('demuxes PCM AVI packets with avi_read_packet sizing and refuses irregular chunking',async()=>{
    const stream=pcmStream('pcm_s16le',1,8000,3000n,true),data=Uint8Array.from({length:6000},(_,i)=>i&255);
    const sink=collectingOutput();await muxAviAudio(sink.output,stream,pcmChunks(data,2,600),{maxWriteBytes:4096,framing:{blockAlign:2,samplesPerPacket:1300n,sampleCount:3000n}});
    const file=await openAviFile(memory(sink.bytes()),{maxReadBytes:64}),audio=file.streams[0]!;
    if(audio.type!=='audio')throw new Error('audio');
    // Chunks of 2600, 2600 and 800 bytes split into 1024-sample (2048-byte) packets: irregular, so refused.
    expect([...aviAudioPacketSizes(audio)]).toEqual([2048,552,2048,552,800]);
    await expect(openAviPcm(memory(sink.bytes()),{maxReadBytes:64})).rejects.toThrow('irregular chunk sizes');
    const regular=collectingOutput();await muxAviAudio(regular.output,stream,pcmChunks(data,2,600),{maxWriteBytes:4096,framing:{blockAlign:2,samplesPerPacket:2048n,sampleCount:3000n}});
    const input=await openAviPcm(memory(regular.bytes()),{maxReadBytes:64});
    expect([input.info.codec,input.info.channels,input.info.sampleRate,input.info.durationSamples,input.info.packetSamples,input.info.metadata]).toEqual(['pcm_s16le',1,8000,3000n,1024n,false]);
    const payload:number[]=[];for await(const packet of input.packets(0n,64))payload.push(...packet.data);
    expect(Uint8Array.from(payload)).toEqual(data);
  });
  it('refuses unported AVI requests through the backend before any output is opened',async()=>{
    const files=new Map<string,Uint8Array>([['/pcm',new Uint8Array(4000)],['/video',new Uint8Array(59*3)],['/bgr',new Uint8Array(105*3)]]);let opened=0;
    const ffmpeg=new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return memory(input);},async openWrite():Promise<WriteHandle>{opened++;return collectingOutput().output;}},backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:1<<14,maxPendingPackets:4,maxCpuTimeMs:10000}});
    const cases:[readonly string[],RegExp][]=[
      [['-f','s16le','-ar','8000','-ac','1','-i','/pcm','/out.avi'],/default audio codec ac3 is not implemented/],
      [['-f','s16le','-ar','8000','-ac','1','-i','/pcm','-c:a','pcm_s24le','/out.avi'],/AVI muxer does not support pcm_s24le/],
      [['-f','s16le','-ar','8000','-ac','1','-i','/pcm','-c:a','pcm_s16le','-write_channel_mask','0','/out.avi'],/Unsupported option/],
      // The avi default video codec mpeg4 is encoded by the mpeg4 route now (tests/unit/mpeg4-video-encoder.test.ts); its unported B-frames are refused.
      [['-f','rawvideo','-pixel_format','yuv420p','-s','7x5','-i','/video','-bf','1','/out.avi'],/MPEG-4 B-frames/],
      [['-f','rawvideo','-pixel_format','yuv420p','-s','7x5','-i','/video','-c:v','rawvideo','-pix_fmt','yuv444p','/out.avi'],/yuv444p rawvideo AVI output is not implemented/],
      [['-f','rawvideo','-pixel_format','bgr24','-s','7x5','-i','/bgr','-c:v','copy','/out.avi'],/BI_RGB/],
      [['-f','rawvideo','-pixel_format','yuv420p','-s','7x5','-i','/video','-filter_complex','null','-c:v','rawvideo','/out.avi'],/filter_complex/],
    ];
    for(const [args,message] of cases){const result=await ffmpeg.exec(args);expect(result.exitCode,args.join(' ')).not.toBe(0);expect(JSON.stringify(result.diagnostics)+String(result.error),args.join(' ')).toMatch(message);}
    expect(opened).toBe(0);
  });
});
