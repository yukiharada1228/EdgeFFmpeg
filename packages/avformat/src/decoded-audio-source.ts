import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import type {ResourceContext} from '@edge-ffmpeg/core';
export interface DecodedAudioMetadata {
 readonly channels:number;readonly sampleRate:number;readonly bitsPerSample:number;
 readonly totalSamples:bigint;readonly maxBlockSamples:number;readonly channelLayout:string;readonly channelMask:bigint;
 readonly sampleFormat:'u8'|'s16'|'s32'|'s16p'|'fltp';readonly timeBase:Readonly<{num:bigint;den:bigint}>;
 readonly inputSeekTarget?:bigint;readonly sourceStartUs?:bigint;
}
export interface DecodedAudioSourceOptions {
 readonly resources:ResourceContext;readonly signal:AbortSignal;readonly maxFrameBytes:number;
 readonly maxReadBytes?:number;readonly maxBytesPerSample?:number;readonly inputSeekUs?:bigint;
}
/** A codec adapter owns its borrowed frames until next/return/close. */
export interface DecodedAudioSource extends AsyncIterableIterator<AudioFrameData> {
 prepare():Promise<DecodedAudioMetadata>;close():Promise<void>;readonly metadata:DecodedAudioMetadata|null;
}
