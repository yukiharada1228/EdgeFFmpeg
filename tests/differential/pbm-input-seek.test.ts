import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync,openSync,writeSync,ftruncateSync,closeSync,rmSync} from 'node:fs';
import {resolve} from 'node:path';
import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pbmCase} from '../helpers/pbm-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();mkdirSync('.build/pbm-seek',{recursive:true});
it.each(['image2pipe','pbm_pipe'])('matches Native seekable %s input seek and timestamp policies',async format=>{
 const bytes=Buffer.concat([0,1,3,7,9].map(i=>pbmCase(9,9,i).data)),file=resolve(`.build/pbm-seek/seek-input-${process.pid}.pbm`);writeFileSync(file,bytes);
 for(const seek of ['-0.04','0','0.019','0.04','0.06','1'])for(const timestamp of [[],['-copyts'],['-copyts','-start_at_zero']])for(const codec of ['rawvideo','pbm'])for(const mux of ['rawvideo','framecrc']){
  const before=[...timestamp,'-f',format,...(format==='image2pipe'?['-c:v','pbm']:[]),'-framerate','25','-ss',seek],after=['-c:v',codec,'-pix_fmt',codec==='pbm'?'monow':'rgb8','-vf','scale=7:11,format=rgb8,format=gray,scale=9:5','-bitexact','-f',mux],label=JSON.stringify({format,seek,timestamp,codec,mux}),native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i',file,...after,'pipe:1'],{timeout:5000,maxBuffer:2097152});expect(native.status,label+String(native.stderr)).toBe(0);
  let committed:Uint8Array|undefined;const chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:process.arch==='arm64'?'aarch64':'x86_64'}),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:60000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,length){return bytes.slice(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){committed=Buffer.concat(chunks);},async abort(){chunks.length=0;}};}}}),result=await api.exec([...before,'-i','/input',...after,'/output']);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(committed,label).toEqual(native.stdout);expect(result.diagnostics.filter(d=>d.code==='input-seek-warning'),label).toHaveLength(format==='image2pipe'||!['0','0.019'].includes(seek)?1:0);
 }
},60000);

it('matches Native oversized post-flush packets without reading the whole sparse source',async()=>{
 const frame=Buffer.concat([Buffer.from('P4\n9 9\n'),Buffer.alloc(18)]),prefix=Buffer.concat(Array.from({length:200},()=>frame)),file=resolve(`.build/pbm-seek/oversized-${process.pid}.pbm`),fd=openSync(file,'w');try{writeSync(fd,prefix);ftruncateSync(fd,2147483648);}finally{closeSync(fd);}
 try{for(const format of ['image2pipe','pbm_pipe'])for(const xerror of [false,true]){const before=[...(xerror?['-xerror']:[]),'-f',format,'-c:v','pbm','-ss','0'],after=['-r','50','-c:v','rawvideo','-bitexact','-f','framecrc'],native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i',file,...after,'pipe:1'],{timeout:5000,maxBuffer:2097152}),chunks:Uint8Array[]=[];let read=0,commits=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:2147483648n,async readAt(at,length){length=Math.min(length,17);read+=length;return Uint8Array.from({length},(_,i)=>prefix[Number(at)+i]??0);}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}}),result=await api.exec([...before,'-i','/input',...after,'/output']);expect(native.status,String(native.stderr)).toBe(xerror?183:0);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(native.status);expect(Buffer.concat(chunks)).toEqual(native.stdout);expect(result.diagnostics.filter(d=>d.code==='demux-error')).toHaveLength(1);expect(commits).toBe(1);expect(read).toBeLessThan(8192);}}
 finally{rmSync(file,{force:true});}
},60000);
