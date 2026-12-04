import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {decodePng} from '@edge-ffmpeg/avcodec';
import {pngLocoCase,pngLocoGroups} from '../helpers/png-loco-cases.js';
import {hasPngReferencePin,pinnedPngReference} from '../helpers/png-reference.js';
const binary=hasPngReferencePin?pinnedPngReference():'',options={maxFrameBytes:1048576,maxPacketBytes:1048576,maxInflatedBytes:1048576,maxResidentBytes:4194304};
it.skipIf(!hasPngReferencePin).each(pngLocoGroups)('matches Native LOCO PNG $name across prediction and geometry',async group=>{
 let count=0;for(const [width,height]of [[1,1],[3,5],[9,9]])for(const filter of [0,1,2,3,4,5]){
 const row=pngLocoCase(width!,height!,group.depth,group.type,group.interlace,filter,group.transparency),frame=await decodePng({streamIndex:0,data:row.data,pts:11n,dts:11n,duration:1n,timeBase:{num:1n,den:25n},flags:1},options),native=spawnSync(binary,['-v','error','-f','image2pipe','-c:v','png','-i','pipe:0','-frames:v','1','-c:v','rawvideo','-pix_fmt',frame.pixelFormat,'-f','rawvideo','pipe:1'],{input:row.data,timeout:5000});
 expect(native.status,row.name+String(native.stderr)).toBe(0);expect(Buffer.concat(frame.planes),row.name).toEqual(native.stdout);count++;
 }expect(count).toBe(18);
},30000);
