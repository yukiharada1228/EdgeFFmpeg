import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pbmCase} from '../helpers/pbm-cases.js';
const budget={maxResidentBytes:33554432,maxBufferBytes:65536,maxCpuTimeMs:1000,maxPendingPackets:8},before=['-f','image2pipe','-c:v','pbm','-i','/input'],after=['-c:v','rawvideo','-f','rawvideo','/output'];
it('rejects unsupported PBM options raw formats paths and resource budgets before I/O',async()=>{
 const cases=[{args:[...before,'-vf','not_an_edge_filter',...after]},{args:['-f','rawvideo','-pixel_format','gray16le','-video_size','3x5','-i','/input','-c:v','pbm','-f','image2pipe','/output']},{args:[...before,'-c:v','pbm','-pix_fmt','not_a_pix_fmt','-f','image2pipe','/output']},{args:[...before,...after.slice(0,-1),'/input']},{args:[...before,...after],maxResidentBytes:1}];
 for(const row of cases){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{...budget,...(row.maxResidentBytes?{maxResidentBytes:row.maxResidentBytes,maxBufferBytes:row.maxResidentBytes}:{})},filesystem:{async openRead(){opens++;throw Error('opened');},async openWrite(){opens++;throw Error('opened');}}});expect((await api.exec(row.args)).exitCode).not.toBe(0);expect(opens).toBe(0);}
});
it('limits PBM copied output frames while allowing bounded Native metadata reads',async()=>{
 const first=pbmCase(9,9,1).data,input=Buffer.concat([first,first]);let end=0n,commits=0;const chunks:Uint8Array[]=[];
 const api=new FFmpeg({backend:createMediaBackend(),budget,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){end=end>at+BigInt(length)?end:at+BigInt(length);return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}});
 const result=await api.exec([...before,'-c:v:0','copy','-frames:v:0','1','-f','image2pipe','/output']);expect(result.exitCode).toBe(0);expect(end).toBe(BigInt(input.length));expect(Buffer.concat(chunks)).toEqual(first);expect(commits).toBe(1);
});
it('recovers truncated PBM tails and resizes changing packed output dimensions',async()=>{
 for(const [index,second]of [pbmCase(9,9,0).data.subarray(0,10),pbmCase(3,5,0).data].entries()){const input=Buffer.concat([pbmCase(9,9,0).data,second]);let writes=0,commits=0,aborts=0;const api=new FFmpeg({backend:createMediaBackend(),budget,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(){writes++;},async commit(){commits++;},async abort(){aborts++;}};}}});const result=await api.exec([...before,...after]);if(index===0){expect(result.exitCode).toBe(0);expect(writes).toBeGreaterThan(0);expect(commits).toBe(1);expect(result.diagnostics.some(row=>row.code==='decode-error')).toBe(true);}else{expect(result.exitCode).toBe(0);expect(writes).toBeGreaterThan(0);expect(commits).toBe(1);}expect(aborts).toBe(0);}
});
it('reports PBM cleanup failure instead of successful publication',async()=>{
 const input=pbmCase(9,9,0).data;let aborts=0;const api=new FFmpeg({backend:createMediaBackend(),budget,filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(){throw Error('write failed');},async commit(){throw Error('must not commit');},async abort(){aborts++;throw Error('cleanup failed');}};}}});const result=await api.exec([...before,...after]);expect(result.exitCode).not.toBe(0);expect(result.error instanceof Error?result.error.message:String(result.error)).toContain('cleanup');expect(aborts).toBe(1);
});

it('accepts the Native PBM gray request fallback before reading its source',async()=>{
 let reads=0;const api=new FFmpeg({backend:createMediaBackend(),budget,filesystem:{async openRead(){reads++;throw Error('Reached input');},async openWrite(){throw Error('Unexpected output');}}}),result=await api.exec([...before,'-c:v','pbm','-pix_fmt','gray','-f','image2pipe','/output']);expect(result.exitCode).toBe(1);expect(reads).toBe(1);expect(result.diagnostics.some(row=>row.code==='unsupported-command')).toBe(false);
});
