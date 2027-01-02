import {expect,it} from 'vitest';
import {rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {replaygainSampleRates} from '../../packages/avfilter/src/audio/replaygain.js';
import {compare,filterLog,harness,ourLog,pcm,referencePlatform,refusal,writeNative} from '../helpers/audio-native.js';
it.runIf(referencePlatform)('matches native framecrc windows and the track_gain/track_peak summary at every supported sample rate from every source format',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-replaygain-',1<<21);
  let compared=0,index=0;
  try{
    for(const [raw,width]of [['u8',1],['s16le',2],['s32le',4],['f32le',4],['f64le',8]] as const){
      writeFileSync(join(root,`${raw}.raw`),pcm(width,raw.startsWith('f'),23000*2,8));
      for(const rate of raw==='f32le'?replaygainSampleRates:[8000,44100,48000,192000]){
        const {ours,theirs,result,stderr}=await compare(root,frontend,['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac','2','-i',`/${raw}.raw`,'-af','replaygain','-c:a','pcm_f32le','-f','framecrc'],`${index++}.crc`,'info');
        expect(ours.toString(),`${raw}/${rate}`).toBe(theirs.toString());
        const log=filterLog(stderr,'replaygain');expect(log.length,`${raw}/${rate}`).toBe(2);expect(ourLog(result),`${raw}/${rate}`).toEqual(log);compared++;
      }
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  expect(compared).toBe(20+4*4);
},900000);
it.runIf(referencePlatform)('matches native summaries for silence, full scale, gain clipping and neighbours, and stays silent where native never drains the graph',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-replaygain-log-',1<<21);
  let compared=0,index=0;
  try{
    writeFileSync(join(root,'silence.raw'),new Uint8Array(44100*2*2));
    writeFileSync(join(root,'empty.raw'),new Uint8Array(0));
    const loud=new Int16Array(30000*2).map((_,i)=>i%2?-32768:32767);writeFileSync(join(root,'loud.raw'),new Uint8Array(loud.buffer));
    writeFileSync(join(root,'music.raw'),pcm(2,false,70000*2,9));
    writeNative(['-f','s16le','-ar','48000','-ac','2','-i',join(root,'music.raw'),'-c:a','copy',join(root,'music.wav')]);
    const cases:[string[],string,string[],boolean][]=[
      [['-f','s16le','-ar','44100','-ac','2','-i','/silence.raw'],'replaygain',[],true],[['-f','s16le','-ar','44100','-ac','2','-i','/loud.raw'],'replaygain',[],true],
      [['-f','s16le','-ar','48000','-ac','2','-i','/music.raw'],'volume=0.001,replaygain',[],true],[['-f','s16le','-ar','48000','-ac','2','-i','/music.raw'],'volume=8,replaygain',[],true],
      [['-i','/music.wav'],'replaygain',[],true],[['-i','/music.wav'],'asetnsamples=777,replaygain,asetnsamples=1000:p=0',[],true],[['-i','/music.wav'],'replaygain,replaygain',[],true],
      [['-i','/music.wav'],'replaygain,volume=0.5,aformat=s16',[],true],[['-t','0.5','-i','/music.wav'],'replaygain',[],true],[['-ss','0.2','-i','/music.wav'],'replaygain',[],true],
      [['-i','/music.wav'],'replaygain',['-t','0.5'],false],[['-i','/music.wav'],'replaygain',['-frames:a','2'],false],[['-i','/music.wav'],'replaygain',['-ss','0.5'],true],[['-i','/music.wav'],'replaygain',['-t','5'],true],
      [['-i','/music.wav'],'replaygain',['-t','1.458333'],true],[['-i','/music.wav'],'replaygain',['-t','1.46'],true],[['-i','/music.wav'],'replaygain',['-frames:a','30'],true],
      [['-f','s16le','-ar','44100','-ac','2','-i','/empty.raw'],'replaygain',[],true]];
    for(const [input,chain,output,logs]of cases){
      const {ours,theirs,result,stderr}=await compare(root,frontend,['-cpuflags','0',...input,'-af',chain,...output,'-c:a','pcm_s16le','-f','framecrc'],`${index++}.crc`,'info');
      const label=`${input.join(' ')}/${chain}/${output.join(' ')}`;
      expect(ours.toString(),label).toBe(theirs.toString());
      const log=stderr.split('\n').filter(line=>/\] track_(gain|peak) = /.test(line)).map(line=>line.replace(/^\[(\S+) @ 0x[0-9a-f]+\] /,'[$1] '));
      expect(log.length>0,label).toBe(logs);expect(ourLog(result),label).toEqual(log);compared++;
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  expect(compared).toBe(18);
},600000);
it.runIf(referencePlatform)('refuses unsupported rates and layouts and its read-only options before output, beside native status',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-replaygain-refuse-');
  try{
    writeFileSync(join(root,'in.raw'),pcm(2,false,600*6));
    // [rate, channels, filter, native status, our message]: native resamples to a listed rate and remixes to stereo implicitly.
    const cases:[number,number,string,number,string][]=[
      [22000,2,'replaygain',0,'replaygain does not support sample rate 22000'],[44100,1,'replaygain',0,'replaygain requires a stereo layout'],[44100,3,'replaygain',0,'replaygain requires a stereo layout'],
      [44100,2,'replaygain=track_gain=1',234,'replaygain options track_gain and track_peak are read-only']];
    let index=0;
    for(const [rate,channels,chain,status,message]of cases){
      const out=`${index++}.raw`,run=await refusal(root,frontend,['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i','/in.raw','-af',chain,'-f','f32le'],out);
      expect(run.status,`${chain} ${run.stderr}`).toBe(status);
      expect(run.result.exitCode,chain).not.toBe(0);expect(run.written,chain).toBe(false);
      expect(run.result.diagnostics[0]?.message,chain).toBe(message);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
