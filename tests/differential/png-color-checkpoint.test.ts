import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {pngColorSequenceCases} from '../helpers/png-color-decode-cases.js';
import {colorCheckpointFrames,colorCheckpointPlan,colorCheckpointLimits as limits,colorCheckpointSplits,colorCheckpointFilters} from '../helpers/png-color-checkpoint.js';
import {pngEncoderWire} from '../helpers/png-encode-cases.js';
import {hasPngFilterReference,verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
const available=hasPngFilterReference(),binary=available?verifyPngFilterReference():'',arithmetic=process.arch==='arm64'?'aarch64':'x86_64',rows=pngColorSequenceCases.filter(row=>row.threads===1).flatMap(row=>colorCheckpointFilters.map(filter=>({...row,filter,name:row.name+' '+filter})));
it.skipIf(!available).each(rows)('resumes Native palette color changes at every handoff $name',async row=>{
 const native=spawnSync(binary,['-v','error','-cpuflags','0','-threads:v','1','-f','image2pipe','-c:v','png','-i','pipe:0','-vf',row.filter,'-c:v','rawvideo','-f','rawvideo','pipe:1'],{input:row.bytes,timeout:10000,maxBuffer:1048576});expect(native.status,String(native.stderr)).toBe(0);const frames=await colorCheckpointFrames(row.bytes);
 for(const split of colorCheckpointSplits){let plan=colorCheckpointPlan(row.filter,frames[0]!,arithmetic);const output:Uint8Array[]=[];try{for(const [i,frame]of frames.entries()){if(i===split){const bytes=plan.checkpoint(limits);expect(bytes.length).toBeLessThanOrEqual(plan.maxCheckpointBytes);plan.dispose();plan=colorCheckpointPlan(row.filter,frames[0]!,arithmetic);plan.restore(bytes,{...limits,expectedFrames:BigInt(i)});expect(plan.checkpoint(limits)).toEqual(bytes);bytes.fill(0);}output.push(pngEncoderWire(plan.apply(frame,limits)));}expect(plan.frames).toBe(35n);expect(Buffer.concat(output.map(Buffer.from)),row.name+' split'+split).toEqual(native.stdout);}finally{plan.dispose();}}
},60000);
