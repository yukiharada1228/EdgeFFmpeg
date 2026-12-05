import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pbmCase} from '../helpers/pbm-cases.js';
const before=['-f','image2pipe','-c:v','pbm'];
it('rejects invalid matching PBM output sizes before virtual file access',async()=>{
 for(const raw of [false,true])for(const size of ['bad','0x5','-1x5','2147483648x5']){let opens=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;throw Error('read');},async openWrite(){opens++;throw Error('write');}}}),result=await api.exec([...(raw?['-f','rawvideo','-pixel_format','rgb24','-video_size','3x5']:before),'-i','/input','-c:v','pbm','-s',size,'-f','framecrc','/output']);expect(result.exitCode).toBe(234);expect(opens).toBe(0);}
});
it('ignores copy and unmatched size strings but rejects malformed stream selectors before I/O',async()=>{
 for(const [options,code,opens]of [[['-c:v','copy','-s','bad'],1,1],[['-c:v','pbm','-s:a','bad'],1,1],[['-c:v','pbm','-s:v:1','bad'],1,1],[['-c:v','pbm','-s:m:missing','bad'],1,1],[['-c:v','pbm','-s:v:no','7x9'],234,0]] as const){let reads=0;const api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){reads++;throw Error('read');},async openWrite(){throw Error('write');}}}),result=await api.exec([...before,'-i','/input',...options,'-f','framecrc','/output']);expect(result.exitCode).toBe(code);expect(reads).toBe(opens);}
});
it('refuses PBM resized frames outside the payload budget before opening output',async()=>{
 const input=pbmCase(3,5,0).data;let writes=0;const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:64,maxPendingPackets:8,maxCpuTimeMs:1000},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+length);}};},async openWrite(){writes++;throw Error('write');}}}),result=await api.exec([...before,'-i','/input','-c:v','rawvideo','-pix_fmt','rgb24','-s','200x200','-f','framecrc','/output']);expect(result.exitCode).toBe(1);expect(writes).toBe(0);expect(result.diagnostics.some(row=>row.code==='resource-budget')).toBe(true);
});
