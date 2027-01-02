import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend,probeAsfInput,asfProbeDecoderFields} from '@edge-ffmpeg/avformat';
import type {AsfProbeResult} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {packetCases,headerCases,refusalCases,nativeErrorCases} from '../helpers/asf-cases.js';
const native=resolve('.build/reference/ffmpeg'),ffprobe=resolve('.build/reference/ffprobe');
const budget={maxResidentBytes:1<<26,maxBufferBytes:4096,maxPendingPackets:64,maxCpuTimeMs:120000};
function checkReference(){
  const lock=JSON.parse(readFileSync('compat/upstream.lock.json','utf8')) as {commit:string},metadata=JSON.parse(readFileSync('.build/reference/build-metadata.json','utf8')) as {commit:string};
  expect(metadata.commit).toBe(lock.commit);
  expect(execFileSync(native,['-v','error','-demuxers'],{encoding:'utf8'})).toMatch(/D\s+asf\s+ASF/);
}
async function session(prefix:string){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:4096,maxWriteBytes:4096});
  return {root,filesystem,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget})};
}
function generate(root:string,name:string,args:readonly string[]){const run=spawnSync(native,['-nostdin','-v','error','-y',...args,join(root,name)]);expect(run.status,`${name}: ${run.stderr}`).toBe(0);}
function nativeCrc(root:string,before:readonly string[],input:string,after:readonly string[]):{status:number;text:string|null}{
  const out=join(root,'native.crc');rmSync(out,{force:true});
  const run=spawnSync(native,['-nostdin','-v','error','-y',...before,'-i',join(root,input),...after,'-f','framecrc',out]);
  return {status:run.status??-1,text:run.status===0&&existsSync(out)?readFileSync(out,'utf8'):null};
}
/** ffprobe JSON, with every tags object re-read in order so duplicated keys survive. */
function nativeProbe(root:string,input:string):{streams:Record<string,unknown>[];format:Record<string,unknown>}{
  const run=spawnSync(ffprobe,['-v','error','-show_format','-show_streams','-of','json',input],{cwd:root,encoding:'utf8'});
  expect(run.status,run.stderr).toBe(0);
  const parsed=JSON.parse(run.stdout) as {streams:Record<string,unknown>[];format:Record<string,unknown>};
  const blocks=[...run.stdout.matchAll(/"tags": \{\n([\s\S]*?)\n\s*\}/g)].map(match=>match[1]!.split('\n').map(line=>JSON.parse(`[${line.trim().replace(/,$/,'').replace(/": "/,'", "')}]`) as [string,string]));
  let next=0;
  for(const holder of [...parsed.streams,parsed.format])if(holder.tags)holder.tags=blocks[next++];
  return parsed;
}
/** Every field the port produces equals native's; native fields it omits are only the declared decoder-filled ones. */
function expectProbe(expected:ReturnType<typeof nativeProbe>,actual:AsfProbeResult,label:string){
  const compare=(want:Record<string,unknown>,got:Record<string,unknown>,path:string)=>{
    for(const key of new Set([...Object.keys(want),...Object.keys(got)])){
      if(!(key in got)&&asfProbeDecoderFields.includes(key))continue;
      expect(JSON.stringify(got[key]),`${label} ${path}.${key}`).toBe(JSON.stringify(want[key]));
    }
  };
  expect(actual.streams.length,label).toBe(expected.streams.length);
  expected.streams.forEach((stream,i)=>compare(stream,actual.streams[i] as Record<string,unknown>,`stream${i}`));
  compare(expected.format,actual.format as Record<string,unknown>,'format');
}
async function edgeProbe(filesystem:Awaited<ReturnType<typeof createNodeFileSystem>>,name:string){
  return probeAsfInput(await filesystem.openRead('/'+name),name,{maxReadBytes:64,maxHeaderBytes:1<<20,maxPacketBytes:1<<24,maxBufferedBytes:1<<26});
}
type Session=Awaited<ReturnType<typeof session>>;
async function compareCrc(session:Session,input:string,before:readonly string[],after:readonly string[],label:string){
  const expected=nativeCrc(session.root,before,input,after);
  expect(expected.status,label).toBe(0);
  rmSync(join(session.root,'edge.crc'),{force:true});
  const result=await session.ffmpeg.exec([...before,'-i','/'+input,...after,'-f','framecrc','/edge.crc']);
  expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(0);
  expect(readFileSync(join(session.root,'edge.crc'),'utf8'),label).toBe(expected.text);
}
const videoCodecs=['wmv1','wmv2','msmpeg4','msmpeg4v2'],rates=['10','30000/1001','24000/1001','7.5','60'];
const audioCodecs=['pcm_s16le','pcm_u8','pcm_s24le','pcm_s32le','pcm_f32le','pcm_f64le','pcm_alaw','pcm_mulaw','adpcm_ms','wmav1','wmav2'];
it('matches native -c copy framecrc and ffprobe fields on reference-written WMV video across codecs, rates and lengths',async()=>{
  checkReference();const s=await session('edgeffmpeg-asf-video-');let compared=0;
  try{
    for(const codec of videoCodecs)for(const rate of rates){
      const name=`${codec}-${rate.replace(/[/.]/g,'_')}.wmv`;
      generate(s.root,name,['-f','lavfi','-i',`testsrc=s=32x24:r=${rate}:d=2.5`,'-c:v',codec]);
      await compareCrc(s,name,[],['-c','copy'],name);await compareCrc(s,name,[],['-c:v','copy','-bitexact'],name+'/bitexact');
      expectProbe(nativeProbe(s.root,name),await edgeProbe(s.filesystem,name),name);compared+=3;
    }
    // Lengths around the 41-frame and 5-second stream-probing limits change which packets carry a duration.
    for(const seconds of ['0.04','0.3','1.6','4.1','6','12']){
      const name=`length-${seconds}.wmv`;
      generate(s.root,name,['-f','lavfi','-i',`testsrc=s=32x24:r=25:d=${seconds}`,'-c:v','wmv2']);
      await compareCrc(s,name,[],['-c','copy'],name);expectProbe(nativeProbe(s.root,name),await edgeProbe(s.filesystem,name),name);compared+=2;
    }
    generate(s.root,'nosar.wmv',['-f','lavfi','-i','testsrc=s=48x32:r=25:d=1','-vf','setsar=0','-c:v','wmv2']);
    generate(s.root,'sar.wmv',['-f','lavfi','-i','testsrc=s=48x32:r=25:d=1','-vf','setsar=4/3','-c:v','msmpeg4']);
    for(const name of ['nosar.wmv','sar.wmv']){await compareCrc(s,name,[],['-c','copy'],name);expectProbe(nativeProbe(s.root,name),await edgeProbe(s.filesystem,name),name);compared+=2;}
    expect(compared).toBe(videoCodecs.length*rates.length*3+6*2+2*2);
  }finally{rmSync(s.root,{recursive:true,force:true});}
},600000);
it('matches native -c copy framecrc and ffprobe fields on reference-written ASF audio across codecs, rates and layouts',async()=>{
  checkReference();const s=await session('edgeffmpeg-asf-audio-');let compared=0;
  try{
    for(const codec of audioCodecs)for(const rate of [8000,44100])for(const channels of [1,2]){
      const name=`${codec}-${rate}-${channels}.asf`;
      generate(s.root,name,['-f','lavfi','-i',`sine=f=440:d=1.3:r=${rate}`,'-ac',String(channels),'-c:a',codec]);
      await compareCrc(s,name,[],['-c:a','copy'],name);await compareCrc(s,name,['-f','asf'],['-acodec','copy','-bitexact'],name+'/declared');
      expectProbe(nativeProbe(s.root,name),await edgeProbe(s.filesystem,name),name);compared+=3;
    }
    for(const [name,channels,codec] of [['surround.asf',6,'pcm_s16le'],['three.asf',3,'pcm_s24le'],['quad.wma',4,'pcm_f32le']] as const){
      generate(s.root,name,['-f','lavfi','-i','sine=f=300:d=1:r=48000','-ac',String(channels),'-c:a',codec]);
      await compareCrc(s,name,[],['-c','copy'],name);expectProbe(nativeProbe(s.root,name),await edgeProbe(s.filesystem,name),name);compared+=2;
    }
    expect(compared).toBe(audioCodecs.length*4*3+3*2);
  }finally{rmSync(s.root,{recursive:true,force:true});}
},600000);
it('matches native on interleaved audio and video, metadata, languages and stream selection',async()=>{
  checkReference();const s=await session('edgeffmpeg-asf-mixed-');let compared=0;
  try{
    const mixed:string[]=[];
    for(const video of ['wmv2','msmpeg4'])for(const audio of ['wmav2','pcm_s16le','adpcm_ms'])for(const rate of ['25','30000/1001']){
      const name=`${video}-${audio}-${rate.replace('/','_')}.wmv`;mixed.push(name);
      generate(s.root,name,['-f','lavfi','-i',`testsrc=s=48x32:r=${rate}:d=3`,'-f','lavfi','-i','sine=f=300:d=3.2','-c:v',video,'-c:a',audio]);
    }
    generate(s.root,'long.wmv',['-f','lavfi','-i','testsrc=s=48x32:r=25:d=7','-f','lavfi','-i','sine=f=300:d=7','-c:v','wmv2','-c:a','wmav2']);mixed.push('long.wmv');
    generate(s.root,'meta.wmv',['-f','lavfi','-i','testsrc=s=48x32:r=25:d=2','-f','lavfi','-i','sine=f=300:d=2','-c:v','wmv1','-c:a','wmav1','-metadata','title=Title é','-metadata','artist=Artist','-metadata','album=Album','-metadata','comment=Comment','-metadata','genre=Rock','-metadata','copyright=Copy','-metadata','date=2024','-metadata','track=3']);mixed.push('meta.wmv');
    generate(s.root,'languages.asf',['-f','lavfi','-i','sine=f=300:d=1','-f','lavfi','-i','sine=f=500:d=1','-f','lavfi','-i','sine=f=700:d=1','-map','0','-map','1','-map','2','-ac','1','-c:a','pcm_s16le','-metadata:s:a:0','language=eng','-metadata:s:a:1','language=fre','-metadata:s:a:2','language=jpn']);mixed.push('languages.asf');
    generate(s.root,'twovideo.wmv',['-f','lavfi','-i','testsrc=s=48x32:r=25:d=1','-f','lavfi','-i','testsrc=s=64x48:r=10:d=1','-f','lavfi','-i','sine=f=300:d=1','-map','0','-map','1','-map','2','-c:v','wmv2','-c:a','pcm_u8']);mixed.push('twovideo.wmv');
    for(const name of mixed){await compareCrc(s,name,[],['-c','copy'],name);expectProbe(nativeProbe(s.root,name),await edgeProbe(s.filesystem,name),name);compared+=2;}
    const selections:(readonly string[])[]=[['-map','0','-c','copy'],['-map','0:a','-c','copy'],['-map','0:v','-c','copy'],['-map','0:1','-map','0:0','-c','copy'],['-map','0:v:1','-map','0:a:0','-c:v:0','copy','-c:a','copy'],['-vn','-c','copy'],['-an','-c','copy'],['-map','0:2','-map','0:2','-c','copy']];
    for(const name of ['twovideo.wmv','languages.asf','wmv2-wmav2-25.wmv'])for(const args of selections){
      const label=`${name} ${args.join(' ')}`,expected=nativeCrc(s.root,[],name,args);
      const result=await s.ffmpeg.exec(['-y','-i','/'+name,...args,'-f','framecrc','/edge.crc']);
      if(expected.status!==0){expect(result.exitCode,label).not.toBe(0);compared++;continue;}
      expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(0);
      expect(readFileSync(join(s.root,'edge.crc'),'utf8'),label).toBe(expected.text);compared++;
    }
    expect(compared).toBe(mixed.length*2+3*selections.length);
  }finally{rmSync(s.root,{recursive:true,force:true});}
},600000);
it('matches native on synthetic data-packet layouts and header objects the reference muxer never writes',async()=>{
  checkReference();const s=await session('edgeffmpeg-asf-synthetic-');let compared=0;
  try{
    const cases=[...packetCases(),...headerCases()];
    for(const c of cases){
      const name=`${c.name}.asf`;writeFileSync(join(s.root,name),c.file);
      await compareCrc(s,name,[],['-c','copy'],c.name);
      expectProbe(nativeProbe(s.root,name),await edgeProbe(s.filesystem,name),c.name);compared+=2;
    }
    expect(compared).toBe(cases.length*2);
  }finally{rmSync(s.root,{recursive:true,force:true});}
},600000);
it('refuses inputs and options outside the port before opening an output, and mirrors native open failures',async()=>{
  checkReference();const s=await session('edgeffmpeg-asf-refuse-');let checked=0;
  try{
    for(const c of refusalCases()){
      const name=`${c.name}.asf`;writeFileSync(join(s.root,name),c.file);
      // Native accepts these (with diverging or lossy output); the port refuses them explicitly instead.
      expect(nativeCrc(s.root,[],name,['-c','copy']).status,c.name).toBe(0);
      const result=await s.ffmpeg.exec(['-i','/'+name,'-c','copy','-f','framecrc','/out.crc']);
      expect(result.exitCode,c.name).toBe(1);expect(result.diagnostics.at(-1)?.message,c.name).toMatch(c.message);
      expect(existsSync(join(s.root,'out.crc')),c.name).toBe(false);checked++;
    }
    for(const c of nativeErrorCases()){
      const name=`${c.name}.asf`;writeFileSync(join(s.root,name),c.file);
      const expected=nativeCrc(s.root,['-f','asf'],name,['-c','copy']),result=await s.ffmpeg.exec(['-f','asf','-i','/'+name,'-c','copy','-f','framecrc','/out.crc']);
      expect(expected.status,c.name).not.toBe(0);expect(result.exitCode,`${c.name} ${JSON.stringify(result.diagnostics)}`).toBe(expected.status);
      expect(existsSync(join(s.root,'out.crc')),c.name).toBe(false);checked++;
    }
    generate(s.root,'plain.wmv',['-f','lavfi','-i','testsrc=s=32x24:r=25:d=1','-f','lavfi','-i','sine=d=1','-c:v','wmv2','-c:a','wmav2']);
    const options:[readonly string[],readonly string[],RegExp][]=[
      [['-ss','0.5'],['-c','copy'],/ASF input seeking \(-ss\) is not implemented/],
      [[],[],/requires stream copy/],
      [[],['-c:v','copy'],/requires stream copy \(-c copy\) for every selected stream/],
      [[],['-c','copy','-t','1'],/Unsupported ASF output option: -t/],
      [['-t','1'],['-c','copy'],/Unsupported ASF input option: -t/],
      [[],['-c','copy','-map','0:s'],/Unsupported ASF stream map/],
    ];
    for(const [before,after,message] of options){
      const result=await s.ffmpeg.exec([...before,'-i','/plain.wmv',...after,'-f','framecrc','/out.crc']);
      expect(result.exitCode,message.source).toBe(1);expect(result.diagnostics.at(-1)?.message).toMatch(message);expect(existsSync(join(s.root,'out.crc'))).toBe(false);checked++;
    }
    const wav=await s.ffmpeg.exec(['-i','/plain.wmv','-c','copy','/out.wav']);
    expect(wav.exitCode).toBe(1);expect(wav.diagnostics.at(-1)?.message).toMatch(/requires explicit -f framecrc/);expect(existsSync(join(s.root,'out.wav'))).toBe(false);checked++;
    expect(checked).toBe(refusalCases().length+nativeErrorCases().length+options.length+1);
  }finally{rmSync(s.root,{recursive:true,force:true});}
},600000);
