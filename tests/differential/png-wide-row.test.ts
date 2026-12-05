import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {encodePng} from '@edge-ffmpeg/avcodec';
import {pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {pngWideRowGroups,pngWideRowProfiles} from '../helpers/png-wide-row-cases.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
const binary=hasPngEncoderReferencePin?pinnedPngEncoderReference():'',module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
it.skipIf(!hasPngEncoderReferencePin).each(pngWideRowGroups)('matches complete Native PNG $name across segmented input and Adam7',async group=>{
 let count=0;for(const p of pngWideRowProfiles){const frame=pngEncoderFrame(group.format,group.width,group.height,true,7);let live=0;const actual=await encodePng(frame,{module,maxFrameBytes:8388608,maxPacketBytes:8388608,prediction:p.prediction,compressionLevel:p.level,interlace:p.interlace,reserveExternalMemory(size){live+=size;return()=>{live-=size;};}}),native=spawnSync(binary,['-v','error','-f','rawvideo','-pixel_format',group.format,'-video_size',group.width+'x'+group.height,'-i','pipe:0','-frames:v','1','-c:v','png','-pred',String(p.prediction),'-compression_level',String(p.level),...(p.interlace?['-flags','+ildct']:[]),'-f','image2pipe','pipe:1'],{input:pngEncoderWire(frame),timeout:15000,maxBuffer:16777216});expect(native.status,group.name+JSON.stringify(p)+String(native.stderr)).toBe(0);expect(Buffer.from(actual.data),group.name+JSON.stringify(p)).toEqual(native.stdout);expect(live).toBe(0);count++;}expect(count).toBe(4);
},60000);
