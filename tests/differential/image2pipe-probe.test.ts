import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
import {it,expect,beforeAll,afterAll} from 'vitest';
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngIccAutomaticCases} from '../helpers/image2pipe-probe-cases.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
const module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64')),metadataModule=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-metadata-1.2.12.wasm.base64','utf8'),'base64'));let binary='',root='';
beforeAll(()=>{binary=verifyPngFilterReference();localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-icc-cli-'));});afterAll(()=>{try{verifyPngFilterReference();localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});

it.each(pngIccAutomaticCases)('matches Native automatic image2pipe $row.name $selection',async({row,selection})=>{
 const input=join(root,'input');writeFileSync(input,row.bytes);const other=row.name.startsWith('QOI/')||row.name.startsWith('PBM/')||row.name.startsWith('BMP/'),before=['-cpuflags','0',...(other?[]:['-threads:v',String(row.threads)]),'-f','image2pipe',...row.before],after=[...selection,'-c:v','png',...row.after,'-f','image2pipe'],native=spawnSync(other?'.build/reference/ffmpeg':binary,['-v','error',...before,'-i',input,...after,'pipe:1'],{timeout:15000,maxBuffer:8388608});expect(native.error).toBeUndefined();expect(native.signal).toBeNull();
 const chunks:Uint8Array[]=[];let committed=false;const api=new FFmpeg({backend:createMediaBackend({png:{module,metadataModule},pixelArithmetic:process.arch==='arm64'?'aarch64':'x86_64'}),budget:{maxResidentBytes:134217728,maxBufferBytes:4194304,maxCpuTimeMs:30000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+Math.min(4096,length));}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){committed=true;},async abort(){chunks.length=0;}};}}}),result=await api.exec([...before,'-i','/input',...after,'/output']);
 if(row.name==='PBM/variant1'){expect(native.status).not.toBe(0);expect(String(native.stderr)).toContain('no decoder found for: none');expect(result.exitCode).not.toBe(0);expect(committed).toBe(false);expect(chunks).toHaveLength(0);return;}
 expect(native.status,String(native.stderr)).toBe(0);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(committed).toBe(true);expect(Buffer.concat(chunks)).toEqual(native.stdout);
},30000);
