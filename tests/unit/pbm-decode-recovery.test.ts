import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pbmCase} from '../helpers/pbm-cases.js';
const a=pbmCase(9,9,0).data,b=Buffer.concat([Buffer.from('xx'),a]);
async function run(input:Uint8Array,flags:string[]=[],mode=''){
 const chunks:Uint8Array[]=[];let commits=0,aborts=0,writes=0,reads=0,writerOpened=false;const controller=new AbortController();const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:65536,maxCpuTimeMs:1000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){reads++;if(mode==='fence'&&writerOpened)throw Error('generation changed');return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){writerOpened=true;return {async write(data){writes++;if(mode==='write')throw Error('write failed');chunks.push(data.slice());if(mode==='cancel')controller.abort(new Error('cancelled'));},async commit(){commits++;},async abort(){aborts++;chunks.length=0;}};}}});const result=await api.exec([...flags,'-f','pbm_pipe','-i','/input','-c:v','rawvideo','-bitexact','-f','framecrc','/output'],{signal:controller.signal});return {result,data:Buffer.concat(chunks).toString(),commits,aborts,writes,reads};
}
it('reports recoverable PBM decode warnings while retaining packet PTS gaps',async()=>{
 const r=await run(Buffer.concat([a,b,a]));expect(r.result.exitCode).toBe(0);expect(r.result.diagnostics.filter(x=>x.code==='decode-error')).toHaveLength(1);expect(r.data.split('\n').filter(x=>x.startsWith('0,')).map(x=>Number(x.split(',')[2]))).toEqual([0,2]);expect(r.result.outputs).toEqual(['/output']);expect(r.commits).toBe(1);
});
it('matches the default float32 PBM error-rate boundary and reports sealed partial output',async()=>{
 const good=await run(Buffer.concat([b,b,a])),bad=await run(Buffer.concat([b,b,b,a]));expect(good.result.exitCode).toBe(0);expect(bad.result.exitCode).toBe(69);expect(bad.result.outputs).toEqual(['/output']);expect(bad.result.diagnostics.some(x=>x.code==='decode-error-rate')).toBe(true);expect(bad.commits).toBe(1);expect(bad.aborts).toBe(0);expect(bad.data).toContain('         3,');
});
it('distinguishes xerror before initialization from xerror after a valid output prefix',async()=>{
 const early=await run(Buffer.concat([b,a]),['-xerror']),late=await run(Buffer.concat([a,b]),['-xerror']);expect(early.result.exitCode).toBe(183);expect(early.result.outputs).toEqual([]);expect(early.writes).toBe(0);expect(late.result.exitCode).toBe(183);expect(late.result.outputs).toEqual(['/output']);expect(late.commits).toBe(1);expect(late.aborts).toBe(0);
});
it('resolves xerror toggles in command order',async()=>{
 expect((await run(Buffer.concat([a,b]),['-xerror','-noxerror'])).result.exitCode).toBe(0);expect((await run(Buffer.concat([a,b]),['-noxerror','-xerror'])).result.exitCode).toBe(183);
});
it('never seals decoder partial output after source-fence write or cancellation failure',async()=>{
 for(const mode of ['fence','write','cancel']){const r=await run(Buffer.concat([a,b]),[],mode);expect(r.result.exitCode).not.toBe(0);expect(r.result.outputs).toEqual([]);expect(r.commits).toBe(0);expect(r.aborts).toBe(1);expect(r.data).toBe('');}
});
