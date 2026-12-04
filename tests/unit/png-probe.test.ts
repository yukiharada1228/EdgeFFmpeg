import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {probePngInput} from '../../packages/avformat/src/png-probe.js';
import {pngCase} from '../helpers/png-cases.js';
const signal=new AbortController().signal,signature=Uint8Array.of(137,80,78,71,13,10,26,10);
function handle(bytes:Uint8Array){return {size:BigInt(bytes.length),async readAt(at:bigint,length:number){return bytes.subarray(Number(at),Number(at)+length);}};}
it('recognizes the exact Native PNG signature with eight bounded reads',async()=>{let reads=0;const source=handle(signature);expect(await probePngInput({...source,async readAt(at,length){reads++;expect(length).toBe(1);return source.readAt(at,length);}},signal)).toBe(true);expect(reads).toBe(8);});
it('rejects truncated and altered PNG signatures without extension heuristics',async()=>{for(let size=0;size<8;size++)expect(await probePngInput(handle(signature.subarray(0,size)),signal)).toBe(false);for(let at=0;at<8;at++){const data=signature.slice();data[at]=data[at]!^1;expect(await probePngInput(handle(data),signal)).toBe(false);}});
it('validates PNG provider sizes and read shape',async()=>{for(const size of [-1n,1n<<63n])await expect(probePngInput({...handle(signature),size},signal)).rejects.toThrow('size');for(const bytes of [new Uint8Array(),new Uint8Array(2)])await expect(probePngInput({size:8n,async readAt(){return bytes;}},signal)).rejects.toThrow('probe read');});
it('cancels a stalled PNG probe and observes late provider rejection',async()=>{const controller=new AbortController();let rejectLate:(e:Error)=>void=()=>{};const result=probePngInput({size:8n,readAt(){controller.abort(new Error('stop PNG probe'));return new Promise((_,reject)=>{rejectLate=reject;});}},controller.signal);await expect(result).rejects.toThrow('stop PNG probe');rejectLate(new Error('late PNG read'));await Promise.resolve();});
it('retains the accepted PNG source size and read capability without reopening',async()=>{const bytes=pngCase(3,5,8,6,1,5).data,chunks:Uint8Array[]=[];let opens=0,commits=0;const source={size:BigInt(bytes.length),async readAt(at:bigint,length:number){source.size=0n;source.readAt=async()=>{throw Error('mutated PNG reader');};return bytes.subarray(Number(at),Number(at)+length);}},api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){expect(++opens).toBe(1);return source;},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}}),result=await api.exec(['-i','/unrelated.bin','-c:v','copy','-f','image2pipe','/output']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.concat(chunks)).toEqual(Buffer.from(bytes));expect(commits).toBe(1);});
it('rejects conflicting explicit png_pipe decoders before virtual I/O',async()=>{let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('input opened');},async openWrite(){opens++;throw Error('output opened');}}});expect((await api.exec(['-f','png_pipe','-c:v','qoi','-i','/input','-c:v','copy','-f','image2pipe','/output'])).exitCode).not.toBe(0);expect(opens).toBe(0);});
it('rejects invalid PNG decoder rates and stream specifiers before declared input I/O',async()=>{
 for(const options of [['-r','0'],['-r','-1'],['-r','nonsense'],['-r:v:no','7']]){
  let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('input opened');},async openWrite(){opens++;throw Error('output opened');}}});
  const result=await api.exec(['-f','image2pipe','-c:v','png',...options,'-i','/input','-c:v','rawvideo','-f','framecrc','/output']);expect(result.exitCode).not.toBe(0);expect(opens).toBe(0);
 }
});
it('rejects contradictory and invalid PNG output clocks before declared I/O',async()=>{
 for(const options of [['-r','5','-fps_mode','passthrough'],['-r','5','-fpsmax','10'],['-enc_time_base','bad'],['-fps_mode','bad']]){
  let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('input opened');},async openWrite(){opens++;throw Error('output opened');}}});
  const result=await api.exec(['-f','image2pipe','-c:v','png','-i','/input',...options,'-c:v','rawvideo','-f','framecrc','/output']);expect(result.exitCode).toBe(234);expect(opens).toBe(0);
 }
});
