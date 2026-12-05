import {runCheckpointThreads} from '../helpers/checkpoint-thread-runner.js';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import type {VideoCheckpointPipelineLimits} from '@edge-ffmpeg/avformat';
export default {async fetch(request:Request){const row=await request.json() as {argv:string[];bytes:number[];arithmetic:PixelArithmetic;limits:VideoCheckpointPipelineLimits};return new Response(await runCheckpointThreads(row.argv,Uint8Array.from(row.bytes),row.arithmetic,row.limits));}};
