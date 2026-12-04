import {monoResizeCases} from '../helpers/mono-resize-cases.js';
import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {resizeVideoFrame} from '@edge-ffmpeg/swscale';
import {monowTargets} from '../helpers/monow-cases.js';
import {pngEncoderWire} from '../helpers/png-encode-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
it.each(monowTargets)('matches Native packed monochrome bicubic input to %s',target=>{
 let cases=0;for(const {source,sw,sh,dw,dh,scalar,frame,bytes}of monoResizeCases(target)){
  const native=spawnSync('.build/reference/ffmpeg',['-v','error',...(scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${sw}x${sh}`,'-i','pipe:0','-vf',`scale=${dw}:${dh}`,'-c:v','rawvideo','-pix_fmt',target,'-f','rawvideo','pipe:1'],{input:bytes,timeout:5000}),actual=resizeVideoFrame(frame,dw!,dh!,{outputPixelFormat:target,arithmetic:scalar?'scalar':'aarch64',maxFrameBytes:1048576,maxStateBytes:1048576});expect(native.status,String(native.stderr)).toBe(0);expect(Buffer.from(pngEncoderWire(actual)),`${source} ${sw}x${sh} ${dw}x${dh} ${target} scalar${scalar}`).toEqual(native.stdout);cases++;
 }expect(cases).toBe(24);
});
