import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {decodePng} from '@edge-ffmpeg/avcodec';
import {pngCase,pngFormats} from '../helpers/png-cases.js';
import {hasPngReferencePin,pinnedPngReference} from '../helpers/png-reference.js';
const binary=hasPngReferencePin?pinnedPngReference():'';
const options={maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:4194304};
it.skipIf(!hasPngReferencePin).each(pngFormats)('matches Native PNG c%i depth%i across filters Adam7 palettes and transparent colors',async(type,depth)=>{
 let comparisons=0;
 for(const [width,height]of [[1,1],[3,5],[9,9]])for(const interlace of [0,1])for(const filter of [0,1,2,3,4,5])for(const transparency of type===3||type===2||type===0&&depth>1?[false,true]:[false]){
  const row=pngCase(width!,height!,depth,type,interlace,filter,transparency,7),frame=await decodePng({streamIndex:0,data:row.data,pts:11n,dts:11n,duration:1n,timeBase:{num:1n,den:25n},flags:1},options),native=spawnSync(binary,['-v','error','-f','image2pipe','-c:v','png','-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt',frame.pixelFormat,'-f','rawvideo','pipe:1'],{input:row.data,timeout:5000});
  expect(native.status,row.name+String(native.stderr)).toBe(0);expect(Buffer.concat(frame.planes),row.name).toEqual(native.stdout);expect(frame.width).toBe(width);expect(frame.height).toBe(height);expect(frame.pts).toEqual({value:11n,timeBase:{num:1n,den:25n}});comparisons++;
 }
 expect(comparisons).toBe((type===3||type===2||type===0&&depth>1?2:1)*36);
});
