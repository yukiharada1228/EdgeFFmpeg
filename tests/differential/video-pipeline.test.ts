import {spawnSync} from 'node:child_process';
import {it,expect} from 'vitest';
import {createVideoCheckpointPipeline} from '@edge-ffmpeg/avformat';
import {lowColorSources,videoPipelineCases,videoPbmPipelineCases} from '../helpers/video-pipeline-cases.js';
import type {VideoPipelineCase} from '../helpers/video-pipeline-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
async function compare(rows:VideoPipelineCase[]){for(const row of rows){const c=row.config,native=spawnSync('.build/reference/ffmpeg',['-v','error',...(c.arithmetic==='scalar'?['-cpuflags','0']:[]),'-f','rawvideo','-pixel_format',c.inputPixelFormat,'-video_size',`${c.width}x${c.height}`,'-framerate',c.frameRate,'-i','pipe:0','-vf',c.filter,'-c:v',c.codec,'-pix_fmt',c.outputPixelFormat,...(c.bitexact?['-bitexact']:[]),'-f',c.format,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152});expect(native.status,row.name+String(native.stderr)).toBe(0);
 for(const unitFrames of [1,2,3]){let maxRead=0;const input={size:BigInt(row.bytes.length),async readAt(at:bigint,length:number){maxRead=Math.max(maxRead,length);return row.bytes.subarray(Number(at),Number(at)+Math.min(17,length));}},component=createVideoCheckpointPipeline({...c,unitFrames},input);let state=await component.create(),position={revision:0,inputPosition:'0',outputPosition:'0'};const chunks:Uint8Array[]=[];expect(component.verify(state,position)).toBe(true);
 while(!state.finished){const unit=await component.process(state,position),output=unit.output??new Uint8Array();chunks.push(output);position={revision:position.revision+1,inputPosition:unit.inputPosition,outputPosition:String(BigInt(position.outputPosition)+BigInt(output.length))};expect(component.verify(state,position)).toBe(true);const bytes=component.serialize(state);expect(bytes.length).toBeLessThanOrEqual(component.plan.stateBytes);component.dispose(state);state=await component.restore(bytes,position);bytes.fill(0);}
 const bytes=component.serialize(state);await component.validateFinal(bytes,BigInt(position.outputPosition));expect(BigInt(position.outputPosition)).toBe(component.plan.outputBytes);expect(position.revision).toBe(component.plan.units);expect(maxRead).toBeLessThanOrEqual(c.limits.maxReadBytes);expect(Buffer.concat(chunks.map(p=>Buffer.from(p))),`${row.name} unitFrames${unitFrames}`).toEqual(native.stdout);component.dispose(state);
 }
}return rows.length;}
it.each(lowColorSources)('matches Native raw/image2pipe/framecrc pipeline continuation from %s',async source=>{expect(await compare(videoPipelineCases(source))).toBe(42);});
it.each(['gray','rgb24','monow'])('matches Native checkpointed PBM encoding from %s',async source=>{expect(await compare(videoPbmPipelineCases(source))).toBe(48);});
