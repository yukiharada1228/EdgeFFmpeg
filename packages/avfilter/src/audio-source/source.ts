// SPDX-License-Identifier: LGPL-2.1-or-later
// Zero-input audio source filters (libavfilter asrc_sine.c, asrc_anullsrc.c, aeval.c aevalsrc). See ../../NOTICE-AUDIO-SOURCES
// and ../../NOTICE-AEVAL.
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import {AudioSourceError} from './options.js';
import {parseSine} from './sine.js';
import {parseAnullsrc} from './anullsrc.js';
import {parseAevalsrc} from './aevalsrc.js';

/** One frame the source emits: its sample count and pts in 1/sampleRate ticks (contiguous from zero). */
export interface AudioSourceFrameSize {readonly samples:number;readonly pts:bigint}
/** A running source. next() follows the filter's activate(): the next frame's size, or null once it signals EOF. */
export interface AudioSourceInstance {
 next():AudioSourceFrameSize|null;
 /** Writes the samples of the frame just sized, in call order (sine: packed s16 mono). Silence sources leave the buffer untouched. */
 render(samples:number,output:Int16Array):void;
 /** Planar double sources (aevalsrc, sampleFormat dblp): writes one plane per channel for the frame just sized, whose first sample is
  * `start` (its pts), in call order. */
 renderPlanar?(samples:number,start:bigint,outputs:readonly Float64Array[]):void;
}
export interface AudioSourceDefinition {
 readonly name:'sine'|'anullsrc'|'aevalsrc';
 readonly sampleRate:number;
 readonly channels:number;
 /** Native-order channel mask of the output layout. */
 readonly channelMask:bigint;
 /** The only sample format the source offers (query_formats), or null when it accepts any format (anullsrc: silence in the negotiated format). */
 readonly sampleFormat:'s16'|'dblp'|null;
 /** Total samples before EOF (the rescaled duration option), or null for an endless source. */
 readonly durationSamples:bigint|null;
 /** A fresh instance; planning and generation each run their own. onWarning receives Native's AV_LOG_WARNING texts. */
 create(onWarning?:(message:string)=>void):AudioSourceInstance;
}
export const audioSourceNames:readonly string[]=Object.freeze(['sine','anullsrc','aevalsrc']);
/** Source filters of the pinned build that are not ported; named in the refusal instead of a generic unknown-filter error. */
export const videoSourceNames:readonly string[]=Object.freeze(['allrgb','allyuv','cellauto','color','colorchart','colorspectrum','gradients','haldclutsrc','life','mandelbrot','nullsrc','pal75bars','pal100bars','rgbtestsrc','sierpinski','smptebars','smptehdbars','testsrc','testsrc2','yuvtestsrc','zoneplate']);
export const unportedAudioSourceNames:readonly string[]=Object.freeze(['afdelaysrc','afireqsrc','afirsrc','anoisesrc','hilbert','sinc','flite']);
export function isAudioSource(name:string):boolean {return audioSourceNames.includes(name);}
/** Parses one source token (`name` with its option string, as the graph parser splits it). */
export function parseAudioSource(name:string,options:string|null,numericProfile:ExpressionNumericProfile):AudioSourceDefinition {
 if(name==='sine')return parseSine(options,numericProfile);
 if(name==='anullsrc')return parseAnullsrc(options,numericProfile);
 if(name==='aevalsrc')return parseAevalsrc(options,numericProfile);
 throw new AudioSourceError('unsupported',`Unsupported audio source filter: ${name}`);
}
