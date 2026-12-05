import {it,expect,beforeAll,afterAll} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpOutputDurationCases} from '../helpers/bmp-thread-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
beforeAll(()=>{localReferenceIdentity();});afterAll(()=>{localReferenceIdentity();});
it.each(bmpOutputDurationCases)('matches Native BMP output duration $name',async row=>{
 const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(native.signal).toBeNull();const parts:Uint8Array[]=[];let committed=false;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){parts.push(data.slice());},async commit(){committed=true;},async abort(){parts.length=0;}};}}}),actual=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect(actual.exitCode,JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);if(native.status===0){expect(committed).toBe(true);expect(Buffer.concat(parts)).toEqual(native.stdout);}else{expect(committed).toBe(false);expect(parts).toHaveLength(0);}
},10000);
