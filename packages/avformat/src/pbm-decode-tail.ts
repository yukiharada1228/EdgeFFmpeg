// SPDX-License-Identifier: LGPL-2.1-or-later
// Fixed single-input frame-local stop credits from fftools/ffmpeg_sched.c,
// ffmpeg_sched.h, sync_queue.c and ffmpeg_enc.c. This is not a pthread emulator.
const FRAME_QUEUE=2,ACTIVE_FRAME=1;
/** Already-decoded credits at the filter, sync queue and encoder stop gates. */
export function createPbmDecodeTail(enabled:boolean){
 let stop=Infinity;
 const gate=(decoded:number,ahead:number)=>{if(enabled)stop=Math.min(stop,decoded+ahead);};
 return {filterEof(decoded:number){gate(decoded,FRAME_QUEUE+ACTIVE_FRAME);},frameLimit(decoded:number){gate(decoded,2*FRAME_QUEUE);},encoderEof(decoded:number){gate(decoded,2*FRAME_QUEUE+ACTIVE_FRAME);},finished(decoded:number){return decoded>=stop;}};
}
