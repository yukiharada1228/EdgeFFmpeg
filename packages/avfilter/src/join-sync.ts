// SPDX-License-Identifier: LGPL-2.1-or-later
// Per-input synchronization settings and output clock of join operators, adapted from pinned libavfilter/framesync.c
// (ff_framesync_configure, ff_framesync_init_dualinput) and framesync.h. Copyright (c) 2013 Nicolas George.
import {rescaleQRounding,AV_ROUND_NEAR_INF} from '@edge-ffmpeg/avutil';
import type {Rational} from '@edge-ffmpeg/avutil';
import {synchronizationTimeBase} from './frame-sync.js';
import {VideoFilterParseError} from './video-ops/descriptor.js';
/** One FFFrameSyncIn after ff_framesync_configure: sync level (0 never triggers an event nor joins the time base),
 * extrapolation before the first frame (EXT_STOP: no event until it arrives; EXT_NULL: events run without it) and
 * after EOF (EXT_INFINITY: the last frame repeats; EXT_STOP: the output ends; EXT_NULL: events run without it). */
export interface VideoJoinInputSync {readonly sync:number;readonly before:'stop'|'null';readonly after:'infinity'|'stop'|'null'}
/** Join synchronization: the inputs' FFFrameSyncIn settings and the output clock. 'sync' (vf_stack): the framesync time
 * base, with the stack frame rate rule; 'first' (vf_overlay): the first input's time base and frame rate, each event pts
 * rescaled from the framesync time base with av_rescale_q. */
export interface VideoJoinSync {readonly inputs:readonly VideoJoinInputSync[];readonly clock:'sync'|'first';
 /** With clock 'first': the refusal message for input time bases whose framesync time base is not the first input's
  * (vf_blend gives its output the framesync time base, which 'first' reproduces only when the two coincide). */
 readonly refuseSyncTimeBase?:string}
/** vf_stack.c: every input sync 1, EXT_STOP before, EXT_STOP after with shortest, else EXT_INFINITY. */
export function stackJoinSync(count:number,shortest:boolean):VideoJoinSync{
 return Object.freeze({inputs:Object.freeze(Array.from({length:count},()=>Object.freeze({sync:1,before:'stop' as const,after:shortest?'stop' as const:'infinity' as const}))),clock:'sync' as const});
}
const positive=(base:Rational)=>typeof base.num==='bigint'&&typeof base.den==='bigint'&&base.num>0n&&base.den>0n&&base.num<=2147483647n&&base.den<=2147483647n;
/** Validates a profile against the input count: one entry per input, integer sync levels with at least one nonzero. */
export function checkJoinSync(profile:VideoJoinSync,count:number):VideoJoinSync{
 if(!profile||!Array.isArray(profile.inputs)||profile.inputs.length!==count||!['sync','first'].includes(profile.clock)||profile.refuseSyncTimeBase!==undefined&&(profile.clock!=='first'||typeof profile.refuseSyncTimeBase!=='string')||profile.inputs.some(input=>!Number.isSafeInteger(input.sync)||input.sync<0||!['stop','null'].includes(input.before)||!['infinity','stop','null'].includes(input.after))||!profile.inputs.some(input=>input.sync>0))throw new Error('Invalid join synchronization profile');
 return profile;
}
function syncTimeBase(profile:VideoJoinSync,bases:readonly Rational[]):Readonly<Rational>{
 checkJoinSync(profile,bases.length);const synced=bases.filter((_,index)=>profile.inputs[index]!.sync>0);
 if(synced.length===1){const base=synced[0]!;if(!positive(base))throw new Error('Unsupported synchronization time base');return Object.freeze({num:base.num,den:base.den});}
 return synchronizationTimeBase(synced);
}
/** Refuses, with the profile's refuseSyncTimeBase message, input time bases whose framesync time base differs from the
 * first input's; profiles without the message accept every pair. */
export function checkJoinClock(profile:VideoJoinSync,bases:readonly Rational[]):void{
 if(profile.refuseSyncTimeBase===undefined)return;
 const sync=syncTimeBase(profile,bases),first=bases[0]!;
 if(sync.num*first.den!==first.num*sync.den)throw new VideoFilterParseError(profile.refuseSyncTimeBase,1,'unsupported-filter');
}
/** ff_framesync_configure: the av_gcd_q time base of the inputs with a nonzero sync level; one such input keeps its own. */
export function joinSyncTimeBase(profile:VideoJoinSync,bases:readonly Rational[]):Readonly<Rational>{
 checkJoinClock(profile,bases);return syncTimeBase(profile,bases);
}
/** The output link time base of a join: the framesync time base, or the first input's. */
export function joinOutputTimeBase(profile:VideoJoinSync,bases:readonly Rational[]):Readonly<Rational>{
 return profile.clock==='first'?(checkJoinClock(profile,bases),Object.freeze({...bases[0]!})):joinSyncTimeBase(profile,bases);
}
/** The output pts of one event: vf_stack keeps the framesync pts; vf_overlay's ff_framesync_dualinput_get rescales it with
 * av_rescale_q (AV_ROUND_NEAR_INF, no PASS_MINMAX) into the first input's time base. */
export function joinOutputPts(profile:VideoJoinSync,pts:bigint,syncTimeBase:Rational,firstTimeBase:Rational):bigint{
 return profile.clock==='first'?rescaleQRounding(pts,syncTimeBase,firstTimeBase,AV_ROUND_NEAR_INF):pts;
}
/** The profile of one join node: the descriptor's joinSync, or vf_stack's with the step's shortest flag. */
export function resolveJoinSync(op:{joinSync?(step:never,inputs:number):VideoJoinSync},step:{readonly shortest?:boolean},count:number):VideoJoinSync{
 return checkJoinSync(op.joinSync?op.joinSync(step as never,count):stackJoinSync(count,step.shortest===true),count);
}
