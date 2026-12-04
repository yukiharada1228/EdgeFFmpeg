import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {openPbmStream,frameCrcChecksum,ffmpegReferenceMuxerSoftware} from '@edge-ffmpeg/containers';
import {pbmCase} from '../helpers/pbm-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
it('matches Native concatenated P4 packet boundaries clocks and complete framecrc',async()=>{
 const input=Buffer.concat([0,1,3,7,8,9].map(variant=>pbmCase(9,9,variant).data));
 for(const rate of [{num:25n,den:1n},{num:30000n,den:1001n}])for(const bitexact of [false,true]){
  const native=spawnSync('.build/reference/ffmpeg',['-v','error','-f','image2pipe','-c:v','pbm','-framerate',`${rate.num}/${rate.den}`,'-i','pipe:0','-c:v','copy',...(bitexact?['-bitexact']:[]),'-f','framecrc','pipe:1'],{input,timeout:5000});expect(native.status,String(native.stderr)).toBe(0);
  let actual=(bitexact?'':`#software: ${ffmpegReferenceMuxerSoftware}\n`)+`#tb 0: ${rate.den}/${rate.num}\n#media_type 0: video\n#codec_id 0: pbm\n#dimensions 0: 9x9\n#sar 0: 0/1\n`,count=0;
  for await(const packet of openPbmStream({size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,3));}},{frameRate:rate,maxPacketBytes:1048576,maxReadBytes:7})){const stamp=String(packet.pts).padStart(10);actual+=`0, ${stamp}, ${stamp}, ${String(packet.duration).padStart(8)}, ${String(packet.data.length).padStart(8)}, 0x${frameCrcChecksum(packet.data).toString(16).padStart(8,'0')}\n`;count++;}
  expect(actual).toBe(native.stdout.toString());expect(count).toBe(6);
 }
});
