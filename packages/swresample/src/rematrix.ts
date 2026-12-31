/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libswresample/rematrix.c and
 * rematrix_template.c (Copyright (C) 2011-2013 Michael Niedermayer), the custom-matrix branch of swri_rematrix_init and
 * swri_rematrix, plus the int_sample_fmt choice of swr_init (swresample.c) and the conversions of audioconvert.c that a
 * same-format, same-rate custom matrix or channel map runs through. See packages/swresample/NOTICE-CUSTOM-REMATRIX.
 */
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {AudioConversionError} from './convert.js';
import type {AudioConversionOptions,AudioSampleFormat,PackedSampleFormat} from './convert.js';
import {fusedMultiplyAdd} from './fma.js';
import type {RemixArithmetic} from './remix.js';
/** SWR_CH_MAX. */
export const customRematrixMaxChannels=64;
/** A swr_set_matrix call: `matrix[out][in]` gains, as doubles. The masks are the native-order layouts swr compares when it picks the
 * 5.1/7.1-to-stereo kernels (an unspecified order is the default layout for the count); null when the order is not native.
 */
export interface CustomRematrix {
  readonly matrix:readonly (readonly number[])[];
  readonly inputMask:bigint|null;
  readonly outputMask:bigint|null;
}
/** `arithmetic` selects whether the scalar float/double kernels round each product ('separate') or contract them into fused multiply-adds ('fused'). */
export interface CustomRematrixOptions extends AudioConversionOptions {readonly arithmetic?:RemixArithmetic;readonly channelLayout:string}
export type CustomRematrixInternalFormat='s16p'|'fltp'|'dblp';
const widths:Readonly<Record<PackedSampleFormat,number>>={u8:1,s16:2,s32:4,flt:4,dbl:8};
const packedOf=(format:string):PackedSampleFormat=>{
  const base=format.endsWith('p')?format.slice(0,-1):format;
  if(!Object.hasOwn(widths,base))throw new AudioConversionError('Unsupported audio sample format');
  return base as PackedSampleFormat;
};
/** swr_init for equal input and output formats and rates with a custom matrix: 16 bits or less to s16p, 4 bytes or less to fltp, else dblp. */
export function customRematrixInternalFormat(format:AudioSampleFormat):CustomRematrixInternalFormat {
  const base=packedOf(format);
  return widths[base]<=2?'s16p':widths[base]<=4?'fltp':'dblp';
}
const STEREO=3n,LAYOUT_5POINT1=0x60fn,LAYOUT_5POINT1_BACK=0x3fn,LAYOUT_7POINT1=0x63fn;
/** lrintf: the double argument converted to float, then rounded to nearest with ties to even. */
function lrintf(value:number):number {
  const single=Math.fround(value),low=Math.floor(single),fraction=single-low;
  return fraction<0.5?low:fraction>0.5?low+1:low%2===0?low:low+1;
}
const int16=(value:number)=>value<<16>>16;
const clipInt16=(value:number)=>value<-32768?-32768:value>32767?32767:value;
function validate(frame:AudioFrameData,options:AudioConversionOptions,outputs:number):{readonly base:PackedSampleFormat;readonly planar:boolean;readonly width:number} {
  options.signal?.throwIfAborted();
  const planar=frame.sampleFormat.endsWith('p'),base=packedOf(frame.sampleFormat),width=widths[base];
  if(!Number.isSafeInteger(frame.channels)||frame.channels<1||frame.channels>customRematrixMaxChannels||!Number.isSafeInteger(frame.samples)||frame.samples<1||!Number.isSafeInteger(frame.sampleRate)||frame.sampleRate<1)throw new AudioConversionError('Invalid audio dimensions');
  if(!Number.isSafeInteger(outputs)||outputs<1||outputs>customRematrixMaxChannels)throw new AudioConversionError('Invalid rematrix output channel count');
  if(frame.planes.length!==(planar?frame.channels:1))throw new AudioConversionError('Invalid audio plane dimensions');
  for(const plane of frame.planes)if(!(plane instanceof Uint8Array)||plane.length!==frame.samples*(planar?1:frame.channels)*width)throw new AudioConversionError('Invalid audio plane dimensions');
  const size=outputs*frame.samples*width;
  if(!Number.isSafeInteger(options.maxFrameBytes)||options.maxFrameBytes<1||!Number.isSafeInteger(size)||size>options.maxFrameBytes)throw new AudioConversionError('Rematrixed audio frame exceeds allocation limit');
  return {base,planar,width};
}
function allocate(frame:AudioFrameData,channels:number,width:number,planar:boolean):{readonly data:Uint8Array;readonly planes:Uint8Array[]} {
  const data=new Uint8Array(channels*frame.samples*width),bytes=frame.samples*width;
  return {data,planes:planar?Array.from({length:channels},(_,channel)=>data.subarray(channel*bytes,(channel+1)*bytes)):[data]};
}
/**
 * swr with a channel map and an unchanged layout (af_pan's pure gains): every output channel copies one input channel, or carries
 * the format's silence (0x80 for u8, zero otherwise) where the map is -1. The internal planar conversion of the same format is lossless,
 * so the samples are copied bit for bit. Output has `map.length` channels in the input's sample format.
 */
export function mapAudioChannels(frame:AudioFrameData,map:readonly number[],options:AudioConversionOptions&{readonly channelLayout:string}):AudioFrameData {
  const {base,planar,width}=validate(frame,options,map.length);
  if(map.some(index=>!Number.isInteger(index)||index<-1||index>=frame.channels))throw new AudioConversionError('Invalid channel map');
  const {data,planes}=allocate(frame,map.length,width,planar),silence=base==='u8'?0x80:0;
  for(const [channel,source]of map.entries()){
    options.signal?.throwIfAborted();
    if(source<0){if(silence){if(planar)planes[channel]!.fill(silence);else for(let sample=0;sample<frame.samples;sample++)data.fill(silence,(sample*map.length+channel)*width,(sample*map.length+channel+1)*width);}continue;}
    if(planar){planes[channel]!.set(frame.planes[source]!);continue;}
    const input=frame.planes[0]!;
    for(let sample=0;sample<frame.samples;sample++){const from=(sample*frame.channels+source)*width;data.set(input.subarray(from,from+width),(sample*map.length+channel)*width);}
  }
  return {...frame,channels:map.length,channelLayout:options.channelLayout,planes,pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}}};
}
type Kernel6or8='mix6to2'|'mix8to2'|null;
/** get_mix_any_func: stereo output from 5.1/5.1(back) or 7.1 input when the centre and LFE gains are shared and the cross terms are zero. */
function mixAny(rematrix:CustomRematrix):Kernel6or8 {
  const m=rematrix.matrix,at=(out:number,input:number)=>m[out]?.[input]??0;
  if(rematrix.outputMask!==STEREO)return null;
  const shared=at(0,2)===at(1,2)&&at(0,3)===at(1,3)&&!at(0,1)&&!at(0,5)&&!at(1,0)&&!at(1,4);
  if((rematrix.inputMask===LAYOUT_5POINT1||rematrix.inputMask===LAYOUT_5POINT1_BACK)&&shared)return 'mix6to2';
  if(rematrix.inputMask===LAYOUT_7POINT1&&shared&&!at(0,7)&&!at(1,6))return 'mix8to2';
  return null;
}
/**
 * swr_convert with a custom matrix (swr_set_matrix) between equal sample formats and rates: the input is converted to the internal
 * planar format (customRematrixInternalFormat), mixed by swri_rematrix, and converted back. Output has `matrix.length` channels in
 * the input's sample format and the given layout name; the input is not mutated.
 *
 * s16p uses the Q15 coefficients of swri_rematrix_init: error-diffused lrintf for the one- and two-input kernels and the 6/8-to-2 kernels
 * (clipping when a row's absolute sum exceeds 32768), plain lrintf without clipping for three or more inputs, all in wrapping 32-bit
 * integer arithmetic. fltp/dblp use float/double coefficients; `arithmetic: 'fused'` reproduces the multiply-add contraction of the
 * reference arm64 build, 'separate' (the default) rounds every product and sum. Non-finite float input is refused.
 */
export function rematrixAudioFrame(frame:AudioFrameData,rematrix:CustomRematrix,options:CustomRematrixOptions):AudioFrameData {
  const outputs=rematrix.matrix.length,{base,planar,width}=validate(frame,options,outputs);
  const arithmetic=options.arithmetic??'separate';
  if(arithmetic!=='separate'&&arithmetic!=='fused')throw new AudioConversionError('Unsupported remix arithmetic profile');
  const inputs=frame.channels,matrix=rematrix.matrix;
  if(matrix.some(row=>row.length!==inputs||row.some(gain=>typeof gain!=='number'||!Number.isFinite(gain))))throw new AudioConversionError('Invalid rematrix coefficients');
  const internal=customRematrixInternalFormat(frame.sampleFormat as AudioSampleFormat),samples=frame.samples;
  // The internal input and output buffers (postin, midbuf) are each one frame allocation.
  const internalWidth=internal==='s16p'?2:internal==='fltp'?4:8;
  if(Math.max(inputs,outputs)*samples*internalWidth>options.maxFrameBytes)throw new AudioConversionError('Rematrixed audio frame exceeds allocation limit');
  const views=frame.planes.map(plane=>new DataView(plane.buffer,plane.byteOffset,plane.byteLength));
  const offset=(channel:number,sample:number)=>(planar?sample:sample*inputs+channel)*width,view=(channel:number)=>views[planar?channel:0]!;
  // in_convert: the input format to the internal planar format (audioconvert.c CONV_FUNC).
  const source=Array.from({length:inputs},(_,channel)=>{
    options.signal?.throwIfAborted();
    const data=internal==='s16p'?new Int16Array(samples):internal==='fltp'?new Float32Array(samples):new Float64Array(samples),input=view(channel);
    for(let sample=0;sample<samples;sample++){
      const at=offset(channel,sample);
      data[sample]=base==='u8'?(input.getUint8(at)-0x80)<<8:base==='s16'?input.getInt16(at,true):base==='s32'?Math.fround(input.getInt32(at,true))/2147483648:base==='flt'?input.getFloat32(at,true):input.getFloat64(at,true);
      if(internal!=='s16p'&&!Number.isFinite(data[sample]!))throw new AudioConversionError('Non-finite rematrix input is not implemented');
    }
    return data;
  });
  // swri_rematrix_init: the inputs of each output row with a nonzero coefficient, in input order (matrix_ch).
  const used=matrix.map(row=>row.flatMap((gain,index)=>gain!==0?[index]:[]));
  const mixed=Array.from({length:outputs},()=>internal==='s16p'?new Int16Array(samples):internal==='fltp'?new Float32Array(samples):new Float64Array(samples));
  const kernel=mixAny(rematrix);
  if(internal==='s16p'){
    // native_matrix: Q15 with the rounding error carried along each row; matrix32: plain Q15 for the generic loop.
    const native=new Int32Array(outputs*inputs),plain=matrix.map(row=>row.map(gain=>lrintf(gain*32768)|0));let maxsum=0;
    for(let out=0;out<outputs;out++){
      let rem=0,sum=0;
      for(let input=0;input<inputs;input++){const target=matrix[out]![input]!*32768+rem,value=lrintf(target);native[out*inputs+input]=value;rem+=target-value;sum+=Math.abs(value);}
      maxsum=Math.max(maxsum,sum);
    }
    const store=maxsum<=32768?(value:number)=>int16(((value+16384)|0)>>15):(value:number)=>clipInt16(((value+16384)|0)>>15);
    const s=source as Int16Array[],o=mixed as Int16Array[];
    if(kernel){
      const n=kernel==='mix6to2'?6:8,c=(index:number)=>native[index]!;
      for(let i=0;i<samples;i++){
        if((i&4095)===0)options.signal?.throwIfAborted();
        const t=(Math.imul(s[2]![i]!,c(2))+Math.imul(s[3]![i]!,c(3)))|0;
        if(n===6){
          o[0]![i]=store((((t+Math.imul(s[0]![i]!,c(0)))|0)+Math.imul(s[4]![i]!,c(4)))|0);
          o[1]![i]=store((((t+Math.imul(s[1]![i]!,c(7)))|0)+Math.imul(s[5]![i]!,c(11)))|0);
        }else{
          o[0]![i]=store((((((t+Math.imul(s[0]![i]!,c(0)))|0)+Math.imul(s[4]![i]!,c(4)))|0)+Math.imul(s[6]![i]!,c(6)))|0);
          o[1]![i]=store((((((t+Math.imul(s[1]![i]!,c(9)))|0)+Math.imul(s[5]![i]!,c(13)))|0)+Math.imul(s[7]![i]!,c(15)))|0);
        }
      }
    }else for(let out=0;out<outputs;out++){
      options.signal?.throwIfAborted();
      const inputsUsed=used[out]!,target=o[out]!;
      if(inputsUsed.length===0)continue;
      if(inputsUsed.length===1){
        const input=inputsUsed[0]!;
        if(matrix[out]![input]===1){target.set(s[input]!);continue;}
        const coeff=native[out*inputs+input]!,from=s[input]!;
        for(let i=0;i<samples;i++)target[i]=store(Math.imul(coeff,from[i]!));
      }else if(inputsUsed.length===2){
        const [first,second]=inputsUsed as [number,number],c1=native[out*inputs+first]!,c2=native[out*inputs+second]!,a=s[first]!,b=s[second]!;
        for(let i=0;i<samples;i++)target[i]=store((Math.imul(c1,a[i]!)+Math.imul(c2,b[i]!))|0);
      }else{
        const coefficients=inputsUsed.map(input=>plain[out]![input]!),from=inputsUsed.map(input=>s[input]!);
        for(let i=0;i<samples;i++){let v=0;for(let j=0;j<from.length;j++)v=(v+Math.imul(from[j]![i]!,coefficients[j]!))|0;target[i]=int16(((v+16384)|0)>>15);}
      }
    }
  }else{
    const single=internal==='fltp',precision=single?24:53,round=single?Math.fround:(value:number)=>value;
    const coeff=(out:number,input:number)=>round(matrix[out]![input]!);
    const mul=(a:number,b:number)=>round(a*b),add=(a:number,b:number)=>round(a+b);
    const fma=arithmetic==='fused'?(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,precision):(a:number,b:number,c:number)=>add(mul(a,b),c);
    const finite=(value:number)=>{if(!Number.isFinite(value))throw new AudioConversionError('Non-finite rematrix arithmetic is not implemented');return value;};
    const s=source as (Float32Array|Float64Array)[],o=mixed as (Float32Array|Float64Array)[];
    if(kernel){
      // mix6to2/mix8to2 (row 0 supplies the shared centre and LFE gains): t = in2*c2 + in3*c3, then each side adds its own terms in order.
      const c=(index:number)=>round(matrix[Math.floor(index/inputs)]![index%inputs]!),n=kernel==='mix6to2'?6:8;
      const left=n===6?[[0,0],[4,4]]:[[0,0],[4,4],[6,6]],right=n===6?[[1,7],[5,11]]:[[1,9],[5,13],[7,15]];
      for(let i=0;i<samples;i++){
        if((i&4095)===0)options.signal?.throwIfAborted();
        const t=finite(fma(s[2]![i]!,c(2),finite(mul(s[3]![i]!,c(3)))));
        let l=t,r=t;
        for(const [input,index]of left)l=finite(fma(s[input!]![i]!,c(index!),l));
        for(const [input,index]of right)r=finite(fma(s[input!]![i]!,c(index!),r));
        o[0]![i]=l;o[1]![i]=r;
      }
    }else for(let out=0;out<outputs;out++){
      options.signal?.throwIfAborted();
      const inputsUsed=used[out]!,target=o[out]!;
      if(inputsUsed.length===0)continue;
      if(inputsUsed.length===1){
        const input=inputsUsed[0]!;
        if(matrix[out]![input]===1){target.set(s[input]!);continue;}
        const gain=coeff(out,input),from=s[input]!;
        for(let i=0;i<samples;i++)target[i]=finite(mul(gain,from[i]!));
      }else if(inputsUsed.length===2){
        // sum2: coeff1*in1 + coeff2*in2; the reference contracts the first product into the add.
        const [first,second]=inputsUsed as [number,number],c1=coeff(out,first),c2=coeff(out,second),a=s[first]!,b=s[second]!;
        for(let i=0;i<samples;i++)target[i]=finite(fma(c1,a[i]!,finite(mul(c2,b[i]!))));
      }else{
        // The generic loop: v starts at zero and accumulates in*coeff in input order.
        const coefficients=inputsUsed.map(input=>coeff(out,input)),from=inputsUsed.map(input=>s[input]!);
        for(let i=0;i<samples;i++){let v=0;for(let j=0;j<from.length;j++)v=finite(fma(from[j]![i]!,coefficients[j]!,v));target[i]=v;}
      }
    }
  }
  // out_convert: the internal planar format back to the input format.
  const {data,planes}=allocate(frame,outputs,width,planar),output=new DataView(data.buffer);
  for(let out=0;out<outputs;out++){
    options.signal?.throwIfAborted();
    const values=mixed[out]!;
    for(let sample=0;sample<samples;sample++){
      const at=(planar?out*samples+sample:sample*outputs+out)*width,value=values[sample]!;
      if(base==='u8')output.setUint8(at,(value>>8)+0x80);
      else if(base==='s16')output.setInt16(at,value,true);
      else if(base==='s32'){const scaled=Math.fround(value*2147483648),low=Math.floor(scaled),fraction=scaled-low,rounded=fraction<0.5?low:fraction>0.5?low+1:low%2===0?low:low+1;output.setInt32(at,rounded<-2147483648?-2147483648:rounded>2147483647?2147483647:rounded,true);}
      else if(base==='flt')output.setFloat32(at,value,true);
      else output.setFloat64(at,value,true);
    }
  }
  return {...frame,channels:outputs,channelLayout:options.channelLayout,planes,pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}}};
}
