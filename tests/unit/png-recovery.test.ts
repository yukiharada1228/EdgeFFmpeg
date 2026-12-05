import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pngRecoveryCases} from '../helpers/png-recovery-cases.js';
it.each(['budget','unsupported'].map(kind=>({kind})))('keeps PNG $kind refusal fatal and rolls back prior staging',async({kind})=>{
 const good=pngRecoveryCases[0]!.bytes,bad=good.slice();if(kind==='budget'){new DataView(bad.buffer).setUint32(16,1024);new DataView(bad.buffer).setUint32(20,1024);}else bad[27]=2;
 const bytes=Uint8Array.from([...good,...bad]);let writes=0,commits=0,aborts=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxPendingPackets:8,maxCpuTimeMs:10000},filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,n){return bytes.slice(Number(at),Number(at)+Math.min(n,17));}};},async openWrite(){return {async write(){writes++;},async commit(){commits++;},async abort(){aborts++;}};}}}),result=await api.exec(['-f','image2pipe','-c:v','png','-i','/input','-c:v','rawvideo','-f','framecrc','/output']);expect(result.exitCode).toBe(1);expect(result.outputs).toEqual([]);expect(writes).toBeGreaterThan(0);expect(commits).toBe(0);expect(aborts).toBeGreaterThan(0);expect(result.diagnostics.some(d=>d.code==='decode-error')).toBe(false);
});
