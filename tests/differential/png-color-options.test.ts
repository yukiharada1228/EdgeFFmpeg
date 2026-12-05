import {it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {rows} from '../../tools/differential-runner/png-color-options/fixtures.mjs';
import {hasPngFilterReference,verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
const available=hasPngFilterReference(),binary=available?verifyPngFilterReference():'',module=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
it.skipIf(!available).each(rows)('matches Native PNG codec color options $id',async row=>{
 const before=['-cpuflags','0','-threads:v','1',...(row.kind==='raw'?['-f','rawvideo','-pixel_format','rgb24','-video_size','3x5']:['-f','png_pipe','-c:v','png']),...row.before],after=['-frames:v','1','-c:v','png',...row.after,'-f','image2pipe'],native=spawnSync(binary,['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input:row.bytes,timeout:10000,maxBuffer:1048576}),chunks:Uint8Array[]=[];let commits=0,aborts=0;
 const api=new FFmpeg({backend:createMediaBackend({png:{module}}),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+Math.min(17,length));}};},async openWrite(){return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){chunks.length=0;aborts++;}};}}}),edge=await api.exec([...before,'-i','/input',...after,'/output']);expect(native.error,row.name).toBeUndefined();expect(native.signal,row.name).toBeNull();expect(edge.exitCode,row.name+' '+JSON.stringify(edge.diagnostics)+' '+String(native.stderr)).toBe(native.status);
 if(native.status===0){expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);expect(commits).toBe(1);expect(aborts).toBe(0);}else{expect(commits).toBe(0);expect(chunks).toHaveLength(0);}
});
