import {it,expect} from 'vitest';
import {probeBmpDimensions} from '@edge-ffmpeg/avcodec';
import {bmpFrameCrcCopyErrors,bmpFrameCrcCopyErrorInput} from '../helpers/bmp-framecrc-copy-errors.js';
const packet=(data:Uint8Array)=>({streamIndex:0,data,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1});
it('preserves Native dimensions established before pixel decoding fails',()=>{
 const expected=[[0,0],[0,0],[0,0],[3,3],[3,3],[0,0],[0,0],[3,3],[1000000,1],[0,0],[0,0],[3,3]];
 for(const [index,[offset,value,kind]]of bmpFrameCrcCopyErrors.entries()){
  const input=bmpFrameCrcCopyErrorInput(offset,value,kind);
  if(offset===18&&value===1000000)new DataView(input.buffer).setInt32(22,1,true);
  const dimensions=probeBmpDimensions(packet(input),{maxPacketBytes:4096});expect([dimensions.width,dimensions.height]).toEqual(expected[index]);
 }
});
it('bounds packet access and accepts cancellation without allocating pixels',()=>{
 expect(probeBmpDimensions(packet(new Uint8Array(13)),{maxPacketBytes:4096})).toEqual({width:0,height:0});
 const input=bmpFrameCrcCopyErrorInput(28,0,2);
 expect(()=>probeBmpDimensions(packet(input),{maxPacketBytes:input.length-1})).toThrow('packet size');
 expect(()=>probeBmpDimensions(packet(input),{maxPacketBytes:0})).toThrow('resource budget');
 const controller=new AbortController();controller.abort(new Error('cancelled dimension probe'));
 expect(()=>probeBmpDimensions(packet(input),{maxPacketBytes:4096,signal:controller.signal})).toThrow('cancelled dimension probe');
});
