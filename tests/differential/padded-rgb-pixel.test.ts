import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {resizeVideoFrame} from '@edge-ffmpeg/swscale';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let root='';beforeAll(()=>{localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-padded-'));});afterAll(()=>{try{localReferenceIdentity();}finally{rmSync(root,{recursive:true,force:true});}});
import {paddedRgbCases as rows} from '../helpers/padded-rgb-cases.js';
it.each(rows)('matches Native padded RGB $source/$target/$width/$height/$dw/$dh/$cpu',row=>{
 const bytes=Uint8Array.from({length:pixelLayout(row.source,row.width,row.height).bytes},(_,i)=>(i*37+29)%256),input=join(root,'input');writeFileSync(input,bytes);const native=spawnSync('.build/reference/ffmpeg',['-v','error',...(row.cpu==='scalar'?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',row.source,'-video_size',`${row.width}x${row.height}`,'-i',input,'-s',`${row.dw}x${row.dh}`,'-pix_fmt',row.target,'-f','rawvideo','pipe:1'],{timeout:5000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(native.status,String(native.stderr)).toBe(0);const frame=decodeRawVideo({streamIndex:0,data:bytes,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:row.source,width:row.width,height:row.height},{maxFrameBytes:1048576}),output=resizeVideoFrame(frame,row.dw,row.dh,{outputPixelFormat:row.target,arithmetic:row.cpu==='scalar'?'scalar':process.arch==='arm64'?'aarch64':'x86_64',maxFrameBytes:1048576,maxStateBytes:1048576});expect(Buffer.concat(output.planes)).toEqual(native.stdout);
});
