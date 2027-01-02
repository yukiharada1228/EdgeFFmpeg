import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {FFmpeg,InputNotFoundError} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createProresEncoder} from '@edge-ffmpeg/avcodec';
import type {ProresEncoderPixelFormat} from '@edge-ffmpeg/avcodec';
import {proresCases,proresInput,proresFrameBytes,proresPlaneWidths} from '../helpers/prores-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';

let root='';
beforeAll(()=>{localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-prores-'));});
afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});

function inputFor(row:typeof proresCases[number]):Uint8Array{
  const bytes=proresInput(row.pixelFormat,row.width,row.height,row.frames,row.content);
  return row.truncate?bytes.subarray(0,bytes.length-row.truncate):bytes;
}
async function runEdge(bytes:Uint8Array,argv:readonly string[]){
  const parts:Uint8Array[]=[];let committed=false,aborted=false,reads=0,opened=0;
  const api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:process.arch==='arm64'?'aarch64':'x86_64'}),budget:{maxResidentBytes:1<<27,maxBufferBytes:1<<23,maxPendingPackets:8,maxCpuTimeMs:60000},filesystem:{
    async openRead(path){if(path!=='/input')throw new InputNotFoundError(path);reads++;return {size:BigInt(bytes.length),async readAt(at,length){return bytes.subarray(Number(at),Number(at)+length);}};},
    async openWrite(){opened++;return {async write(data){parts.push(data.slice());},async commit(){committed=true;},async abort(){aborted=true;parts.length=0;}};}}});
  const result=await api.exec(argv);
  return {result,output:Buffer.concat(parts),committed,aborted,reads,opened};
}

it.each(proresCases.map((row,caseId)=>({...row,caseId})))('case$caseId $name matches the pinned reference',async row=>{
  const bytes=inputFor(row),input=join(root,`input-${row.caseId}`);writeFileSync(input,bytes);
  const extension=row.name==='layout/extension',format=row.format==='framecrc'?['-f','framecrc']:extension?[]:['-f','mov'];
  const nativeOutput=join(root,`native-${row.caseId}.mov`);
  const before=['-f','rawvideo','-pix_fmt',row.pixelFormat,'-s',`${row.width}x${row.height}`,...row.before];
  const native=spawnSync('.build/reference/ffmpeg',['-v','error','-y',...before,'-i',input,...row.after,...format,row.format==='framecrc'?'pipe:1':nativeOutput],{timeout:60000,maxBuffer:1<<26});
  expect(native.error).toBeUndefined();expect(native.signal).toBeNull();
  const edge=await runEdge(bytes,[...before,'-i','/input',...row.after,...format,extension?'/output.mov':'/output']);
  if(row.refused){
    expect(native.status,String(native.stderr)).toBe(0);
    expect(edge.result.exitCode).not.toBe(0);
    expect(JSON.stringify(edge.result.diagnostics)).toContain(row.refused);
    expect(edge.opened).toBe(0);expect(edge.committed).toBe(false);
    return;
  }
  expect(edge.result.exitCode,JSON.stringify(edge.result.diagnostics)+' '+String(native.stderr)).toBe(native.status);
  if(native.status===0){
    const expected=row.format==='framecrc'?native.stdout:readFileSync(nativeOutput);
    expect(edge.committed).toBe(true);
    expect(edge.output.equals(expected)).toBe(true);
  }else{
    expect(edge.committed).toBe(false);expect(edge.output.length).toBe(0);
    expect(edge.opened).toBe(0);
  }
},120000);

it('fails like the reference on a missing input before applying encoder options',async()=>{
  const native=spawnSync('.build/reference/ffmpeg',['-v','error','-f','rawvideo','-pix_fmt','yuv422p10le','-s','16x16','-i',join(root,'missing.yuv'),'-c:v','prores_aw','-profile:v','hq','-f','mov',join(root,'never.mov')]);
  const edge=await runEdge(new Uint8Array(0),['-f','rawvideo','-pix_fmt','yuv422p10le','-s','16x16','-i','/missing','-c:v','prores_aw','-profile:v','hq','-f','mov','/output']);
  expect(native.status).toBe(254);expect(edge.result.exitCode).toBe(254);expect(edge.opened).toBe(0);expect(existsSync(join(root,'never.mov'))).toBe(false);
});

/** Linear API path: encoder packets equal the sample payloads Native stored in its MOV mdat. */
it.each([
  ['yuv422p10le',70,38,1,false],['yuv422p10le',200,50,3,true],['yuv444p10le',64,32,5,false],['yuva444p10le',70,38,4,true],['yuva444p10le',34,35,null,false]
] as const)('API %s %ix%i profile %s interlaced %s equals Native MOV samples',async(pixelFormat,width,height,profile,interlaced)=>{
  const frames=3,bytes=proresInput(pixelFormat,width,height,frames,'gradient',7),input=join(root,`api-${pixelFormat}-${width}x${height}`),output=input+'.mov';writeFileSync(input,bytes);
  const native=spawnSync('.build/reference/ffmpeg',['-v','error','-y','-f','rawvideo','-pix_fmt',pixelFormat,'-s',`${width}x${height}`,'-i',input,'-c:v','prores_aw',...(profile===null?[]:['-profile:v',String(profile)]),...(interlaced?['-flags','+ildct']:[]),'-fflags','+bitexact',output]);
  expect(native.status,String(native.stderr)).toBe(0);
  const file=readFileSync(output),mdatSize=file.readUInt32BE(28),payload=file.subarray(36,28+mdatSize);
  const encoder=createProresEncoder({width,height,pixelFormat:pixelFormat as ProresEncoderPixelFormat,...(profile===null?{}:{profile}),interlaced,maxPacketBytes:1<<24});
  const frameBytes=proresFrameBytes(pixelFormat,width,height),widths=proresPlaneWidths(pixelFormat,width),packets:Uint8Array[]=[];
  for(let frame=0;frame<frames;frame++){
    const planes:Uint8Array[]=[];let at=frame*frameBytes;for(const w of widths){planes.push(bytes.subarray(at,at+w*height*2));at+=w*height*2;}
    packets.push(encoder.encode({width,height,pixelFormat,planes,linesizes:widths.map(w=>w*2),pts:null,metadata:{}}));
  }
  expect(Buffer.concat(packets).equals(payload)).toBe(true);
  expect(file.includes(Buffer.from(encoder.info.codecTag,'latin1'))).toBe(true);
});
