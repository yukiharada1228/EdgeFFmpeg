import {videoPixelFormatNames} from '@edge-ffmpeg/avutil';
import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pbmOutputSizeCases} from '../helpers/pbm-output-size-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let root='';
beforeAll(()=>{localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-pbm-output-size-'));});afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
it.each(pbmOutputSizeCases.map((row,caseId)=>({...row,caseId})))('case$caseId matches Native PBM output sizing $name',async row=>{
 const input=join(root,'input');writeFileSync(input,row.bytes);const before=row.before,after=row.after,native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i',input,...after,'pipe:1'],{timeout:10000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(native.signal).toBeNull();const parts:Uint8Array[]=[];let committed=false;const api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:process.arch==='arm64'?'aarch64':'x86_64'}),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxPendingPackets:8,maxCpuTimeMs:10000},filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){parts.push(data.slice());},async commit(){committed=true;},async abort(){parts.length=0;}};}}}),actual=await api.exec([...before,'-i','/input',...after,'/output']);expect(actual.exitCode,JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);if(native.status===0){expect(committed).toBe(true);expect(Buffer.concat(parts)).toEqual(native.stdout);}else{expect(committed).toBe(false);expect(parts).toHaveLength(0);}
},20000);

it('recognizes exactly the pinned Native descriptor names without requiring pixel storage',()=>{
 const native=spawnSync('.build/reference/ffmpeg',['-hide_banner','-pix_fmts'],{encoding:'utf8',timeout:10000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(native.status).toBe(0);const names=[...native.stdout.matchAll(/^[A-Z.]{5}\s+(\S+)\s+\d/gm)].map(match=>match[1]!);expect(names.length).toBeGreaterThan(200);expect([...names].sort()).toEqual([...videoPixelFormatNames].sort());
});
