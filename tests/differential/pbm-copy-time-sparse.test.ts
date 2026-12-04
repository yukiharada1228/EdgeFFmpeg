import {spawnSync} from 'node:child_process';
import {mkdtempSync,openSync,writeSync,ftruncateSync,closeSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
it.each(['image2pipe','pbm_pipe'])('matches Native %s oversized streamcopy seek with bounded physical reads',async format=>{
 const frame=Buffer.concat([Buffer.from('P4\n9 3\n'),Buffer.alloc(6)]),prefix=Buffer.concat(Array.from({length:200},()=>frame)),directory=mkdtempSync(join(tmpdir(),'edge-pbm-copy-sparse-')),file=join(directory,'input.pbm'),fd=openSync(file,'w');try{writeSync(fd,prefix);ftruncateSync(fd,2147483648);}finally{closeSync(fd);}
 try{for(const xerror of [false,true]){
  const before=[...(xerror?['-xerror']:[]),'-f',format,'-c:v','pbm','-ss','0'],after=['-c:v','copy','-bitexact','-f','framecrc'],native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i',file,...after,'pipe:1'],{timeout:5000,maxBuffer:2097152}),chunks:Uint8Array[]=[];let actual:Uint8Array|undefined,reads=0,commits=0;
  const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){return {size:2147483648n,async readAt(at,length){length=Math.min(length,17);reads+=length;return Uint8Array.from({length},(_,i)=>prefix[Number(at)+i]??0);}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){commits++;actual=Buffer.concat(chunks);},async abort(){chunks.length=0;}};}}}),result=await api.exec([...before,'-i','/input',...after,'/output']);
  expect(native.error).toBeUndefined();expect(native.status,String(native.stderr)).toBe(xerror?183:0);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(native.status);expect(Buffer.from(actual??[])).toEqual(native.stdout);expect(result.outputs).toEqual(['/output']);expect(commits).toBe(1);expect(reads).toBeLessThan(8192);expect(result.diagnostics.filter(d=>d.code==='demux-error')).toHaveLength(1);
 }}finally{rmSync(directory,{recursive:true,force:true});}
},60000);
