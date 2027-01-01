/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Sample FIFO semantics of FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) libavutil/audio_fifo.c
 * (av_audio_fifo_write/read/size). See packages/avfilter/NOTICE-AUDIO-GRAPH.
 */
import {copySamples,sliceFrame} from './frame.js';
import type {GraphFrame} from './frame.js';
/** AVAudioFifo over referenced frames: reads copy samples in arrival order. */
export class SampleFifo {
  private readonly frames:GraphFrame[]=[];private offset=0;size=0;
  write(frame:GraphFrame){if(frame.samples>0){this.frames.push(frame);this.size+=frame.samples;}}
  /** Copies `count` samples into dst at sample 0; count must not exceed size. */
  read(dst:GraphFrame,count:number){
    let written=0;
    while(written<count){
      const head=this.frames[0]!,take=Math.min(head.samples-this.offset,count-written);
      copySamples(dst,written,head,this.offset,take);written+=take;this.offset+=take;
      if(this.offset===head.samples){this.frames.shift();this.offset=0;}
    }
    this.size-=count;
  }
  /** Remaining samples as frames (for resident-state accounting). */
  pending():readonly GraphFrame[]{return this.frames.map((frame,index)=>index===0&&this.offset?sliceFrame(frame,this.offset,frame.samples-this.offset,null):frame);}
}
