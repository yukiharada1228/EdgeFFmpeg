import {spawnSync} from 'node:child_process';
import {mkdirSync,openSync,writeSync,ftruncateSync,closeSync,rmSync} from 'node:fs';
import {resolve} from 'node:path';
import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();mkdirSync('.build/pbm-copy-time-characterization',{recursive:true});
it('matches Native oversized streamcopy seek packets without reading the sparse source',async()=>{
 const frame=Buffer.concat([Buffer.from('P4\n9 9\n'),Buffer.alloc(18)]),prefix=Buffer.concat(Array.from({length:200},()=>frame)),file=resolve(`.build/pbm-copy-time-characterization/oversized-${process.pid}.pbm`),fd=openSync(file,'w');try{writeSync(fd,prefix);ftruncateSync(fd,2147483648);}finally{closeSync(fd);}
 try{for(const format of ['image2pipe','pbm_pipe'])for(const xerror of [false,true]){const before=[...(xerror?['-xerror']:[]),'-f',format,'-c:v','pbm','-ss','0'],after=['-c:v','copy','-bitexact','-f','framecrc'],native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i',file,...after,'pipe:1'],{timeout:5000,maxBuffer:2097152}),chunks:Uint8Array[]=[];let read=0,commits=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:2147483648n,async readAt(at,length){length=Math.min(length,17);read+=length;return Uint8Array.from({length},(_,i)=>prefix[Number(at)+i]??0);}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}}),result=await api.exec([...before,'-i','/input',...after,'/output']);expect(native.status,String(native.stderr)).toBe(xerror?183:0);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(native.status);expect(Buffer.concat(chunks)).toEqual(native.stdout);expect(result.diagnostics.filter(d=>d.code==='demux-error')).toHaveLength(1);expect(commits).toBe(1);expect(result.outputs).toEqual(['/output']);expect(read).toBeLessThan(8192);}}
 finally{rmSync(file,{force:true});}
},60000);
