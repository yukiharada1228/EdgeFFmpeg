import {it,expect} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {qoiRawCliCases,qoiCliStream} from '../helpers/qoi-cli-cases.js';
it('refuses unsupported QOI graphs timing and source declarations before virtual I/O',async()=>{
 for(const extra of [['-vf','unknown_qoi_filter'],['-ss','bad'],['-r','0'],['-fps_mode','bad'],['-color_trc','linear'],['-map','1:v']]){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('input opened');},async openWrite(){opens++;throw Error('output opened');}}}),result=await api.exec(['-f','image2pipe','-c:v','qoi','-i','/input','-c:v','qoi',...extra,'-f','image2pipe','/output']);expect(result.exitCode).not.toBe(0);expect(opens).toBe(0);}
});
it('preflights QOI encoding dimensions and working-set budgets and prevents self-overwrite',async()=>{
 const row=qoiRawCliCases('rgba',false)[0]!;
 for(const [maxResidentBytes,argv]of [[33554432,[...row.before,'-i','/same',...row.after,'/same']],[65536,[...row.before,'-i','/input',...row.after,'/output']],[33554432,['-f','rawvideo','-pixel_format','rgba','-s','100000x100000','-i','/input','-c:v','qoi','-f','image2pipe','/output']]] as const){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes,maxBufferBytes:Math.min(1048576,maxResidentBytes),maxCpuTimeMs:1000,maxPendingPackets:8},filesystem:{async openRead(){opens++;throw Error('input opened');},async openWrite(){opens++;throw Error('output opened');}}}),result=await api.exec(argv);expect(result.exitCode).not.toBe(0);expect(opens).toBe(0);}
});
it('stops QOI media reads at a frame limit and revalidates one byte before publishing',async()=>{
 const bytes=qoiCliStream('rgba');let writes=0,commits=0,fences=0,reads=0;
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,length){reads++;if(writes){expect(at).toBe(0n);expect(length).toBe(1);fences++;}return bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(){writes++;},async commit(){commits++;},async abort(){}};}}}),result=await api.exec(['-f','qoi_pipe','-i','/input','-frames:v','1','-c:v','qoi','-f','image2pipe','/output']);expect(result.exitCode).toBe(0);expect(commits).toBe(1);expect(fences).toBe(1);expect(reads).toBe(3);
});
it('rejects QOI streamcopy filters before opening files',async()=>{
 let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('input opened');},async openWrite(){opens++;throw Error('output opened');}}});
 const result=await api.exec(['-f','qoi_pipe','-i','/input','-vf','hflip','-c:v','copy','-f','image2pipe','/output']);expect(result.exitCode).not.toBe(0);expect(opens).toBe(0);
});
it('rejects QOI filter frame and intermediate storage over budget before opening output',async()=>{
 const bytes=qoiCliStream('rgba');
 for(const filter of ['scale=10000:10000','scale=64:64,scale=64:64,hflip,vflip,hflip,vflip,hflip,vflip,hflip,vflip,hflip,vflip,hflip,vflip,hflip,vflip']){let outputs=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:1048576,maxBufferBytes:65536,maxCpuTimeMs:1000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,length){return bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){outputs++;throw Error('output opened');}}});const result=await api.exec(['-f','qoi_pipe','-i','/input','-vf',filter,'-c:v','qoi','-f','image2pipe','/output']);expect(result.exitCode).not.toBe(0);expect(outputs).toBe(0);expect(result.diagnostics.some(d=>d.code==='resource-budget')).toBe(true);}
});
it('validates selected QOI output sizes before opening files',async()=>{
 for(const size of ['0x5','5x0','-1x3','bad','99999999999999999999x9']){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('opened input');},async openWrite(){opens++;throw Error('opened output');}}});const result=await api.exec(['-f','qoi_pipe','-i','/input','-c:v','qoi','-s:v:0',size,'-f','image2pipe','/output']);expect(result.exitCode).not.toBe(0);expect(opens).toBe(0);}
});
it('validates QOI demux and selected decoder input rates before virtual I/O',async()=>{
 for(const [format,options]of [['qoi_pipe',['-r','0']],['qoi_pipe',['-r:a','bad']],['image2pipe',['-c:v','qoi','-r:v:0','-1']],['rawvideo',['-pixel_format','rgba','-s','3x5','-r','bad']]] as const){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('input opened');},async openWrite(){opens++;throw Error('output opened');}}}),result=await api.exec(['-f',format,...options,'-i','/input','-c:v','qoi','-f','framecrc','/output']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(234);expect(opens).toBe(0);}
});
it('stops QOI input reads when duplicated output frames meet the limit',async()=>{
 const bytes=qoiCliStream('rgba'),chunks:Uint8Array[]=[];let reads=0,fences=0,commits=0;
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,length){reads++;if(chunks.length){expect(at).toBe(0n);expect(length).toBe(1);fences++;}return bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}}),result=await api.exec(['-f','qoi_pipe','-i','/input','-r','50','-frames:v','2','-c:v','qoi','-f','image2pipe','/output']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(chunks).toHaveLength(2);expect(chunks[0]).toEqual(chunks[1]);expect(commits).toBe(1);expect(fences).toBe(1);expect(reads).toBe(3);
});
it('rejects invalid QOI time limits before virtual I/O with Native invalid-argument exit',async()=>{
 for(const [before,after]of [[['-t','-1'],[]],[['-to','-1'],[]],[[],['-ss','0.08','-to','0.04']],[[],['-ss','bad']]] as const){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('input opened');},async openWrite(){opens++;throw Error('output opened');}}}),result=await api.exec(['-f','qoi_pipe',...before,'-i','/input','-c:v','qoi',...after,'-f','framecrc','/output']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(234);expect(opens).toBe(0);}
});
it('publishes a zero-duration QOI header without reading another media packet',async()=>{
 const bytes=qoiCliStream('rgba'),chunks:Uint8Array[]=[];let reads=0,fences=0,commits=0;
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,length){reads++;if(chunks.length){expect(at).toBe(0n);expect(length).toBe(1);fences++;}return bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}}),result=await api.exec(['-f','qoi_pipe','-i','/input','-t','0','-c:v','qoi','-bitexact','-f','framecrc','/output']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.concat(chunks).toString()).toContain('#codec_id 0: qoi');expect(Buffer.concat(chunks).toString()).not.toContain('0, ');expect(commits).toBe(1);expect(fences).toBe(1);expect(reads).toBe(3);
});
it('retains one declared QOI source and its captured capabilities across seek replay',async()=>{
 const bytes=qoiCliStream('rgba');let opens=0,reads=0,commits=0,writes=0;
 const source={size:BigInt(bytes.length),async readAt(at:bigint,length:number){reads++;source.size=0n;source.readAt=async()=>{throw Error('mutated read capability');};return bytes.subarray(Number(at),Number(at)+length);}};
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){expect(++opens).toBe(1);return source;},async openWrite(){return {async write(data){writes++;expect(new TextDecoder().decode(data.subarray(0,4))).toBe('qoif');},async commit(){commits++;},async abort(){}};}}}),result=await api.exec(['-f','qoi_pipe','-ss','0','-i','/input','-frames:v','1','-c:v','copy','-f','image2pipe','/output']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(reads).toBeGreaterThan(3);expect(writes).toBe(1);expect(commits).toBe(1);
});
it('cancels a QOI input seek prepass before opening output',async()=>{
 const bytes=qoiCliStream('rgba'),controller=new AbortController();let reads=0,outputs=0;
 const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,length){if(++reads===3)controller.abort(new Error('cancel seek prepass'));return bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){outputs++;throw Error('output opened');}}}),result=await api.exec(['-f','qoi_pipe','-ss','0','-i','/input','-c:v','qoi','-f','framecrc','/output'],{signal:controller.signal});expect(result.exitCode).not.toBe(0);expect(result.diagnostics.some(d=>d.code==='cancelled')).toBe(true);expect(outputs).toBe(0);
});
it('validates QOI input seek syntax and stop bounds before virtual I/O',async()=>{
 for(const options of [['-ss','bad'],['-ss','NaN'],['-ss','0.2','-to','0.1']]){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('input opened');},async openWrite(){opens++;throw Error('output opened');}}}),result=await api.exec(['-f','qoi_pipe',...options,'-i','/input','-c:v','qoi','-f','framecrc','/output']);expect(result.exitCode).toBe(234);expect(opens).toBe(0);}
});
it('bounds QOI post-flush signed32 extent failure without allocating the source',async()=>{
 const bytes=qoiCliStream('rgba');for(const codec of ['copy','qoi']){let reads=0,commits=0;const chunks:Uint8Array[]=[];const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:2147483648n,async readAt(at,length){reads++;expect(at).toBe(0n);expect(length).toBeLessThanOrEqual(65536);return bytes.subarray(0,length);}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}}),result=await api.exec(['-f','qoi_pipe','-ss','0','-i','/input','-c:v',codec,'-bitexact','-f','framecrc','/output']);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(result.diagnostics.some(d=>d.code==='demux-error')).toBe(true);expect(Buffer.concat(chunks).toString()).not.toContain('0, ');expect(commits).toBe(1);expect(reads).toBe(3);}
});
