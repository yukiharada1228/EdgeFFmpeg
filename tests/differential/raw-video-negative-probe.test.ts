import {it,expect} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {qoiFrame,qoiVisible,qoiPatterns} from '../helpers/qoi-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
pinnedReference();const arithmetic=referencePixelArithmetic();
it.each(['1/2','1','2','7/3','4','4.9','25','101','1000','2000'])('matches Native negative rawvideo seek after default stream-info probing at %s fps',async rate=>{
 const bytes=Uint8Array.from(Array.from({length:48},(_,i)=>Array.from(qoiVisible(qoiFrame('rgba',3,5,qoiPatterns[i%qoiPatterns.length]!)))).flat()),directory=mkdtempSync(join(tmpdir(),'edge-raw-probe-')),before=['-f','rawvideo','-pixel_format','rgba','-s','3x5','-r',rate,'-ss','-1'],after=['-c:v','rawvideo','-bitexact','-f','framecrc'];
 try{const path=join(directory,'input');writeFileSync(path,bytes);const native=spawnSync(resolve('.build/reference/ffmpeg'),['-v','error',...before,'-i',path,...after,'pipe:1'],{timeout:5000,maxBuffer:2097152}),chunks:Uint8Array[]=[];let commits=0;const api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:arithmetic}),filesystem:{async openRead(){return {size:BigInt(bytes.length),async readAt(at,length){return bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){commits++;},async abort(){chunks.length=0;}};}}}),actual=await api.exec([...before,'-i','/input',...after,'/output']);expect(native.status,String(native.stderr)).toBe(0);expect(actual.exitCode,JSON.stringify(actual.diagnostics)).toBe(0);expect(Buffer.concat(chunks)).toEqual(native.stdout);expect(commits).toBe(1);}
 finally{rmSync(directory,{recursive:true,force:true});}
});
