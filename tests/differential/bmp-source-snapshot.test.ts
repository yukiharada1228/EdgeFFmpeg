import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpThreadCases} from '../helpers/bmp-thread-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
const bytes=bmpThreadCases[0]!.bytes;let root='';
beforeAll(()=>{localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-bmp-source-'));writeFileSync(join(root,'input'),bytes);});afterAll(()=>{try{localReferenceIdentity();}finally{rmSync(root,{recursive:true,force:true});}});
const rows=['bmp_pipe','image2pipe'].flatMap(format=>['copy','rawvideo','bmp'].flatMap(codec=>['probe','read','getter'].map(mutate=>({format,codec,mutate}))));
it.each(rows)('retains BMP source callbacks through $format/$codec/$mutate',async row=>{
 const before=['-f',row.format,'-c:v','bmp','-ss','0'],after=['-c:v',row.codec,'-r','50','-frames:v','2','-f','framecrc'],native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i',join(root,'input'),...after,'pipe:1'],{timeout:5000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(native.status,String(native.stderr)).toBe(0);let opens=0,commits=0,probes=0;const parts:Uint8Array[]=[],source={size:BigInt(bytes.length),async readAt(at:bigint,length:number){if(row.mutate==='read')replace();return bytes.subarray(Number(at),Number(at)+length);},async probeRead(){probes++;if(row.mutate==='probe')replace();}};
 function replace(){source.size=0n;source.readAt=async()=>{throw Error('reader replaced');};source.probeRead=async()=>{throw Error('probe replaced');};}
 if(row.mutate==='getter'){const probe=source.probeRead;Object.defineProperty(source,'probeRead',{get(){replace();return probe;},set(){}});}
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){expect(++opens).toBe(1);return source;},async openWrite(){return {async write(data){parts.push(data.slice());},async commit(){commits++;},async abort(){parts.length=0;}};}}}),result=await api.exec([...before,'-i','/input',...after,'/output']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(commits).toBe(1);expect(probes).toBe(1);expect(Buffer.concat(parts)).toEqual(native.stdout);
});
