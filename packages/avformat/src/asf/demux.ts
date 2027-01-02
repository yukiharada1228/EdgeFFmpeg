// SPDX-License-Identifier: LGPL-2.1-or-later
// The libavformat/demux.c layer over the asf demuxer for the scoped codecs (pinned FFmpeg 946fcce0): wrap_timestamp,
// compute_pkt_fields, avformat_find_stream_info (packet buffering, ff_rfps_add_frame/ff_rfps_calculate with the FMA
// contractions of the darwin-arm64 reference object code) and estimate_timings. See NOTICE-ASF.
import {openAsf,asfAudioFrameDuration,asfBitsPerSample,AsfError} from '@edge-ffmpeg/containers';
import type {AsfInput,AsfStreamHeader,AsfRawPacket,AsfPacketReader,AsfAudioCodec} from '@edge-ffmpeg/containers';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {reduceBoundedRational,rescaleQRounding,rescaleRounding,AV_ROUND_DOWN,AV_ROUND_NEAR_INF,AV_ROUND_PASS_MINMAX} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
export interface AsfFraction {readonly num:number;readonly den:number}
export interface AsfDemuxStream {
  readonly header:AsfStreamHeader;
  readonly index:number;
  /** st->r_frame_rate and st->avg_frame_rate after avformat_find_stream_info (0/0 when unset). */
  readonly rFrameRate:AsfFraction;
  readonly avgFrameRate:AsfFraction;
  /** st->start_time and st->duration in 1/1000 units, null for AV_NOPTS_VALUE. */
  readonly startTime:bigint|null;
  readonly duration:bigint|null;
  readonly bitRate:bigint;
  readonly bitsPerCodedSample:number;
  /** AVSTREAM_EVENT_FLAG_NEW_PACKETS: a packet of this stream was read by avformat_find_stream_info. */
  readonly newPackets:boolean;
  readonly codecInfoFrames:number;
}
export interface AsfDemuxPacket {readonly streamIndex:number;readonly data:Uint8Array;readonly pts:bigint|null;readonly dts:bigint|null;readonly duration:bigint;readonly key:boolean;readonly pos:bigint}
export interface AsfDemuxOptions {readonly maxReadBytes:number;readonly maxHeaderBytes:number;readonly maxPacketBytes:number;readonly maxBufferedBytes:number;readonly signal?:AbortSignal;
  /** The rfps error accumulations fused as in the darwin-arm64 reference object code (default), or as separate IEEE operations. */
  readonly fusedRfps?:boolean}
export interface AsfDemux {
  readonly input:AsfInput;
  readonly streams:readonly AsfDemuxStream[];
  /** ic->start_time and ic->duration in AV_TIME_BASE units, null for AV_NOPTS_VALUE. */
  readonly startTime:bigint|null;
  readonly duration:bigint|null;
  readonly bitRate:bigint;
  /** Packets as av_read_frame returns them: the find_stream_info buffer first, then fresh reads. */
  next():Promise<AsfDemuxPacket|null>;
  /** AVStream.discard = AVDISCARD_ALL for streams no output uses (ffmpeg sets it after find_stream_info). */
  discard(streamIndex:number):void;
}
const NOPTS=null,INT64_MAX=(1n<<63n)-1n,RELATIVE_TS_BASE=INT64_MAX-(1n<<48n),MAX_STD_TIMEBASES=30*12+30+3+6,AV_TIME_BASE=1000000n;
const TB={num:1n,den:1000n},US={num:1n,den:AV_TIME_BASE};
const isRelative=(ts:bigint)=>ts>RELATIVE_TS_BASE-(1n<<48n);
function stdFramerate(i:number):number{
  if(i<30*12)return (i+1)*1001;
  i-=30*12;if(i<30)return (i+31)*1001*12;
  i-=30;if(i<3)return [80,120,240][i]!*1001*12;
  i-=3;return [24,30,60,12,15,48][i]!*1000*12;
}
/** llrint under the default round-to-nearest-even mode. */
function rint(x:number):number{const f=Math.floor(x),d=x-f;return d<0.5?f:d>0.5?f+1:f%2===0?f:f+1;}
type Fma=(a:number,b:number,c:number)=>number;
const fused:Fma=(a,b,c)=>fusedMultiplyAdd(a,b,c,53),separate:Fma=(a,b,c)=>a*b+c;
function gcd(a:bigint,b:bigint):bigint{a=a<0n?-a:a;b=b<0n?-b:b;while(b){[a,b]=[b,a%b];}return a;}
interface Info {fpsFirstDts:bigint|null;fpsFirstDtsIdx:number;fpsLastDts:bigint|null;fpsLastDtsIdx:number;codecInfoDuration:bigint;codecInfoDurationFields:bigint;lastDts:bigint|null;durationCount:number;rfpsDurationSum:bigint;durationGcd:bigint;durationError:Float64Array|null}
interface State {header:AsfStreamHeader;index:number;firstDts:bigint|null;curDts:bigint;startTime:bigint|null;duration:bigint|null;rFrameRate:{num:number;den:number};avgFrameRate:{num:number;den:number};codecInfoFrames:number;newPackets:boolean;info:Info;bitRate:bigint;bitsPerCodedSample:number}
/** Index into duration_error[j][k][i]. */
const de=(j:number,k:number,i:number)=>(j*2+k)*MAX_STD_TIMEBASES+i;
function rfpsAddFrame(st:State,ts:bigint|null,fma:Fma):void{
  const info=st.info,last=info.lastDts;
  if(ts!==NOPTS&&last!==NOPTS&&ts>last&&ts-last<INT64_MAX){
    const dts=Number(isRelative(ts)?ts-RELATIVE_TS_BASE:ts)*(1/1000),duration=ts-last;
    const err=info.durationError??=new Float64Array(4*MAX_STD_TIMEBASES);
    for(let i=0;i<MAX_STD_TIMEBASES;i++){
      if(err[de(0,1,i)]!<1e10){
        const sdts=dts*stdFramerate(i)/(1001*12);
        for(let j=0;j<2;j++){
          const ticks=rint(j?sdts+0.5:sdts),error=j?sdts-ticks+0.5:sdts-ticks;
          err[de(j,0,i)]=err[de(j,0,i)]!+error;
          err[de(j,1,i)]=fma(error,error,err[de(j,1,i)]!);
        }
      }
    }
    if(info.rfpsDurationSum<=INT64_MAX-duration){info.durationCount++;info.rfpsDurationSum+=duration;}
    if(info.durationCount%10===0){
      const n=info.durationCount;
      for(let i=0;i<MAX_STD_TIMEBASES;i++)if(err[de(0,1,i)]!<1e10){
        const a0=err[de(0,0,i)]!/n,error0=fma(-a0,a0,err[de(0,1,i)]!/n),a1=err[de(1,0,i)]!/n,error1=fma(-a1,a1,err[de(1,1,i)]!/n);
        if(error0>0.04&&error1>0.04){err[de(0,1,i)]=2e10;err[de(1,1,i)]=2e10;}
      }
    }
    if(info.durationCount>3&&isRelative(ts)===isRelative(last))info.durationGcd=gcd(info.durationGcd,duration);
  }
  if(ts!==NOPTS)info.lastDts=ts;
}
const q2d=(r:{num:number;den:number})=>r.num/r.den;
/** ff_rfps_calculate for one video stream (tb_unreliable is true for a 1/1000 time base). */
function rfpsCalculate(st:State,fma:Fma):void{
  const info=st.info,tb=1/1000;
  if(info.durationCount>15&&info.durationGcd>2n&&!st.rFrameRate.num&&info.durationGcd<INT64_MAX){
    const r=reduceBoundedRational(1000n,info.durationGcd);st.rFrameRate={num:Number(r.num),den:Number(r.den)};
  }
  if(info.durationCount>1&&!st.rFrameRate.num){
    let num=0,bestError=0.01;
    const ref=st.rFrameRate.num?st.rFrameRate:{num:1000,den:1};
    for(let j=0;j<MAX_STD_TIMEBASES;j++){
      if(info.codecInfoDuration&&Number(info.codecInfoDuration)*tb<(1001*11.5)/stdFramerate(j))continue;
      if(!info.codecInfoDuration&&stdFramerate(j)<1001*12)continue;
      if(tb*Number(info.rfpsDurationSum)/info.durationCount<(1001*12.0*0.8)/stdFramerate(j))continue;
      for(let k=0;k<2;k++){
        const n=info.durationCount,err=info.durationError!,a=err[de(k,0,j)]!/n,error=fma(-a,a,err[de(k,1,j)]!/n);
        if(error<bestError&&bestError>0.000000001){bestError=error;num=stdFramerate(j);}
      }
    }
    if(num&&(!ref.num||num/(12*1001)<1.01*q2d(ref))){const r=reduceBoundedRational(BigInt(num),12n*1001n);st.rFrameRate={num:Number(r.num),den:Number(r.den)};}
  }
  if(!st.avgFrameRate.num&&st.rFrameRate.num&&info.rfpsDurationSum&&info.codecInfoDuration<=0n&&info.durationCount>2
    &&Math.abs(1.0/(q2d(st.rFrameRate)*tb)-Number(info.rfpsDurationSum)/info.durationCount)<=1.0)st.avgFrameRate=st.rFrameRate;
  info.durationError=null;info.lastDts=NOPTS;info.durationCount=0;info.rfpsDurationSum=0n;
}
/** Open the input, run the avformat_find_stream_info emulation and return the av_read_frame stream. */
export async function openAsfDemux(source:ReadHandle,options:AsfDemuxOptions):Promise<AsfDemux>{
  const input=await openAsf(source,{maxReadBytes:options.maxReadBytes,maxHeaderBytes:options.maxHeaderBytes,maxPacketBytes:options.maxPacketBytes,...(options.signal?{signal:options.signal}:{})});
  // avformat_find_stream_info opens each decoder; a stream whose decoder refuses to open (or lacks channels or a size)
  // never has codec parameters, which changes how many packets are probed. Those streams are refused instead.
  for(const h of input.header.streams){
    if(h.type==='video'){if(h.width<=0||h.height<=0)throw new AsfError('unsupported','ASF video streams without dimensions are not implemented');continue;}
    if(h.channels<=0)throw new AsfError('unsupported','ASF audio streams without channels are not implemented');
    const wma=h.codec==='wmav1'||h.codec==='wmav2';
    if(wma&&(h.blockAlign<=0||h.bitRate<=0n||h.sampleRate>50000||h.channels>2||Number(h.bitRate)/(h.channels*h.sampleRate)*2048/8>=1<<20))throw new AsfError('unsupported','ASF WMA streams the native decoder cannot open (block_align, bit rate, sample rate or channels) are not implemented');
    if(h.codec==='adpcm_ms'&&h.channels>6)throw new AsfError('unsupported','ASF ADPCM MS streams with more than 6 channels are not implemented');
  }
  const header=input.header,reader:AsfPacketReader=input.packets(),fma=(options.fusedRfps??true)?fused:separate;
  const states:State[]=header.streams.map((h,index)=>({header:h,index,firstDts:NOPTS,curDts:RELATIVE_TS_BASE,startTime:NOPTS,duration:h.duration,rFrameRate:{num:0,den:0},avgFrameRate:{num:0,den:0},codecInfoFrames:0,newPackets:false,
    info:{fpsFirstDts:NOPTS,fpsFirstDtsIdx:0,fpsLastDts:NOPTS,fpsLastDtsIdx:0,codecInfoDuration:0n,codecInfoDurationFields:0n,lastDts:NOPTS,durationCount:0,rfpsDurationSum:0n,durationGcd:0n,durationError:null},
    bitRate:h.bitRate,bitsPerCodedSample:h.bitsPerCodedSample}));
  // update_wrap_reference: the first timestamp read sets every stream's reference (no programs).
  let wrapReference:bigint|null=null,wrapAdd=true;
  const wrap=(ts:bigint|null):bigint|null=>{
    if(ts===NOPTS||wrapReference===null)return ts;
    if(wrapAdd&&ts<wrapReference)return ts+(1n<<32n);
    if(!wrapAdd&&ts>=wrapReference)return ts-(1n<<32n);
    return ts;
  };
  const frameDuration=(st:State,size:number):{num:number;den:number}|null=>{
    const h=st.header;
    if(h.type==='video')return st.rFrameRate.num?{num:st.rFrameRate.den,den:st.rFrameRate.num}:null;
    const frame=asfAudioFrameDuration({codec:h.codec as AsfAudioCodec,sampleRate:h.sampleRate,channels:h.channels,blockAlign:h.blockAlign,bitRate:h.bitRate,frameSize:0},size);
    return frame<=0||h.sampleRate<=0?null:{num:frame,den:h.sampleRate};
  };
  /** ff_read_packet (update_timestamps) and read_frame_internal's compute_pkt_fields for a parser-less stream with no decode delay. */
  const readFrame=async():Promise<AsfDemuxPacket|null>=>{
    const raw:AsfRawPacket|null=await reader.next();
    if(!raw)return null;
    const st=states[raw.streamIndex]!;
    if(wrapReference===null){
      const first=raw.dts??raw.pts;
      if(first!==NOPTS){const ref=BigInt.asIntN(64,first&0xffffffffn);wrapReference=ref-60000n;wrapAdd=ref<(1n<<32n)-(1n<<29n)||ref<(1n<<32n)-60000n;}
    }
    let dts=wrap(raw.dts),pts=wrap(raw.pts);
    st.newPackets=true;
    let duration=0n;
    const fd=frameDuration(st,raw.data.length);
    if(fd)duration=rescaleRounding(1n,BigInt(fd.num)*TB.den,BigInt(fd.den)*TB.num,AV_ROUND_DOWN);
    // Not presentation-delayed: PTS and DTS are the same. ASF packets always carry a DTS here, so cur_dts only matters
    // for update_initial_timestamps: it stays RELATIVE_TS_BASE until the first timestamp, and a first timestamp below
    // INT_MIN makes cur_dts absolute (av_add_stable) so first_dts and start_time are never set for the stream.
    if(pts===NOPTS)pts=dts;
    if(pts!==NOPTS){
      if(st.firstDts===NOPTS&&st.curDts===RELATIVE_TS_BASE){
        if(pts>=-2147483648n&&!isRelative(pts)){st.firstDts=pts;if(st.startTime===NOPTS)st.startTime=pts;}
        else st.curDts=pts;
      }
      dts=pts;
    }
    const key=raw.key||st.header.type==='audio';
    return {streamIndex:raw.streamIndex,data:raw.data,pts,dts,duration,key,pos:raw.pos};
  };
  // avformat_find_stream_info
  const buffer:AsfDemuxPacket[]=[];let bufferedBytes=0,readSize=0n;
  const probesize=5000000n,limit=5n*AV_TIME_BASE;
  for(;;){
    options.signal?.throwIfAborted();
    let allFound=true;
    for(const st of states){
      const video=st.header.type==='video';
      if(video&&!(st.rFrameRate.num&&st.avgFrameRate.num)&&st.info.durationCount<40){allFound=false;break;}
      if(st.firstDts===NOPTS&&st.codecInfoFrames<50){allFound=false;break;}
    }
    if(allFound)break;
    if(readSize>=probesize)break;
    const pkt=await readFrame();
    if(!pkt)break;
    buffer.push(pkt);bufferedBytes+=pkt.data.length;
    if(bufferedBytes>options.maxBufferedBytes)throw new AsfError('resource-limit','ASF stream probing buffer exceeds the memory budget');
    const st=states[pkt.streamIndex]!,info=st.info;
    readSize+=BigInt(pkt.data.length);
    if(pkt.dts!==NOPTS&&st.codecInfoFrames>1){
      if(info.fpsLastDts!==NOPTS&&info.fpsLastDts>=pkt.dts){info.fpsFirstDts=NOPTS;info.fpsLastDts=NOPTS;}
      if(info.fpsLastDts!==NOPTS&&info.fpsLastDtsIdx>info.fpsFirstDtsIdx&&BigInt.asUintN(64,pkt.dts-info.fpsLastDts)/1000n>BigInt.asUintN(64,info.fpsLastDts-info.fpsFirstDts!)/BigInt(info.fpsLastDtsIdx-info.fpsFirstDtsIdx)){info.fpsFirstDts=NOPTS;info.fpsLastDts=NOPTS;}
      if(info.fpsFirstDts===NOPTS){info.fpsFirstDts=pkt.dts;info.fpsFirstDtsIdx=st.codecInfoFrames;}
      info.fpsLastDts=pkt.dts;info.fpsLastDtsIdx=st.codecInfoFrames;
    }
    if(st.codecInfoFrames>1){
      let t=rescaleQRounding(info.codecInfoDuration,TB,US,AV_ROUND_NEAR_INF);
      if(st.avgFrameRate.num>0){const f=rescaleQRounding(BigInt(st.codecInfoFrames),{num:BigInt(st.avgFrameRate.den),den:BigInt(st.avgFrameRate.num)},US,AV_ROUND_NEAR_INF);if(f>t)t=f;}
      if(t===0n&&st.codecInfoFrames>30&&info.fpsFirstDts!==NOPTS&&info.fpsLastDts!==NOPTS){const d=rescaleQRounding(info.fpsLastDts-info.fpsFirstDts,TB,US,AV_ROUND_NEAR_INF);if(d>t)t=d;}
      if(t>=limit)break;
      if(pkt.duration>0n&&pkt.duration<INT64_MAX-info.codecInfoDuration){info.codecInfoDuration+=pkt.duration;info.codecInfoDurationFields+=2n;}
    }
    if(st.header.type==='video')rfpsAddFrame(st,pkt.dts,fma);
    st.codecInfoFrames++;
  }
  for(const st of states)if(st.header.type==='video')rfpsCalculate(st,fma);
  for(const st of states){
    if(st.header.type==='video'){
      const info=st.info;
      // Video packets carry no duration before r_frame_rate exists, so the codec_info_duration average never applies.
      if(info.codecInfoDurationFields&&!st.avgFrameRate.num&&info.codecInfoDuration)throw new AsfError('unsupported','ASF video packet durations during stream probing are not implemented');
      if(!st.rFrameRate.num)st.rFrameRate={num:1000,den:1};
    }else if(!st.bitsPerCodedSample)st.bitsPerCodedSample=asfBitsPerSample(st.header.codec);
  }
  // estimate_timings
  const fileSize=input.size;
  let startTime:bigint|null=NOPTS,duration:bigint|null=NOPTS,bitRate=0n;
  const updateStreamTimings=()=>{
    let start=INT64_MAX,end=-INT64_MAX-1n,dur=-INT64_MAX-1n;
    for(const st of states){
      if(st.startTime!==NOPTS){
        const start1=rescaleQRounding(st.startTime,TB,US,AV_ROUND_NEAR_INF);if(start1<start)start=start1;
        const end1=st.duration===NOPTS?NOPTS:rescaleQRounding(st.duration,TB,US,AV_ROUND_NEAR_INF|AV_ROUND_PASS_MINMAX);
        if(end1!==NOPTS&&(end1>0n?start1<=INT64_MAX-end1:start1>=-INT64_MAX-1n-end1)){const e=end1+start1;if(e>end)end=e;}
      }
      if(st.duration!==NOPTS){const d1=rescaleQRounding(st.duration,TB,US,AV_ROUND_NEAR_INF);if(d1>dur)dur=d1;}
    }
    if(start!==INT64_MAX){startTime=start;if(end!==-INT64_MAX-1n&&end>=start&&end-start<=INT64_MAX&&end-start>dur)dur=end-start;}
    if(dur!==-INT64_MAX-1n&&dur>0n&&duration===NOPTS)duration=dur;
    if(fileSize>0n&&duration!==NOPTS&&duration>0n){const rate=Number(fileSize)*8.0*1000000/Number(duration);if(rate>=0&&rate<=9223372036854775807)bitRate=BigInt(Math.trunc(rate));}
  };
  if(states.some(st=>st.duration!==NOPTS)){
    updateStreamTimings();
    for(const st of states)if(st.startTime===NOPTS){
      if(startTime!==NOPTS)st.startTime=rescaleQRounding(startTime,US,TB,AV_ROUND_NEAR_INF);
      if(duration!==NOPTS)st.duration=rescaleQRounding(duration,US,TB,AV_ROUND_NEAR_INF);
    }
  }else{
    let sum=0n;
    for(const st of states){
      if(st.bitRate>0n){if(INT64_MAX-st.bitRate<sum){sum=0n;break;}sum+=st.bitRate;}
      else if(st.header.type==='video'&&st.codecInfoFrames>1){sum=0n;break;}
    }
    bitRate=sum;
    if(bitRate!==0n&&fileSize>header.dataOffset){
      const bytes=fileSize-header.dataOffset;
      for(const st of states)if(st.duration===NOPTS)st.duration=rescaleRounding(bytes,8n*TB.den,bitRate*TB.num,AV_ROUND_NEAR_INF);
    }
  }
  updateStreamTimings();
  const streams=states.map(st=>Object.freeze({header:st.header,index:st.index,rFrameRate:{...st.rFrameRate},avgFrameRate:{...st.avgFrameRate},startTime:st.startTime,duration:st.duration,bitRate:st.bitRate,bitsPerCodedSample:st.bitsPerCodedSample,newPackets:st.newPackets,codecInfoFrames:st.codecInfoFrames}));
  let cursor=0;
  return Object.freeze({input,streams:Object.freeze(streams),startTime,duration,bitRate,
    async next(){
      if(cursor<buffer.length){const pkt=buffer[cursor]!;buffer[cursor++]=undefined as unknown as AsfDemuxPacket;return pkt;}
      return readFrame();
    },
    discard(streamIndex:number){reader.setDiscard(streamIndex,true);}});
}
