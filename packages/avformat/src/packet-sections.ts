import {ExecutionError} from '@edge-ffmpeg/core';
import {clipAudioPacketSections,audioPacketSectionSamplesForFrames} from '@edge-ffmpeg/avutil';
export type {AudioPacketSection} from '@edge-ffmpeg/avutil';
/** Preserve the execution-layer diagnostic while sharing exact packet arithmetic with filters. */
export const clipPacketSections:typeof clipAudioPacketSections=(...args)=>{
 try{return clipAudioPacketSections(...args);}catch(error){if(error instanceof RangeError)throw new ExecutionError('invalid-arguments',error.message);throw error;}
};
export const packetSectionSamplesForFrames:typeof audioPacketSectionSamplesForFrames=(...args)=>{
 try{return audioPacketSectionSamplesForFrames(...args);}catch(error){if(error instanceof RangeError)throw new ExecutionError('invalid-arguments',error.message);throw error;}
};
