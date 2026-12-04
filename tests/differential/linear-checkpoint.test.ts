import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {compileVideoFilterChain} from '@edge-ffmpeg/avfilter';
import {lowColorSources,linearCheckpointCases} from '../helpers/linear-checkpoint-cases.js';
import {pngEncoderWire} from '../helpers/png-encode-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();const limits={maxStateBytes:1048576,maxCheckpointBytes:1048576,maxFrameBytes:1048576};
it.each(lowColorSources)('resumes the complete linear video plan as Native from %s',source=>{const rows=linearCheckpointCases(source);expect(rows).toHaveLength(14);for(const row of rows){const arithmetic=row.scalar?'scalar' as const:process.arch==='arm64'?'aarch64' as const:'x86_64' as const,compiler=compileVideoFilterChain(row.filter),fresh=()=>compiler.plan(source,9,9,{outputPixelFormat:row.target,arithmetic}),native=spawnSync('.build/reference/ffmpeg',['-v','error',...(row.scalar?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',source,'-s','9x9','-i','pipe:0','-vf',row.filter,'-pix_fmt',row.target,'-f','rawvideo','pipe:1'],{input:row.bytes,timeout:5000});expect(native.status,String(native.stderr)).toBe(0);
 for(const split of [1,2,3]){let plan=fresh();const chunks:Uint8Array[]=[];for(let i=0;i<4;i++){if(i===split){const bytes=plan.checkpoint(limits);plan.dispose();plan=fresh();plan.restore(bytes,{...limits,expectedFrames:BigInt(split)});expect(plan.checkpoint(limits)).toEqual(bytes);bytes.fill(0);}const frame={...row.frames[i]!,pts:{value:9007199254740993n+BigInt(i),timeBase:{num:1001n,den:30000n}}},out=plan.apply(frame,limits);expect([out.width,out.height,out.pixelFormat]).toEqual([row.dw,row.dh,row.target]);expect(out.pts).toEqual(frame.pts);chunks.push(pngEncoderWire(out));}expect(plan.frames).toBe(4n);expect(Buffer.concat(chunks.map(p=>Buffer.from(p))),`${row.name} split${split}`).toEqual(native.stdout);plan.dispose();}
}});
