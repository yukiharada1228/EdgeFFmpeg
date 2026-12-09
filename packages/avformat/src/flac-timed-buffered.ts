import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import type {AudioPadFormat} from '@edge-ffmpeg/avfilter';
import type {FlacTimePolicy} from './flac-wave-time.js';
import {resolveFlacTimePolicy} from './flac-wave-time.js';
import {trimFlacAudio} from './flac-wave-trim.js';
import {processFlacAudioFilters} from './flac-wave-filters.js';
import {selectClockedOutput} from './clocked-output.js';
import type {CompiledFlacAudioFilters,FlacAudioFilterOptions} from './flac-wave-filters.js';

/** Native input recording time precedes user buffering; output time selects the
 * resulting samples, including finite padding beyond the decoded source EOF.
 * The actual filtered EOF bounds output: a source total is never an output cap.
 */
export function processTimedBufferedFlac(frames:AsyncIterable<AudioFrameData>,compiled:CompiledFlacAudioFilters,time:FlacTimePolicy,format:AudioPadFormat,totalSamples:bigint|null,options:FlacAudioFilterOptions,sourceOriginSamples=0n,checkFiltered:(frames:AsyncIterable<AudioFrameData>)=>AsyncIterable<AudioFrameData>=frames=>frames):AsyncIterable<AudioFrameData>{
 const input=resolveFlacTimePolicy({input:time.input,output:{seek:0n,duration:null,stop:null}},format.sampleRate,totalSamples,sourceOriginSamples);
 const output=resolveFlacTimePolicy({input:{seek:0n,duration:null,stop:null},output:time.output},format.sampleRate,null,sourceOriginSamples);
 const trimmed=trimFlacAudio(frames,input,options);
 const filtered=checkFiltered(processFlacAudioFilters(trimmed,compiled,{...options,inputFormat:format}));
 // A timestamp-selecting chain keeps its filtered timestamps: output time follows them, as Native's output atrim and encoder do.
 if(compiled.clocked)return selectClockedOutput(filtered,{seek:time.output.seekSpecified?time.output.seek:null,duration:time.output.duration},options);
 return trimFlacAudio(filtered,output,options);
}
