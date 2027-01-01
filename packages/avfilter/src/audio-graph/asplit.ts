/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/split.c
 * (Copyright (c) 2007 Bobby Bingham), split_init and activate for ff_af_asplit. See packages/avfilter/NOTICE-ASPLIT.
 */
import {EOF,NOT_READY,GraphFilter,acknowledgeStatus,consumeFrame,filterFrame,inlinkRequestFrame,inlinkSetStatus,outlinkFrameWanted,outlinkGetStatus,setInStatus} from './engine.js';
/** SplitContext with the split activate callback: each output receives a reference to every input frame. */
export class AsplitFilter extends GraphFilter {
  activate():number{
    const input=this.inputs[0]!;let eofs=0;
    for(const output of this.outputs)if(outlinkGetStatus(output)===EOF)eofs++;
    if(eofs===this.outputs.length){inlinkSetStatus(input,EOF);return 0;}
    const frame=consumeFrame(input,this.graph.budget);
    if(frame){
      for(const output of this.outputs){if(outlinkGetStatus(output))continue;const ret=filterFrame(output,frame);if(ret<0)return ret;}
      return 0;
    }
    const [status,pts]=acknowledgeStatus(input);
    if(status){for(const output of this.outputs)if(!outlinkGetStatus(output))setInStatus(output,status,pts);return 0;}
    // FF_FILTER_FORWARD_WANTED_ANY
    for(const output of this.outputs)if(outlinkFrameWanted(output)){inlinkRequestFrame(input);return 0;}
    return NOT_READY;
  }
}
