import {expect,it} from 'vitest';
import {acceptAdtsInput} from '../../packages/avformat/src/aac-decode.js';
import type {BackendContext} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';

/** A reader that refuses single reads above `cap` bytes, like the Node filesystem with a small maxReadBytes. */
function cappedReader(bytes:Uint8Array,cap:number){
  const reads:number[]=[];
  return {reads,reader:Object.freeze({size:BigInt(bytes.length),readAt:async(offset:bigint,length:number)=>{
    if(length>cap)throw new RangeError('Invalid Node read range');reads.push(length);return bytes.slice(Number(offset),Number(offset)+length);}})};
}
/** Naive ADTS frame: sync word, AAC LC, 44100 Hz, stereo, frame_length covering the 7-byte header plus payload. */
function adtsFrame(payload:number){
  const length=7+payload,frame=new Uint8Array(length);
  frame.set([0xff,0xf1,(1<<6)|(4<<2),(2<<6)|(length>>11),(length>>3)&0xff,((length&7)<<5)|0x1f,0xfc]);return frame;
}
const command=(url:string):ParsedCommand=>({global:[],inputs:[{url,options:[]}],outputs:[{url:'/out.wav',options:[]}]});
const context=(maxBufferBytes:number)=>({signal:new AbortController().signal,budget:{maxBufferBytes}}) as unknown as BackendContext;

it('reads the 2048-byte ADTS probe window in budget-sized pieces and scores the same bytes',async()=>{
  // Non-ADTS input larger than the window: every read stays within the 128-byte budget and the input is declined.
  const other=cappedReader(new Uint8Array(5000).map((_,i)=>(i*7)&0x7f),128);
  expect(await acceptAdtsInput(command('/a.nut'),context(128),other.reader)).toBeNull();
  expect(other.reads.reduce((sum,length)=>sum+length,0)).toBe(2048);expect(Math.max(...other.reads)).toBeLessThanOrEqual(128);
  // Three leading ADTS frames score 51 (adts_aac_probe) and are accepted through the same capped reads.
  const frames=[adtsFrame(300),adtsFrame(300),adtsFrame(300),adtsFrame(300),adtsFrame(300),adtsFrame(300),adtsFrame(300)];
  const adts=new Uint8Array(frames.reduce((sum,frame)=>sum+frame.length,0));let at=0;for(const frame of frames){adts.set(frame,at);at+=frame.length;}
  const accepted=cappedReader(adts,100);
  expect(await acceptAdtsInput(command('/a.aac'),context(100),accepted.reader)).toBe(accepted.reader);
  expect(Math.max(...accepted.reads)).toBeLessThanOrEqual(100);
  // Inputs shorter than the window read exactly their size.
  const short=cappedReader(adts.subarray(0,1000),4096);
  expect(await acceptAdtsInput(command('/s.aac'),context(4096),short.reader)).toBe(short.reader);expect(short.reads).toEqual([1000]);
});
