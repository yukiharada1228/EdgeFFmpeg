import {iccCheckpointCases} from '../helpers/png-icc-checkpoint-cases.js';
import {it,expect,beforeAll,afterAll} from 'vitest';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {iccCheckpointFrames,iccCheckpointEncode,colorCheckpointPlan,colorCheckpointSplits,colorCheckpointLimits as limits} from '../helpers/png-icc-checkpoint.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')),metadataModule=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-metadata-1.2.12.wasm.base64','utf8'),'base64')),arithmetic=process.arch==='arm64'?'aarch64':'x86_64';let binary='';
beforeAll(()=>{binary=verifyPngFilterReference();});afterAll(()=>{verifyPngFilterReference();});
it.each(iccCheckpointCases)('resumes complete Native ICC PNG bytes after each filter handoff $name',async row=>{
 const native=spawnSync(binary,['-v','error','-cpuflags','0','-threads:v',String(row.threads),'-f','image2pipe','-c:v','png','-i','pipe:0','-vf',row.filter,'-c:v','png','-f','image2pipe','pipe:1'],{input:row.bytes,timeout:15000,maxBuffer:1048576});expect(native.status,String(native.stderr)).toBe(0);const frames=await iccCheckpointFrames(row.bytes,metadataModule,row.threads);
 for(const split of colorCheckpointSplits){let plan=colorCheckpointPlan(row.filter,frames[0]!,arithmetic);const output:Uint8Array[]=[];try{for(const [i,frame]of frames.entries()){if(i===split){const state=plan.checkpoint(limits);expect(state.length).toBeLessThanOrEqual(plan.maxCheckpointBytes);plan.dispose();plan=colorCheckpointPlan(row.filter,frames[0]!,arithmetic);plan.restore(state,{...limits,expectedFrames:BigInt(i)});expect(plan.checkpoint(limits)).toEqual(state);state.fill(0);}output.push(await iccCheckpointEncode(plan.apply(frame,limits),module,metadataModule));}expect(plan.frames).toBe(35n);expect(Buffer.concat(output.map(Buffer.from)),row.name+' split'+split).toEqual(native.stdout);}finally{plan.dispose();}}
},60000);
