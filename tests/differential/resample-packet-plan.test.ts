import {expect,it,beforeAll,afterAll} from 'vitest';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
beforeAll(()=>{localReferenceIdentity();});
afterAll(()=>{localReferenceIdentity();});
import {execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {schedulePacketSections,resamplePacketSchedule,slicePacketSchedule} from '../../packages/avformat/src/packet-schedule.js';
import {pcmPacketSpan} from '../../packages/avformat/src/time-range.js';
it('plans native automatic resampler packet lengths across startup rational phases and EOF draining',()=>{
  const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-resample-packets-'));
  try{
    for(const [inputRate,outputRate]of [[8000,16000],[16000,8000],[44100,48001],[48001,44100],[8000,16001],[100,8000],[8000,100],[1,8000]])for(const samples of [0,1,21,24,33,65,257,1539])for(const span of [pcmPacketSpan(inputRate!),1n,7n,32n]){
      if(inputRate===1&&samples!>65)continue;
      const sourceSamples=inputRate===8000&&outputRate===100&&samples===1539?4097:samples!;
      writeFileSync(join(root,'input.raw'),new Uint8Array(sourceSamples*2));
      const filter=span===pcmPacketSpan(inputRate!)?[]:['-af',`asetnsamples=${span}:p=0`];
      const text=execFileSync(resolve('.build/reference/ffmpeg'),['-v','error','-cpuflags','0','-f','s16le','-ar',String(inputRate),'-ac','1','-i',join(root,'input.raw'),...filter,'-ar',String(outputRate),'-c:a','pcm_f64le','-bitexact','-f','framecrc','-'],{encoding:'utf8'});
      const expected=text.split('\n').filter(line=>line.startsWith('0,')).map(line=>BigInt(line.split(',')[3]!.trim())),source=schedulePacketSections(sourceSamples?[{samples:BigInt(sourceSamples),span}]:[]),plan=resamplePacketSchedule(source,inputRate!,outputRate!),label=`${samples}/${inputRate}->${outputRate}/${span}`;
      expect(plan.packetCount,label).toBe(BigInt(expected.length));let sum=0n;for(let index=0;index<expected.length;index++){sum+=expected[index]!;expect(plan.samplesForPackets(BigInt(index+1)),`${label}/${index}`).toBe(sum);}expect(plan.sampleCount,label).toBe(sum);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},60000);

it('preserves Native partial packet lengths when trimming before automatic resampling',()=>{
 const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-trim-packets-'));
 try{
  for(const [inputRate,outputRate]of [[8000,16000],[16000,8000],[44100,48001]])for(const span of [7n,32n,512n])for(const [start,end]of [[0,1539],[3,1493],[511,1027],[1538,1540]]){
   writeFileSync(join(root,'input.raw'),new Uint8Array(1539*2));
   const text=execFileSync(resolve('.build/reference/ffmpeg'),['-v','error','-cpuflags','0','-f','s16le','-ar',String(inputRate),'-ac','1','-i',join(root,'input.raw'),'-af',`asetnsamples=${span}:p=0,atrim=start_sample=${start}:end_sample=${end}`,'-ar',String(outputRate),'-c:a','pcm_f64le','-bitexact','-f','framecrc','-'],{encoding:'utf8'});
   const expected=text.split('\n').filter(line=>line.startsWith('0,')).map(line=>BigInt(line.split(',')[3]!.trim()));
   const selected=slicePacketSchedule(schedulePacketSections([{samples:1539n,span}]),BigInt(start!),BigInt(end!-start!)),plan=resamplePacketSchedule(selected,inputRate!,outputRate!),label=`${inputRate}->${outputRate}/${span}/${start}:${end}`;
   expect(plan.packetCount,label).toBe(BigInt(expected.length));let sum=0n;
   for(let index=0;index<expected.length;index++){sum+=expected[index]!;expect(plan.samplesForPackets(BigInt(index+1)),`${label}/${index}`).toBe(sum);}
   expect(plan.sampleCount,label).toBe(sum);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},60000);

it('matches Native atrim stream payloads and packet timestamps across greedy constraints',async()=>{
 const {trimAudio,planAudioTrim}=await import('@edge-ffmpeg/avfilter');
 type Selection=Parameters<typeof trimAudio>[1];
 const profiles:readonly {text:string;selection:Selection}[]=[
  {text:'atrim',selection:{}},
  {text:'atrim=start_sample=3:end_sample=73',selection:{startSample:3n,endSample:73n}},
  {text:'atrim=start=0.000188:end=0.009125',selection:{start:188n,end:9125n}},
  {text:'atrim=start_pts=3:end_pts=73',selection:{startPts:3n,endPts:73n}},
  {text:'atrim=start_sample=13:start_pts=7:end_sample=41:end_pts=67',selection:{startSample:13n,startPts:7n,endSample:41n,endPts:67n}},
  {text:'atrim=start_sample=3:duration=0.004125',selection:{startSample:3n,duration:4125n}},
  {text:'atrim=start=-0.000188:start_pts=5:end=0.008:end_pts=31',selection:{start:-188n,startPts:5n,end:8000n,endPts:31n}},
  {text:'atrim=end_sample=0',selection:{endSample:0n}},
  {text:'atrim=start_sample=10000',selection:{startSample:10000n}},
  {text:'atrim=duration=0',selection:{duration:0n}},
  {text:'atrim=start_sample=37:end_sample=3:end_pts=13:duration=0.003',selection:{startSample:37n,endSample:3n,endPts:13n,duration:3000n}},
  {text:'atrim=duration=0.000001',selection:{duration:1n}}
 ];
 const crc=(bytes:Uint8Array)=>{let a=0,b=0;for(const byte of bytes){a=(a+byte)%65521;b=(b+a)%65521;}return b*65536+a;};
 for(const rate of [8000,11025])for(const span of [7,32])for(const origin of [-31,0,47])for(const channels of [1,2])for(const planar of [false,true])for(const profile of profiles){
  const samples=257,bytes=Uint8Array.from({length:samples*channels*2},(_,i)=>(i*37+71)%256),label=`${rate}/${span}/${origin}/${channels}/${planar}/${profile.text}`;
  const before=['-v','error','-cpuflags','0','-copyts','-f','s16le','-ar',String(rate),'-ac',String(channels),'-i','pipe:0','-af',`aformat=sample_fmts=${planar?'s16p':'s16'},asetnsamples=${span}:p=0,asetpts=PTS+${origin},${profile.text}`,'-c:a','pcm_s16le'];
  const expected=execFileSync(resolve('.build/reference/ffmpeg'),[...before,'-f','s16le','pipe:1'],{input:bytes});
  const text=execFileSync(resolve('.build/reference/ffmpeg'),[...before,'-f','framecrc','pipe:1'],{input:bytes,encoding:'utf8'});
  const expectedPackets=text.split('\n').filter(line=>line.startsWith('0,')).map(line=>{const parts=line.split(',').map(s=>s.trim());return {pts:BigInt(parts[2]!),samples:Number(parts[3]),bytes:Number(parts[4]),crc:Number(parts[5])};});
  const source=async function*(){for(let start=0;start<samples;start+=span){const count=Math.min(span,samples-start),planes=planar?Array.from({length:channels},(_,ch)=>Uint8Array.from({length:count*2},(_,i)=>bytes[(start+Math.floor(i/2))*channels*2+ch*2+i%2]!)):[bytes.subarray(start*channels*2,(start+count)*channels*2)];yield {sampleRate:rate,channels,channelLayout:channels===1?'mono':'stereo',sampleFormat:planar?'s16p':'s16',samples:count,planes,pts:{value:BigInt(origin+start),timeBase:{num:1n,den:BigInt(rate)}}};}};
  const payload:Buffer[]=[],packets=[];
  for await(const frame of trimAudio(source(),profile.selection,{maxFrameBytes:4096})){
   const data=planar?Uint8Array.from({length:frame.samples*channels*2},(_,i)=>frame.planes[Math.floor(i/2)%channels]![Math.floor(i/(channels*2))*2+i%2]!):frame.planes[0]!;
   payload.push(Buffer.from(data));packets.push({pts:frame.pts!.value,samples:frame.samples,bytes:data.length,crc:crc(data)});
  }
  expect(Buffer.concat(payload),label).toEqual(expected);expect(packets,label).toEqual(expectedPackets);
  const plan=planAudioTrim(profile.selection,BigInt(samples),rate,BigInt(origin));
  expect(plan.samples,label).toBe(BigInt(expected.length/(channels*2)));expect(plan.origin,label).toBe(expectedPackets[0]?.pts??null);
 }
},60000);
