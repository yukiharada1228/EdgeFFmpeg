import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {bmpFilterCases} from '../helpers/bmp-filter-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let root='';beforeAll(()=>{localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-bmp-time-'));});afterAll(()=>{try{localReferenceIdentity();}finally{rmSync(root,{recursive:true,force:true});}});
it.each(bmpFilterCases)('matches Native BMP filters $name',async row=>{
 const input=join(root,'input');writeFileSync(input,row.bytes);const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i',input,...row.after,'pipe:1'],{timeout:5000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(native.signal).toBeNull();const parts:Uint8Array[]=[];let committed=false;const api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:process.arch==='arm64'?'aarch64':'x86_64'}),filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){parts.push(data.slice());},async commit(){committed=true;},async abort(){parts.length=0;}};}}}),actual=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect(actual.exitCode,JSON.stringify(actual.diagnostics)+' '+String(native.stderr)).toBe(native.status);if(native.status===0){expect(committed).toBe(true);expect(Buffer.concat(parts)).toEqual(native.stdout);}else{expect(committed).toBe(false);expect(parts).toHaveLength(0);}
},10000);
