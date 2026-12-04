import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {probePbmInput} from '../../packages/avformat/src/pbm-probe.js';
import {pbmCase} from '../helpers/pbm-cases.js';
const signal=new AbortController().signal;
function handle(data:Uint8Array){return {size:BigInt(data.length),async readAt(at:bigint,length:number){return data.subarray(Number(at),Number(at)+length);}};}
it('recognizes Native PBM probe signatures with CR runs comments and digit starts',async()=>{
 for(const magic of ['P1','P4'])for(const newline of ['\n','\r\n','\r\r\n'])for(const next of ['# comment\n1 1\n','1 1\n'])expect(await probePbmInput(handle(Buffer.from(magic+newline+next)),signal)).toBe(true);
});
it('does not classify other PNM magic tabs suffixes whitespace or truncated prefixes as PBM',async()=>{
 for(const text of ['','P','P4','P4\n','P2\n1 1\n','P5\n1 1\n',' P4\n1 1\n','P4\t1 1\n','P4suffix\n1 1\n','P4\n 1 1\n','P4\n+1 1\n','P4\n\0'])expect(await probePbmInput(handle(Buffer.from(text)),signal)).toBe(false);
});
it('bounds CR probe scanning and validates read shape sizes and explicit budgets',async()=>{
 let reads=0;const source=handle(Buffer.from('P4'+'\r'.repeat(100)+'\n1 1\n'));expect(await probePbmInput({...source,async readAt(at,length){reads++;return source.readAt(at,length);}},signal,8)).toBe(false);expect(reads).toBe(7);
 await expect(probePbmInput(source,signal,3)).rejects.toThrow('budget');await expect(probePbmInput({...source,size:-1n},signal)).rejects.toThrow('size');for(const bytes of [new Uint8Array(),new Uint8Array(2)])await expect(probePbmInput({...source,async readAt(){return bytes;}},signal)).rejects.toThrow('probe read');
});
it('cancels a pending PBM probe even when the provider ignores cancellation',async()=>{
 const controller=new AbortController();let rejectLate:(reason:unknown)=>void=()=>{};const pending=probePbmInput({size:4n,readAt(){controller.abort(new Error('stop pending probe'));return new Promise((_,reject)=>{rejectLate=reject;});}},controller.signal);await expect(pending).rejects.toThrow('stop pending probe');rejectLate(new Error('late provider failure'));await Promise.resolve();
});
it('retains one accepted reader and its captured size and read capability after PBM probing',async()=>{
 const input=pbmCase(9,9,0).data,chunks:Uint8Array[]=[];let opens=0,reads=0,commits=0;const source={size:BigInt(input.length),async readAt(at:bigint,length:number){reads++;source.size=0n;source.readAt=async()=>{throw Error('mutated reader used');};return input.subarray(Number(at),Number(at)+length);}};
 const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:65536,maxCpuTimeMs:1000,maxPendingPackets:8},filesystem:{async openRead(){if(++opens>1)throw Error('source reopened');return source;},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}});const result=await api.exec(['-i','/source.pbm','-c:v','copy','-f','image2pipe','/output']);expect(result.exitCode).toBe(0);expect(opens).toBe(1);expect(reads).toBeGreaterThan(4);expect(Buffer.concat(chunks)).toEqual(input);expect(commits).toBe(1);
});
it('rejects explicitly conflicting pbm_pipe codec and parameters before I/O',async()=>{
 for(const options of [['-c:v','png'],['-pixel_format','gray'],['-vf','null']]){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('opened');},async openWrite(){opens++;throw Error('opened');}}});expect((await api.exec(['-f','pbm_pipe',...options,'-i','/input','-c:v','copy','-f','image2pipe','/output'])).exitCode).not.toBe(0);expect(opens).toBe(0);}
});
