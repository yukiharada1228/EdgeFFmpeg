import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {decodePng} from '@edge-ffmpeg/avcodec';
import {pngCase} from '../helpers/png-cases.js';
import {hasPngReferencePin,pinnedPngReference} from '../helpers/png-reference.js';
const binary=hasPngReferencePin?pinnedPngReference():'';
it.skipIf(!hasPngReferencePin)('matches 56 Native PNG packed-row padding cases across Adam7 and all predictors',async()=>{
 let comparisons=0;
 for(const [type,depth]of [[0,1],[0,2],[0,4],[3,1],[3,2],[3,4],[3,8]])for(const width of [3,9])for(const interlace of [0,1])for(const filter of [0,5]){
  const row=pngCase(width,7,depth!,type!,interlace,filter,false,7,true),frame=await decodePng({streamIndex:0,data:row.data,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1},{maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:4194304}),native=spawnSync(binary,['-v','error','-f','image2pipe','-c:v','png','-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt',frame.pixelFormat,'-f','rawvideo','pipe:1'],{input:row.data,timeout:5000});expect(native.status,row.name+String(native.stderr)).toBe(0);expect(Buffer.concat(frame.planes),row.name).toEqual(native.stdout);comparisons++;
 }
 expect(comparisons).toBe(56);
});
