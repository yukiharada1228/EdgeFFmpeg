import {expect,it} from 'vitest';import {decodeImaWavBlock,ImaWavError} from '@edge-ffmpeg/avcodec';
const data=()=>Uint8Array.from([0,0,0,0,17,17,17,17]);
const packet=(bytes=data())=>({data:bytes,streamIndex:0,pts:-7n,dts:-7n,duration:999n,timeBase:{num:1n,den:1000n},flags:1});
const format={channels:1,sampleRate:8000,bitsPerCode:4 as const};
it('owns output planes and retains them across independent blocks without mutating encoded input',()=>{
 const source=data(),original=source.slice(),first=decodeImaWavBlock(packet(source),format,{maxFrameBytes:18});const bytes=first.frame.planes[0]!.slice();expect(source).toEqual(original);source[0]=127;
 const second=decodeImaWavBlock(packet(source),format,{maxFrameBytes:18});expect(first.frame.planes[0]).toEqual(bytes);expect(first.frame.planes[0]!.buffer).not.toBe(source.buffer);expect(second.frame.planes[0]!.buffer).not.toBe(first.frame.planes[0]!.buffer);expect(second.frame.planes[0]).not.toEqual(first.frame.planes[0]);expect(original).toEqual(data());
});
it('preserves packet clock by value and derives duration from the block rather than packet metadata',()=>{const p=packet(),result=decodeImaWavBlock(p,format,{maxFrameBytes:18});expect(result.frame).toMatchObject({samples:9,channelLayout:'mono',sampleFormat:'s16p',pts:{value:-7n,timeBase:{num:1n,den:1000n}}});p.timeBase.den=1n;expect(result.frame.pts!.timeBase.den).toBe(1000n);});
it('respects an encoded subarray byte offset',()=>{const source=new Uint8Array(32);source.set(data(),9);const a=decodeImaWavBlock(packet(source.subarray(9,17)),format,{maxFrameBytes:18}),b=decodeImaWavBlock(packet(),format,{maxFrameBytes:18});expect(a).toEqual(b);});
it.each([0,17,NaN,Infinity,-1])('refuses output allocation outside the caller limit %s',maxFrameBytes=>{expect(()=>decodeImaWavBlock(packet(),format,{maxFrameBytes})).toThrow(expect.objectContaining({code:'resource-limit'}));});
it('preserves an already-aborted signal reason before decoding',()=>{const controller=new AbortController(),reason=Error('cancel IMA');controller.abort(reason);expect(()=>decodeImaWavBlock(packet(),format,{maxFrameBytes:18,signal:controller.signal})).toThrow(reason);});
it.each([{channels:0},{channels:3},{sampleRate:0},{sampleRate:Infinity},{bitsPerCode:1},{bitsPerCode:6},{blockAlign:-1}])('refuses invalid format policy %j',extra=>{expect(()=>decodeImaWavBlock(packet(),{...format,...extra} as typeof format,{maxFrameBytes:1024})).toThrow(ImaWavError);});
it('rejects invalid packet clocks before conversion',()=>{expect(()=>decodeImaWavBlock({...packet(),timeBase:{num:0n,den:1n}},format,{maxFrameBytes:18})).toThrow(expect.objectContaining({code:'invalid-data'}));});
