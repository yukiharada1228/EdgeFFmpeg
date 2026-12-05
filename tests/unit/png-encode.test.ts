import {readFileSync} from 'node:fs';
import {it,expect} from 'vitest';
import {encodePng,decodePng,encodeQoi,decodeQoi} from '@edge-ffmpeg/avcodec';
import {pngEncoderFrame,pngEncoderFormats,pngEncoderWire} from '../helpers/png-encode-cases.js';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
const options={module,maxFrameBytes:1048576,maxPacketBytes:1048576};
function account(){let live=0,peak=0;return {reserve:(size:number)=>{live+=size;peak=Math.max(peak,live);return()=>{live-=size;};},get live(){return live;},get peak(){return peak;}};}
it.each(pngEncoderFormats)('roundtrips PNG encoder %s with Adam7 predictors strides palette alpha and owned clocks',async format=>{
 for(const interlace of [false,true])for(const prediction of [0,1,2,3,4,5] as const){
  const b=account(),frame=pngEncoderFrame(format,9,9,true,7),raw=pngEncoderWire(frame),pts=structuredClone(frame.pts);
  const pending=encodePng(frame,{...options,interlace,prediction,reserveExternalMemory:b.reserve});for(const plane of frame.planes)plane.fill(0);const mutablePts=frame.pts as {value:bigint;timeBase:{num:bigint;den:bigint}};mutablePts.value=0n;mutablePts.timeBase.num=0n;
  const packet=await pending;expect(packet.pts).toBe(pts!.value);expect(packet.timeBase).toEqual(pts!.timeBase);expect(b.live).toBe(0);expect(b.peak).toBeGreaterThan(8388608);
  const decoded=await decodePng(packet,{maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:4194304}),actual=pngEncoderWire(decoded);
  if(format==='monob'&&interlace){for(let y=0;y<9;y++)raw[y*2+1]=raw[y*2+1]!&128;}
  expect(actual).toEqual(raw);
 }
});
it('rejects encoder budgets and invalid storage before taking memory leases',async()=>{
 const frame=pngEncoderFrame('rgba',9,9),b=account();
 for(const change of [{maxFrameBytes:1},{prediction:6},{dpi:1,dpm:1},{compressionLevel:0.5}])await expect(encodePng(frame,{...options,...change,reserveExternalMemory:b.reserve} as Parameters<typeof encodePng>[1])).rejects.toThrow();
 frame.linesizes[0]=1;await expect(encodePng(frame,{...options,reserveExternalMemory:b.reserve})).rejects.toThrow('storage');expect(b.live).toBe(0);expect(b.peak).toBe(0);
});
it('releases encoder and compressor leases on packet overflow and cancellation',async()=>{
 const frame=pngEncoderFrame('rgba',257,9),b=account();await expect(encodePng(frame,{...options,maxPacketBytes:100,reserveExternalMemory:b.reserve})).rejects.toThrow('packet exceeds budget');expect(b.live).toBe(0);
 const controller=new AbortController(),pending=encodePng(frame,{...options,reserveExternalMemory:b.reserve,signal:controller.signal});controller.abort(new Error('stop encode'));await expect(pending).rejects.toThrow('stop encode');expect(b.live).toBe(0);
});

it('encodes linear QOI decoder metadata as PNG without changing pixels',async()=>{
 const frame={...pngEncoderFrame('rgba',9,9),metadata:{colorTransfer:'linear'}},qoi=encodeQoi(frame,{maxFrameBytes:1048576,maxPacketBytes:1048576,maxResidentBytes:4194304}),decoded=decodeQoi(qoi,{maxFrameBytes:1048576,maxPacketBytes:1048576,maxResidentBytes:4194304}),b=account(),png=await encodePng(decoded,{...options,reserveExternalMemory:b.reserve}),roundtrip=await decodePng(png,{maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:4194304});
 expect(pngEncoderWire(roundtrip)).toEqual(pngEncoderWire(frame));expect(b.live).toBe(0);
});
it('rejects unsupported PNG transfer metadata before taking memory leases',async()=>{
 const b=account();for(const colorTransfer of ['srgb',-1,2147483648,Infinity,1.5,null,{},false])await expect(encodePng({...pngEncoderFrame('rgba',9,9),metadata:{colorTransfer}},{...options,reserveExternalMemory:b.reserve})).rejects.toThrow('color transfer');expect(b.peak).toBe(0);
});

it('validates PNG color primaries and range before taking memory leases',async()=>{
 const b=account();for(const metadata of [{colorPrimaries:-1},{colorPrimaries:2147483648},{colorPrimaries:Infinity},{colorPrimaries:1.5},{colorPrimaries:null},{colorRange:-1},{colorRange:2147483648},{colorRange:null},{colorRange:'1'}])await expect(encodePng({...pngEncoderFrame('rgba',9,9),metadata},{...options,reserveExternalMemory:b.reserve})).rejects.toThrow(/color (primaries|range)/);expect(b.peak).toBe(0);
});
it('snapshots PNG color tags before asynchronous compression',async()=>{
 const metadata={colorPrimaries:9,colorTransfer:16,colorRange:1},frame={...pngEncoderFrame('rgba',9,9),metadata},b=account(),expected=await encodePng(frame,{...options,reserveExternalMemory:b.reserve}),pending=encodePng(frame,{...options,reserveExternalMemory:b.reserve});metadata.colorPrimaries=1;metadata.colorTransfer=13;metadata.colorRange=2;expect((await pending).data).toEqual(expected.data);expect(b.live).toBe(0);
});

it('releases PNG color header reservations when the packet budget cannot fit the tags',async()=>{
 const b=account();await expect(encodePng({...pngEncoderFrame('rgba',1,1),metadata:{colorPrimaries:9,colorTransfer:16,colorRange:1}},{...options,maxPacketBytes:100,reserveExternalMemory:b.reserve})).rejects.toThrow('packet exceeds budget');expect(b.live).toBe(0);expect(b.peak).toBeGreaterThan(0);
});
