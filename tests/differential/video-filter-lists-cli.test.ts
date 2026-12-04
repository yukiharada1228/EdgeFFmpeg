import {expect,it} from 'vitest';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {runIndependentCases} from '../helpers/independent-cases.js';
const execute=promisify(execFile);
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
it('matches native candidate-list filter CLI outputs across explicit formats timing and size scopes',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-filter-format-cli-')),arithmetic=referencePixelArithmetic(),cases:(()=>Promise<void>)[]=[];let count=0;
 try{
  for(const [source,target]of [['rgba','nv12'],['nv21','bgra'],['yuv444p','gbrp'],['gray','yuva420p'],['gbrp','gray'],['bgr24','rgba'],['yuva420p','rgb24'],['rgb24','yuv422p']]){
   const input=Uint8Array.from({length:pixelLayout(source!,5,3).bytes*4},(_,i)=>(i*37+13)&255);const inputFile=join(root,`${source}-${target}.raw`);writeFileSync(inputFile,input);
   for(const description of ['format=gray|rgba,format=gray|nv12','format=rgba|nv12,format=yuva420p|nv12','scale=13:7,format=gbrp|rgb24,scale','format=gray|nv12,scale=1:1,format=rgba|bgra,scale=5:3','format=pix_fmts=nv12|gray,scale=13:7','format=rgba|gray,format=nv12|gray,format=gbrp|yuv422p'])for(const size of [null,'3x2','13x7'])for(const format of ['rawvideo','framecrc'])for(const [inputTime,outputTime]of [[[],[]],[['-ss','0.02'],['-t','0.05']],[[],['-ss','0.02','-t','0.05']],[['-ss','0.03'],['-ss','0.01','-t','0.07','-frames:v','1']]]){
    const before=['-f','rawvideo','-pixel_format',source!,'-s','5x3',...inputTime!],after=['-vf',description,...(size?['-s',size]:[]),'-pix_fmt',target!,...outputTime!,'-bitexact','-f',format];cases.push(async()=>{const native=(await execute(resolve('.build/reference/ffmpeg'),['-v','error',...before,'-i',inputFile,...after,'-'],{encoding:null,timeout:5000,maxBuffer:2097152})).stdout,sink=collectingOutput(),frontend=new FFmpeg({filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,11));}};},async openWrite(){return sink.output;}},backend:createMediaBackend({pixelArithmetic:arithmetic}),budget:{maxResidentBytes:1024*1024,maxBufferBytes:65536,maxPendingPackets:2,maxCpuTimeMs:10000}});
    const result=await frontend.exec([...before,'-i','/in',...after,'/out']);expect(result.exitCode,JSON.stringify({source,target,description,size,format,result})).toBe(0);expect(Buffer.from(sink.bytes()),`${source}/${target}/${description}/${size}/${format}/${inputTime}/${outputTime}`).toEqual(native);expect(sink.committed).toBe(true);count++;});
   }
  }
  await runIndependentCases(cases);expect(count).toBe(1152);
 }finally{rmSync(root,{recursive:true,force:true});}
},30000);
it('matches native candidate-list implicit outputs for empty zero-frame and time-clipped streams',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-filter-default-format-')),arithmetic=referencePixelArithmetic(),cases:(()=>Promise<void>)[]=[];let count=0;
 try{
  for(const source of ['gray','yuv420p','yuv422p','yuv444p','yuva420p','nv12','nv21','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp'])for(const description of ['format=gray|rgba,format=gray|nv12','format=rgba|nv12,format=yuva420p|nv12','scale=13:7,format=gbrp|rgb24,scale','format=pix_fmts=nv12|gray,scale=13:7'])for(const size of [null,'3x2'])for(const format of ['rawvideo','framecrc'])for(const [empty,time]of [[true,[]],[false,['-frames:v','0']],[false,['-t','0']],[false,['-ss','0.02','-t','0.05']]] as const){
   const input=Uint8Array.from({length:empty?0:pixelLayout(source,5,3).bytes*3},(_,i)=>(i*37+13)&255);const inputFile=join(root,`${source}-${empty?'empty':'frames'}.raw`);writeFileSync(inputFile,input);
   const before=['-f','rawvideo','-pixel_format',source,'-s','5x3'],after=['-vf',description,...(size?['-s',size]:[]),...time,'-bitexact','-f',format];cases.push(async()=>{const native=(await execute(resolve('.build/reference/ffmpeg'),['-v','error',...before,'-i',inputFile,...after,'-'],{encoding:null,timeout:5000,maxBuffer:2097152})).stdout,sink=collectingOutput(),frontend=new FFmpeg({filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,11));}};},async openWrite(){return sink.output;}},backend:createMediaBackend({pixelArithmetic:arithmetic}),budget:{maxResidentBytes:1024*1024,maxBufferBytes:65536,maxPendingPackets:2,maxCpuTimeMs:10000}});
   const result=await frontend.exec([...before,'-i','/in',...after,'/out']);expect(result.exitCode,JSON.stringify({source,description,size,format,empty,time,result})).toBe(0);expect(Buffer.from(sink.bytes()),`${source}/${description}/${size}/${format}/${empty}/${time}`).toEqual(native);count++;});
  }
  await runIndependentCases(cases);expect(count).toBe(896);
 }finally{rmSync(root,{recursive:true,force:true});}
},30000);
