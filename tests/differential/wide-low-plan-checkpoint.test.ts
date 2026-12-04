import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {decodeRawVideo,encodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterChain} from '@edge-ffmpeg/avfilter';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
pinnedReference();const binary=resolve('.build/reference/ffmpeg');
const groups=['ya8','gray16be','ya16be','rgb48be','rgba64be'].flatMap(source=>(['scalar',referencePixelArithmetic()] as const).flatMap(arithmetic=>[false,true].map(down=>({source,destination:'pal8',arithmetic,down}))));
it.each(groups.map(row=>({...row,mode:row.arithmetic==='scalar'?'scalar':'default'})))('preserves Native wide palette error diffusion across complete filter plan checkpoint $source $destination $mode down$down',({source,destination,arithmetic,down})=>{
 const width=down?8:5,height=down?6:3,outWidth=down?2:7,outHeight=down?3:9,layout=pixelLayout(source,width,height),frames=[0,1,2,3].map(seed=>{const data=Uint8Array.from({length:layout.bytes},(_,i)=>(i*37+seed*61+(i%7?0:128))&255);return decodeRawVideo({streamIndex:0,data,pts:BigInt(seed),dts:BigInt(seed),duration:1n,timeBase:{num:1n,den:25n},flags:1},{width,height,pixelFormat:source},{maxFrameBytes:65536});}),options={maxFrameBytes:65536,maxStateBytes:65536,arithmetic,outputPixelFormat:destination},wire=(frame:typeof frames[number])=>encodeRawVideo(frame,{num:25n,den:1n},{maxFrameBytes:65536}).data,native=spawnSync(binary,['-v','error',...(arithmetic==='scalar'?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-video_size',`${width}x${height}`,'-i','pipe:0','-vf',`scale=${outWidth}:${outHeight}`,'-pix_fmt',destination,'-frames:v','4','-f','rawvideo','pipe:1'],{input:Buffer.concat(frames.map(wire)),timeout:5000});expect(native.status,String(native.stderr)).toBe(0);
 for(const cut of [1,2,3]){const fresh=()=>compileVideoFilterChain(`scale=${outWidth}:${outHeight}`).plan(source,width,height,{outputPixelFormat:destination,arithmetic}),before=fresh(),after=fresh();try{const chunks:Uint8Array[]=[];for(let i=0;i<cut;i++)chunks.push(wire(before.apply(frames[i]!,options)));const saved=before.checkpoint({maxStateBytes:65536,maxCheckpointBytes:65536});after.restore(saved,{maxStateBytes:65536,maxCheckpointBytes:65536,expectedFrames:BigInt(cut)});for(let i=cut;i<frames.length;i++)chunks.push(wire(after.apply(frames[i]!,options)));expect(Buffer.concat(chunks),'cut'+cut).toEqual(native.stdout);expect(after.frames).toBe(4n);}finally{before.dispose();after.dispose();}}
});
