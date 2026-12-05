import {convertVideoFrame} from '@edge-ffmpeg/swscale';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {pngEncoderWire} from '../helpers/png-encode-cases.js';
export default {async fetch(request:Request){const row=await request.json() as {width:number;height:number;data:number[];stride:number;target:string;arithmetic:PixelArithmetic};return new Response(pngEncoderWire(convertVideoFrame({width:row.width,height:row.height,pixelFormat:'bgr24',planes:[Uint8Array.from(row.data)],linesizes:[row.stride],pts:null,metadata:{}},row.target,{maxFrameBytes:1048576,maxStateBytes:1048576,arithmetic:row.arithmetic})));}};
