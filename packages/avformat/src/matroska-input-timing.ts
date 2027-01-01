// SPDX-License-Identifier: LGPL-2.1-or-later
// Packet timing of Matroska input as the pinned FFmpeg 9.0.2 CLI sees it: libavformat/demux.c (parse_packet's
// duration for PARSER_FLAG_COMPLETE_FRAMES, compute_pkt_fields, compute_frame_duration, update_initial_timestamps,
// update_dts_from_pts, select_from_pts_buffer, has_decode_delay_been_guessed), the find_stream_info packet buffer,
// libavutil/mathematics.c (av_add_stable), libavcodec/h264_parser.c (key_frame/pict_type), flac_parser.c
// (complete-frame duration), fftools/ffmpeg_demux.c (ts_fixup, ist_dts_update) and fftools/ffmpeg_mux.c
// (of_streamcopy, mux_fixup_ts). See ../NOTICE-MATROSKA-INPUT.
import type {Rational} from '@edge-ffmpeg/avutil';
import {AV_ROUND_DOWN,AV_ROUND_NEAR_INF,rescaleQRounding,rescaleRounding} from '@edge-ffmpeg/avutil';
import type {MatroskaFrame} from '@edge-ffmpeg/containers';
import {inspectH264Sps} from '@edge-ffmpeg/avcodec';

const NOPTS=-(1n<<63n),INT64_MAX=(1n<<63n)-1n,RELATIVE_TS_BASE=INT64_MAX-(1n<<48n),US:Rational={num:1n,den:1000000n};
/** find_stream_info limits that end the packet buffer: probesize and the default max_analyze_duration (5 s). */
export const FIND_STREAM_INFO_PROBESIZE=5000000,FIND_STREAM_INFO_DURATION_US=5000000n;
export class MatroskaTimingRefusal extends Error {}
const refuse=(message:string):never=>{throw new MatroskaTimingRefusal(message);};

/** What the stream timing needs from a stream plan. */
export interface MatroskaTimingStream {
  readonly kind:'audio'|'video';readonly codec:string;readonly timeBase:Rational;readonly sampleRate:number;
  /** PCM bytes per sample frame (channels * bytes per sample); 0 for other codecs. */
  readonly pcmFrameBytes:number;
  /** ContentEncoding header-stripping bytes restored in front of every frame. */
  readonly prefixBytes:number;
  /** Video: avg_frame_rate from DefaultDuration (av_reduce(1e9, DefaultDuration, 30000)), or null. */
  readonly avgFrameRate:Rational|null;
  /** H.264: SPS num_reorder_frames (bitstream_restriction_flag is required). */
  readonly reorder?:number;
  /** sti->skip_samples (Opus initial padding from CodecDelay), added to the audio stream start_time. */
  readonly skipSamples?:number;
}
/** Parser output for one frame: H.264 key_frame/pict_type (AV_PICTURE_TYPE_*), FLAC complete-frame block size. */
export interface MatroskaParsedFrame {readonly key:boolean;readonly pictType:number;readonly blockSize:number}
/** A packet as av_read_frame returns it. */
export interface MatroskaDemuxedPacket {readonly stream:number;readonly frame:MatroskaFrame;readonly pts:bigint|null;readonly dts:bigint|null;readonly duration:bigint;readonly key:boolean}
/** A packet as the streamcopy muxer receives it (after ts_fixup, of_streamcopy and mux_fixup_ts). */
export interface MatroskaCopyPacket {readonly stream:number;readonly frame:MatroskaFrame;readonly pts:bigint;readonly dts:bigint;readonly duration:bigint;readonly flags:number}

const mulQ=(a:Rational,b:Rational):Rational=>{const num=a.num*b.num,den=a.den*b.den;let x=num<0n?-num:num,y=den<0n?-den:den;while(y){[x,y]=[y,x%y];}return x?{num:num/x,den:den/x}:{num:0n,den:1n};};
/** av_add_stable(ts_tb, ts, inc_tb, 1). */
export function addStable(tsTb:Rational,ts:bigint,incTb:Rational):bigint{
  const m=incTb.num*tsTb.den,d=incTb.den*tsTb.num;
  if(m%d===0n&&ts<=INT64_MAX-m/d)return ts+m/d;
  if(m<d)return ts;
  const old=rescaleQRounding(ts,tsTb,incTb,AV_ROUND_NEAR_INF),oldTs=rescaleQRounding(old,incTb,tsTb,AV_ROUND_NEAR_INF);
  if(old===INT64_MAX||old===NOPTS||oldTs===NOPTS)return ts;
  const sum=rescaleQRounding(old+1n,incTb,tsTb,AV_ROUND_NEAR_INF)+(ts-oldTs);
  return sum>INT64_MAX?INT64_MAX:sum<NOPTS?NOPTS:sum;
}
/** av_get_audio_frame_duration2 for the scoped PCM codecs: whole sample frames in the packet. */
const pcmFrameSamples=(stream:MatroskaTimingStream,size:number)=>stream.pcmFrameBytes>0&&size>0?Math.floor(size/stream.pcmFrameBytes):0;

/**
 * The demuxer-side timestamps of every frame in file order: compute_pkt_fields on each stream, with the H.264
 * reorder delay that find_stream_info's decoder establishes after the first packet and the update_dts_from_pts
 * pass over the packets it buffers.
 */
export function matroskaDemuxClock(frames:readonly MatroskaFrame[],parsed:readonly (MatroskaParsedFrame|null)[],streams:readonly MatroskaTimingStream[]):MatroskaDemuxedPacket[]{
  const out:(MatroskaDemuxedPacket&{pts:bigint|null;dts:bigint|null})[]=[];
  const state=streams.map(()=>({curDts:RELATIVE_TS_BASE,firstDts:NOPTS,ptsBuffer:Array<bigint>(17).fill(NOPTS),hasB:0,decoded:0,count:0,indexes:[] as number[]}));
  // The find_stream_info packet buffer ends once probesize bytes were read (checked before each read) or at EOF; the
  // scoped H.264 streams end it earlier only through conditions the caller refuses.
  let readSize=0,fsi=true;
  for(let i=0;i<frames.length;i++){
    const frame=frames[i]!,info=parsed[i]??null,stream=streams[frame.stream]!,st=state[frame.stream]!;
    if(fsi&&readSize>=FIND_STREAM_INFO_PROBESIZE)fsi=false;
    let pts=frame.pts,dts:bigint|null=null,duration=frame.duration,key=frame.key;
    if((stream.codec==='flac'||stream.codec==='opus')&&info){if(!duration&&info.blockSize>0)duration=rescaleQRounding(BigInt(info.blockSize),{num:1n,den:BigInt(stream.sampleRate)},stream.timeBase,AV_ROUND_DOWN);}
    if((stream.codec==='h264'||stream.codec==='vp8'||stream.codec==='vp9')&&info)key=info.key;
    if(stream.kind==='audio'||stream.codec==='rawvideo')key=true;
    if(stream.codec==='h264'){
      const reorder=stream.reorder!;
      if(info?.pictType===3&&st.hasB===0)st.hasB=1;
      const delay=st.hasB;
      if(!duration)refuse('H.264 Matroska tracks without DefaultDuration or BlockDuration are not supported');
      // has_decode_delay_been_guessed while the stream info is probed; afterwards every delay counts as guessed.
      const guessed=()=>!fsi||(st.hasB>0&&st.decoded>0&&reorder===st.hasB)||st.decoded>=(st.hasB<3?7:st.hasB<4?18:20);
      if(pts!==null&&delay<=16){
        const buffer=st.ptsBuffer;buffer[0]=pts;
        for(let j=0;j<delay&&buffer[j]!>buffer[j+1]!;j++)[buffer[j],buffer[j+1]]=[buffer[j+1]!,buffer[j]!];
        if(guessed()){const value=buffer[0]!;dts=value===NOPTS?null:value;}
      }
      // update_initial_timestamps on the first known DTS: update_dts_from_pts over the packets still buffered.
      if(st.firstDts===NOPTS&&dts!==null&&st.curDts!==NOPTS){
        st.firstDts=dts-(st.curDts-RELATIVE_TS_BASE);st.curDts=dts;
        if(guessed()&&fsi){
          const buffer=Array<bigint>(17).fill(NOPTS);
          for(const index of st.indexes){
            const packet=out[index]!;if(packet.pts===null)continue;
            buffer[0]=packet.pts;for(let j=0;j<delay&&buffer[j]!>buffer[j+1]!;j++)[buffer[j],buffer[j+1]]=[buffer[j+1]!,buffer[j]!];
            const value=packet.dts!==null?packet.dts:buffer[0]!;packet.dts=value===NOPTS?null:value;
          }
        }
      }
      if(dts!==null&&dts>st.curDts)st.curDts=dts;
      // find_stream_info decodes the packet: h264_field_start raises has_b_frames to num_reorder_frames; with no
      // reordering every packet outputs one frame.
      if(fsi){st.hasB=Math.max(st.hasB,reorder);st.decoded++;}
    }else{
      // onein_oneout streams without B-frames: presentation is not delayed, PTS and DTS are the same.
      let incTb:Rational=mulQ({num:duration,den:1n},stream.timeBase);
      if(duration<=0n){
        let num=0n,den=0n;
        if(stream.kind==='audio'){const samples=pcmFrameSamples(stream,frame.size+stream.prefixBytes);if(samples>0&&stream.sampleRate>0){num=BigInt(samples);den=BigInt(stream.sampleRate);}}
        if(num&&den){incTb={num,den};duration=rescaleRounding(1n,num*stream.timeBase.den,den*stream.timeBase.num,AV_ROUND_DOWN);}
        else refuse(`Matroska ${stream.codec} frames without a duration are not supported`);
      }
      if(pts===null&&duration<=0n)refuse('Matroska frames without timestamps or durations are not supported');
      if(pts!==null&&st.firstDts===NOPTS&&st.curDts!==NOPTS){st.firstDts=pts-(st.curDts-RELATIVE_TS_BASE);st.curDts=pts;}
      if(pts===null)pts=st.curDts;
      dts=pts;
      if(incTb.num>=0n)st.curDts=addStable(stream.timeBase,pts,incTb);
      if(dts>st.curDts)st.curDts=dts;
    }
    st.indexes.push(out.length);st.count++;
    out.push({stream:frame.stream,frame,pts,dts,duration,key});
    readSize+=frame.size+stream.prefixBytes;
  }
  return out;
}

/** Stream start_time as update_initial_timestamps leaves it: the first packet's PTS (null while no DTS was ever known). */
export function matroskaStreamStartTimes(packets:readonly MatroskaDemuxedPacket[],streams:readonly MatroskaTimingStream[]):(bigint|null)[]{
  return streams.map((_,index)=>{
    const own=packets.filter(packet=>packet.stream===index);
    if(!own.some(packet=>packet.dts!==null))return null;
    const start=own.find(packet=>packet.pts!==null)?.pts??null,stream=streams[index]!;
    // update_initial_timestamps: start_time += av_rescale_q(skip_samples, 1/sample_rate, time_base) for audio.
    return start!==null&&stream.kind==='audio'&&stream.sampleRate&&stream.skipSamples?start+rescaleQRounding(BigInt(stream.skipSamples),{num:1n,den:BigInt(stream.sampleRate)},stream.timeBase,AV_ROUND_NEAR_INF):start;
  });
}
/** update_stream_timings: the smallest stream start_time in AV_TIME_BASE units (null when none is known). */
export function matroskaFormatStartUs(starts:readonly (bigint|null)[],streams:readonly MatroskaTimingStream[]):bigint|null{
  let best:bigint|null=null;
  starts.forEach((start,index)=>{if(start===null)return;const us=rescaleQRounding(start,streams[index]!.timeBase,US,AV_ROUND_NEAR_INF);if(best===null||us<best)best=us;});
  return best;
}

/**
 * The -c copy packets of the selected streams as the muxer receives them: ts_offset = -start_time, the ist_dts_update
 * estimate for missing DTS (first DTS = -video_delay / avg_frame_rate), the initial non-keyframe drop of
 * of_streamcopy, audio PTS = DTS and the AVFMT_TS_NONSTRICT monotonic DTS of mux_fixup_ts.
 */
export function matroskaCopyClock(packets:readonly MatroskaDemuxedPacket[],streams:readonly MatroskaTimingStream[],selected:ReadonlySet<number>,options:{readonly startUs:bigint|null;readonly videoDelay:readonly number[];readonly limits?:readonly (bigint|null)[]}):MatroskaCopyPacket[]{
  const offsetUs=options.startUs===null?0n:-options.startUs,out:MatroskaCopyPacket[]=[];
  const state=streams.map(()=>({saw:false,dts:0n,nextDts:NOPTS,started:false,lastMux:NOPTS,written:0n}));
  for(const packet of packets){
    if(!selected.has(packet.stream))continue;
    const stream=streams[packet.stream]!,st=state[packet.stream]!,tb=stream.timeBase;
    const offset=rescaleQRounding(offsetUs,US,tb,AV_ROUND_NEAR_INF);
    let pts=packet.pts===null?null:packet.pts+offset,dts=packet.dts===null?null:packet.dts+offset;
    // ist_dts_update.
    if(!st.saw){
      const fps=stream.avgFrameRate;
      st.dts=fps&&fps.num?BigInt(Math.trunc(-options.videoDelay[packet.stream]!*1000000/(Number(fps.num)/Number(fps.den)))):0n;
      if(pts!==null)st.dts+=rescaleQRounding(pts,tb,US,AV_ROUND_NEAR_INF);
      st.saw=true;
    }
    if(st.nextDts===NOPTS)st.nextDts=st.dts;
    if(dts!==null)st.nextDts=st.dts=rescaleQRounding(dts,tb,US,AV_ROUND_NEAR_INF);
    st.dts=st.nextDts;
    if(stream.kind==='audio'){
      // par->frame_size is 0 for the scoped audio codecs with a sample rate: next_dts does not advance.
      if(!stream.sampleRate)st.nextDts+=rescaleQRounding(packet.duration,tb,US,AV_ROUND_NEAR_INF);
    }else if(packet.duration)st.nextDts+=rescaleQRounding(packet.duration,tb,US,AV_ROUND_NEAR_INF);
    const estimate=st.dts;
    // of_streamcopy.
    if(!st.started&&!packet.key)continue;
    const limit=options.limits?.[packet.stream]??null;
    if(limit!==null&&st.written>=limit)continue;
    if(dts===null)dts=rescaleQRounding(estimate,US,tb,AV_ROUND_NEAR_INF);
    else if(stream.kind==='audio')pts=dts;
    st.started=true;
    // mux_fixup_ts (same time base, AVFMT_TS_NONSTRICT).
    if(pts!==null&&dts>pts){const last=st.lastMux+1n,values=[pts,dts,last];pts=dts=pts+dts+last-values.reduce((a,b)=>a<b?a:b)-values.reduce((a,b)=>a>b?a:b);}
    if(st.lastMux!==NOPTS&&dts<st.lastMux){if(pts!==null&&pts>=dts)pts=pts>st.lastMux?pts:st.lastMux;dts=st.lastMux;}
    st.lastMux=dts;st.written++;
    out.push({stream:packet.stream,frame:packet.frame,pts:pts??NOPTS,dts,duration:packet.duration,flags:packet.key?1:0});
  }
  return out;
}

/**
 * ff_interleave_packet_per_dts for a finite packet list whose per-stream DTS never decrease: a stable merge on
 * av_compare_ts(dts) with ties broken by the lower stream index. The max_interleave_delta flush is not modelled; the
 * caller refuses gaps that could trigger it.
 */
export function interleaveByDts(packets:readonly MatroskaCopyPacket[],streams:readonly MatroskaTimingStream[]):MatroskaCopyPacket[]{
  const queues=streams.map((_,index)=>packets.filter(packet=>packet.stream===index));
  const heads=queues.map(()=>0),out:MatroskaCopyPacket[]=[];
  for(;;){
    let best=-1;
    for(let index=0;index<queues.length;index++){
      const packet=queues[index]![heads[index]!];if(!packet)continue;
      if(best<0){best=index;continue;}
      const other=queues[best]![heads[best]!]!,a=streams[index]!.timeBase,b=streams[best]!.timeBase;
      const left=packet.dts*a.num*b.den,right=other.dts*b.num*a.den;
      if(left<right)best=index;
    }
    if(best<0)return out;
    out.push(queues[best]![heads[best]!++]!);
  }
}

/** The FLAC frame header's block size (flac_parser's complete-frame duration); 0 when the header is not a frame header. */
export function flacFrameBlockSize(header:Uint8Array):number{
  if(header.length<5||header[0]!==0xff||(header[1]!&0xfe)!==0xf8)return 0;
  const code=header[2]!>>4;
  // The UTF-8 coded frame or sample number starts at byte 4.
  let at=4;const lead=header[4]!;let extra=0;
  if(lead>=0xfe)extra=6;else if(lead>=0xfc)extra=5;else if(lead>=0xf8)extra=4;else if(lead>=0xf0)extra=3;else if(lead>=0xe0)extra=2;else if(lead>=0xc0)extra=1;else if(lead>=0x80)return 0;
  at+=1+extra;
  if(code===1)return 192;
  if(code>=2&&code<=5)return 576<<(code-2);
  if(code===6)return header.length>at?header[at]!+1:0;
  if(code===7)return header.length>at+1?((header[at]!<<8)|header[at+1]!)+1:0;
  if(code>=8)return 256<<(code-8);
  return 0;
}

/** Bit reader over an RBSP for the few H.264 header fields the parser reads. */
class Bits {
  #at=0;constructor(private readonly bytes:Uint8Array){}
  bit():number{const byte=this.bytes[this.#at>>3];if(byte===undefined)throw new MatroskaTimingRefusal('Truncated H.264 header');const value=(byte>>(7-(this.#at&7)))&1;this.#at++;return value;}
  bits(count:number):number{let value=0;for(let i=0;i<count;i++)value=value*2+this.bit();return value;}
  ue():number{let zeros=0;while(!this.bit()){zeros++;if(zeros>31)throw new MatroskaTimingRefusal('Invalid H.264 Exp-Golomb code');}return zeros?(2**zeros-1)+this.bits(zeros):0;}
}
const rbsp=(nal:Uint8Array,limit:number)=>{const out:number[]=[];let zeros=0;for(let i=1;i<nal.length&&out.length<limit;i++){const byte=nal[i]!;if(zeros>=2&&byte===3){zeros=0;continue;}out.push(byte);zeros=byte===0?zeros+1:0;}return new Uint8Array(out);};
const GOLOMB_TO_PICT=[2,3,1,6,5];
/** SPS/PPS state the h264 parser keeps: SPS ref_frame_count, PPS ref_count[0] and the PPS's SPS. */
export interface H264ParserSets {readonly sps:Map<number,{readonly references:number;readonly restricted:boolean;readonly reorder:number;readonly frameOnly:boolean}>;readonly pps:Map<number,{readonly sps:number;readonly refCount0:number}>}
export function createH264ParserSets():H264ParserSets{return {sps:new Map(),pps:new Map()};}
/** Records an SPS (seq_parameter_set_id and max_num_ref_frames) or a PPS (pps id, sps id, num_ref_idx_l0_default_active). */
export function recordH264ParameterSet(sets:H264ParserSets,nal:Uint8Array):void{
  const type=nal[0]!&31;
  if(type===7){
    let sps;try{sps=inspectH264Sps(nal,1<<30);}catch(error){throw new MatroskaTimingRefusal(`Unsupported H.264 SPS: ${error instanceof Error?error.message:String(error)}`);}
    const previous=sets.sps.get(sps.id),entry={references:sps.references,restricted:sps.restricted,reorder:sps.maxReorder,frameOnly:sps.frameOnly};
    // A later SPS with another reorder depth changes has_b_frames mid-stream, which the clock does not model.
    if(previous&&(previous.restricted!==entry.restricted||previous.reorder!==entry.reorder||previous.frameOnly!==entry.frameOnly))throw new MatroskaTimingRefusal('In-band H.264 SPS updates that change the reorder depth are not supported');
    sets.sps.set(sps.id,entry);return;
  }
  if(type!==8)return;
  const bits=new Bits(rbsp(nal,64)),id=bits.ue(),sps=bits.ue();bits.bit();bits.bit();
  if(bits.ue()!==0)throw new MatroskaTimingRefusal('H.264 PPS slice groups are not supported');
  sets.pps.set(id,{sps,refCount0:bits.ue()+1});
}
/**
 * h264_parser parse_nal_units on one length-prefixed access unit: key_frame for an IDR slice, a recovery point SEI or an
 * I slice whose SPS and PPS allow at most one reference; pict_type of the first slice.
 */
export function parseH264AccessUnit(data:Uint8Array,lengthSize:number,sets:H264ParserSets):MatroskaParsedFrame{
  let at=0,key=false,recovery=false;
  while(at+lengthSize<=data.length){
    let size=0;for(let i=0;i<lengthSize;i++)size=size*256+data[at+i]!;
    at+=lengthSize;
    if(size<1||at+size>data.length)throw new MatroskaTimingRefusal('Invalid H.264 NAL length in a Matroska packet');
    const nal=data.subarray(at,at+size),type=nal[0]!&31;at+=size;
    if(type===6){
      const payload=rbsp(nal,nal.length);let p=0;
      while(p<payload.length&&!(payload.length-p===1&&payload[p]===0x80)){
        let kind=0,length=0;while(payload[p]===0xff){kind+=255;p++;}kind+=payload[p++]??0;while(payload[p]===0xff){length+=255;p++;}length+=payload[p++]??0;
        if(kind===6)recovery=true;p+=length;
      }
    }else if(type===7||type===8)recordH264ParameterSet(sets,nal);
    else if(type===1||type===5){
      if(type===5)key=true;
      const bits=new Bits(rbsp(nal,64));bits.ue();const sliceType=bits.ue(),pict=GOLOMB_TO_PICT[sliceType%5]!;
      if(recovery)key=true;
      const pps=sets.pps.get(bits.ue()),sps=pps?sets.sps.get(pps.sps):undefined;
      if(!pps||!sps)throw new MatroskaTimingRefusal('H.264 slice references a missing parameter set');
      if(sps.references<=1&&pps.refCount0<=1&&pict===1)key=true;
      return {key,pictType:pict,blockSize:0};
    }
  }
  return {key,pictType:0,blockSize:0};
}
