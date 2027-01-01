// SPDX-License-Identifier: LGPL-2.1-or-later
// Volume statistics adapted from pinned FFmpeg libavfilter/af_volumedetect.c (filter_frame, logdb, print_stats, uninit),
// Copyright (c) 2012 Nicolas George. See ../../NOTICE-VOLUMEDETECT.
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {formatFixed} from '@edge-ffmpeg/avutil';
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import type {AudioFilterProcessOptions} from './descriptor.js';
export interface AudioVolumeDetectStep {readonly name:'volumedetect'}
const MAX_DB=91;
/** logdb: 10*log10 of v relative to full scale (0x8000 squared); 91 for v = 0. Math.log10 gives the reference host's text for every
 * histogram index, every max_volume and every mean_volume power (tools/volumedetect-probe/logdb.c). */
export function volumeLogDb(v:number):number {
  const d=v/(0x8000*0x8000);
  if(!v)return MAX_DB;
  return -Math.log10(d)*10;
}
/** (int)logdb(x*x) for |x| in 0..32768: the histdb bucket of one sample. */
const bucketOf=Uint8Array.from({length:0x8001},(_,x)=>Math.trunc(volumeLogDb(x*x)));
/** print_stats needs a per-value histogram only once nb_samples >> 33 is at least 2 (shift > 0): below that every histogram entry is summed
 * unshifted, so the sample count, the sum of squares, the largest magnitude and histdb are the whole state. */
const SHIFT_LIMIT=1n<<34n;
/**
 * The statistics af_volumedetect accumulates, restated without the 0x10001-entry histogram: print_stats reads the histogram only as
 * nb_samples, sum((i-0x8000)^2 * histogram[i]) (power), the largest |i-0x8000| present (max_volume) and histdb. Inputs of 2^34 samples
 * or more, where print_stats shifts the histogram entries, are refused.
 */
export class VolumeStatistics {
  private count=0n;private power=0n;private peak=0;
  private readonly histdb=new Float64Array(MAX_DB+1);
  /** filter_frame: every int16 of every plane (nb_samples*channels for packed s16, nb_samples per plane for s16p). */
  add(frame:AudioFrameData):void {
    if(frame.sampleFormat!=='s16'&&frame.sampleFormat!=='s16p')throw new AudioFilterError(`volumedetect cannot work in ${frame.sampleFormat}`);
    const values=frame.sampleFormat==='s16'?frame.samples*frame.channels:frame.samples;
    for(const plane of frame.planes){
      if(plane.length<values*2)throw new AudioFilterError('volumedetect frame plane is shorter than its samples');
      const view=new DataView(plane.buffer,plane.byteOffset,values*2);
      // Partial sums of at most 8192 squares (each <= 2^30) stay exact below 2^53.
      for(let start=0;start<values;start+=8192){
        let sum=0;const end=Math.min(values,start+8192);
        for(let i=start;i<end;i++){
          const x=view.getInt16(i*2,true),magnitude=x<0?-x:x;
          sum+=magnitude*magnitude;this.histdb[bucketOf[magnitude]!]!++;
          if(magnitude>this.peak)this.peak=magnitude;
        }
        this.power+=BigInt(sum);
      }
      this.count+=BigInt(values);
    }
    if(this.count>=SHIFT_LIMIT)throw new AudioFilterError('volumedetect over 2^34 samples (print_stats shifts its histogram) is not implemented');
  }
  /** print_stats: the av_log lines without their newline. */
  lines():readonly string[] {
    const lines=[`n_samples: ${this.count}`],nbSamples=this.count;
    if(!nbSamples)return lines;
    // shift = av_log2(nb_samples >> 33) is 0 below 2^34 samples, so nb_samples_shift is nb_samples.
    const power=(this.power+nbSamples/2n)/nbSamples;
    if(power>0x8000n*0x8000n)throw new AudioFilterError('volumedetect failed as in Native: av_assert0(power <= 0x8000 * 0x8000) (the reference aborts)');
    lines.push(`mean_volume: ${formatFixed(-volumeLogDb(Number(power)),1)} dB`);
    lines.push(`max_volume: ${formatFixed(-volumeLogDb(this.peak*this.peak),1)} dB`);
    let i=0,sum=0n;
    for(;i<=MAX_DB&&!this.histdb[i];i++);
    for(;i<=MAX_DB&&sum<nbSamples/1000n;i++){
      lines.push(`histogram_${i}db: ${this.histdb[i]}`);
      sum+=BigInt(this.histdb[i]!);
    }
    return Object.freeze(lines);
  }
}
async function* detectVolume(frames:AsyncIterable<AudioFrameData>,options:AudioFilterProcessOptions,negotiated:(input:AudioSampleFormat)=>AudioSampleFormat):AsyncIterable<AudioFrameData> {
  const statistics=new VolumeStatistics();let failed=false;
  try{
    for await(const input of frames){
      options.signal?.throwIfAborted();
      const target=negotiated(input.sampleFormat as AudioSampleFormat),frame=input.sampleFormat===target?input:convertAudioFrame(input,target,options);
      statistics.add(frame);
      // AVFILTER_FLAG_METADATA_ONLY: the frame passes on unchanged.
      yield frame;
    }
  }catch(error){failed=true;throw error;}
  // uninit (avfilter_graph_free) prints the statistics, also when the consumer closes the chain after its last sample.
  finally{if(!failed)for(const line of statistics.lines())options.stepLog?.(line,'uninit');}
}
/** volumedetect has no options of its own; a generic option or the timeline is refused with Native's text or as unimplemented. */
function parse(text:string):AudioVolumeDetectStep {
  if(text==='volumedetect')return Object.freeze({name:'volumedetect'});
  if(!text.startsWith('volumedetect='))throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  const args=text.slice(13);
  if(/^enable=/.test(args))throw new AudioFilterError("Timeline ('enable' option) not supported with filter 'volumedetect'");
  if(/^(threads|thread_type|extra_hw_frames)=/.test(args))throw new AudioFilterError(`volumedetect generic option ${args.split('=')[0]} is not implemented`);
  if(!args.includes('='))throw new AudioFilterError(`No option name near '${args}'`);
  throw new AudioFilterError(`Error applying option '${args.split('=')[0]}' to filter 'volumedetect': Option not found`);
}
export const volumedetect=defineAudioFilter<AudioVolumeDetectStep>({
  name:'volumedetect',
  examples:['volumedetect'],
  logs:'uninit',
  parse,
  capabilities:()=>({generatesOutput:false,reframes:false,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  formats:()=>['s16','s16p'],
  valuePreserving:true,
  stream:(_step,frames,options,_configured,negotiated)=>detectVolume(frames,options,negotiated),
  parsedUninit:()=>Object.freeze(new VolumeStatistics().lines()),
  // A converted frame in flight, the 92 histdb counters and the sums.
  reserve:()=>({frames:1,buffers:[],stateBytes:BigInt((MAX_DB+1)*8+64)})
});
