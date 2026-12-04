import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {decodePbm,encodePbm} from '@edge-ffmpeg/avcodec';
import {pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {pbmCase,pbmSizes,pbmNumericCases} from '../helpers/pbm-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();const limits={maxFrameBytes:1048576,maxPacketBytes:1048576};
it.each(pbmSizes)('matches Native P1/P4 PBM %ix%i headers raster parity padding and P4 encoding',(width,height)=>{
 let count=0;
 for(let variant=0;variant<10;variant++){
  const row=pbmCase(width,height,variant),native=spawnSync('.build/reference/ffmpeg',['-v','error','-f','image2pipe','-c:v','pbm','-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt','monow','-f','rawvideo','pipe:1'],{input:row.data,timeout:5000}),frame=decodePbm({streamIndex:0,data:row.data,pts:9007199254740993n,dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},limits);
  expect(native.status,row.name+String(native.stderr)).toBe(0);expect(Buffer.from(pngEncoderWire(frame)),row.name).toEqual(native.stdout);expect(frame.pts?.value).toBe(9007199254740993n);count++;
 }
 const frame=pngEncoderFrame('monow',width,height,false,7),native=spawnSync('.build/reference/ffmpeg',['-v','error','-f','rawvideo','-pixel_format','monow','-video_size',`${width}x${height}`,'-i','pipe:0','-frames:v','1','-c:v','pbm','-f','image2pipe','pipe:1'],{input:pngEncoderWire(frame),timeout:5000}),actual=encodePbm(frame,limits);expect(native.status,String(native.stderr)).toBe(0);expect(Buffer.from(actual.data)).toEqual(native.stdout);expect(actual.pts).toBe(frame.pts!.value);expect(count).toBe(10);
});

it('matches Native PBM LP64 numeric narrowing and full 31-byte tokens',()=>{
 for(const row of pbmNumericCases()){
  const native=spawnSync('.build/reference/ffmpeg',['-v','error','-f','image2pipe','-c:v','pbm','-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt','monow','-f','rawvideo','pipe:1'],{input:row.data,timeout:5000}),frame=decodePbm({streamIndex:0,data:row.data,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1},limits);
  expect(native.status,row.name+String(native.stderr)).toBe(0);expect(frame.width).toBe(1);expect(Buffer.from(pngEncoderWire(frame))).toEqual(native.stdout);
 }
});
