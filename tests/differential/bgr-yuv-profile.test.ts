import {it,expect,beforeAll,afterAll} from 'vitest';
import {spawnSync} from 'node:child_process';
import {convertVideoFrame} from '@edge-ffmpeg/swscale';
import {pngEncoderWire} from '../helpers/png-encode-cases.js';
import {bgrYuvCases} from '../helpers/bgr-yuv-cases.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
const arithmetic=referencePixelArithmetic();beforeAll(()=>{localReferenceIdentity();});afterAll(()=>{localReferenceIdentity();});
it.each(bgrYuvCases)('matches Native BGR YUV420 prefix and padded input $name',row=>{
 const before=row.frame.planes[0]!.slice(),native=spawnSync('.build/reference/ffmpeg',['-v','error',...(row.scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format','bgr24','-video_size',`${row.width}x${row.height}`,'-i','pipe:0','-pix_fmt',row.target,'-c:v','rawvideo','-f','rawvideo','pipe:1'],{input:row.wire,timeout:10000,maxBuffer:1048576});expect(native.status,String(native.stderr)).toBe(0);const output=convertVideoFrame(row.frame,row.target,{maxFrameBytes:1048576,maxStateBytes:1048576,arithmetic:row.scalar?'scalar':arithmetic});expect(Buffer.from(pngEncoderWire(output))).toEqual(native.stdout);expect(row.frame.planes[0]).toEqual(before);expect(output.planes[0]!.buffer).not.toBe(row.frame.planes[0]!.buffer);
});
