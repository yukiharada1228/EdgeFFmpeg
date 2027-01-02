import {expect,it} from 'vitest';
import {rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {aemphasisSampleRates} from '../../packages/avfilter/src/audio/reference-libm-domain.js';
import {compare,harness,pcm,referencePlatform,refusal,writeNative} from '../helpers/audio-native.js';
const types=['col','emi','bsi','riaa','cd','50fm','75fm','50kf','75kf'];
it.runIf(referencePlatform)('matches native PCM bytes for every type and mode at every tabulated sample rate, with levels, from every source format and channel count',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-aemphasis-');
  let compared=0,index=0;
  try{
    writeFileSync(join(root,'f64le.raw'),pcm(8,true,4000*2,5));
    for(const rate of aemphasisSampleRates)for(const type of types)for(const mode of ['reproduction','production']){
      const {ours,theirs}=await compare(root,frontend,['-cpuflags','0','-f','f64le','-ar',String(rate),'-ac','2','-i','/f64le.raw','-af',`aemphasis=type=${type}:mode=${mode}`,'-c:a','pcm_f64le','-f','f64le'],`${index++}.f64`);
      expect(ours.equals(theirs),`${rate}/${type}/${mode}`).toBe(true);compared++;
    }
    const chains=['aemphasis','aemphasis=level_in=0.5:level_out=2','aemphasis=level_in=0:type=riaa','aemphasis=level_in=64:level_out=0.01:type=75kf:mode=1','aemphasis=3:0.25:production:bsi','aemphasis=type=8:mode=0:level_out=1.5','aemphasis=type=2+3:mode=1'];
    for(const [raw,width]of [['u8',1],['s16le',2],['s32le',4],['f32le',4],['f64le',8]] as const){
      writeFileSync(join(root,`${raw}.raw`),pcm(width,raw.startsWith('f'),4500*3,6));
      for(const channels of [1,2,3])for(const rate of [22050,48000])for(const chain of chains){
        for(const [format,codec]of raw==='s16le'&&channels===2?([['f64le','pcm_f64le'],['f32le','pcm_f32le'],['s16le','pcm_s16le']] as [string,string][]):([['f64le','pcm_f64le']] as [string,string][])){
          const {ours,theirs}=await compare(root,frontend,['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels),'-i',`/${raw}.raw`,'-af',chain,'-c:a',codec,'-f',format],`${index++}.${format}`);
          expect(ours.equals(theirs),`${raw}/${channels}/${rate}/${chain}/${format}`).toBe(true);compared++;
        }
      }
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  // 14 rates x 9 types x 2 modes; 5 sources x 3 channel counts x 2 rates x 7 chains, s16 stereo also into f32 and s16.
  expect(compared).toBe(14*9*2+5*3*2*7+2*7*2);
},900000);
it.runIf(referencePlatform)('matches native framecrc across frame splits, WAV input, neighbours and input/output selection',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-aemphasis-crc-');
  let compared=0,index=0;
  try{
    writeFileSync(join(root,'in.raw'),pcm(2,false,9000*2,7));
    writeNative(['-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a','copy',join(root,'in.wav')]);
    const chains=['aemphasis','asetnsamples=7:p=0,aemphasis=type=riaa:mode=production,asetnsamples=1000:p=0','aemphasis=type=riaa,aemphasis=type=riaa:mode=production','volume=0.5,aemphasis=type=50kf,aformat=s16'];
    const profiles:[string[],string[]][]=[[[],[]],[['-ss','0.01'],[]],[[],['-ss','0.05']],[[],['-t','0.02']],[[],['-frames:a','2']],[['-t','0.15'],['-ss','0.003','-t','0.05']]];
    for(const input of [['-f','s16le','-ar','44100','-ac','2','-i','/in.raw'],['-i','/in.wav']])for(const chain of chains)for(const [selection,output]of profiles){
      const {ours,theirs}=await compare(root,frontend,['-cpuflags','0',...selection,...input,'-af',chain,...output,'-c:a','pcm_f64le','-bitexact','-f','framecrc'],`${index++}.crc`);
      expect(ours.toString(),`${input.join(' ')}/${chain}/${selection.join(' ')}/${output.join(' ')}`).toBe(theirs.toString());compared++;
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  expect(compared).toBe(2*4*6);
},600000);
it.runIf(referencePlatform)('refuses untabulated sample rates and invalid options before output, beside native status',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-aemphasis-refuse-');
  try{
    writeFileSync(join(root,'in.raw'),pcm(2,false,600*2));
    // [rate, filter, native status, our message]: config_input's sincos/hypot/pow come from the reference libm, tabulated per rate.
    const cases:[number,string,number,string][]=[
      [44000,'aemphasis',0,'aemphasis requires libm sincos(3fc247426bd47de3), which is not tabulated from the reference platform'],
      [7999,'aemphasis=type=75kf',0,'aemphasis requires libm pow(4035f269b86c620c,bfd0000000000000), which is not tabulated from the reference platform'],
      [44100,'aemphasis=level_in=65',222,'Value 65 for aemphasis option level_in out of range [0 - 64]'],[44100,'aemphasis=type=9',222,'Value 9 for aemphasis option type out of range [0 - 8]'],
      [44100,'aemphasis=mode=2',222,'Value 2 for aemphasis option mode out of range [0 - 1]'],[44100,'aemphasis=type=lp',234,'Unable to parse aemphasis option type value lp: Unsupported expression token or function'],
      [44100,'aemphasis=bar=1',8,'Unsupported aemphasis option: bar'],[44100,'aemphasis=enable=1',0,'aemphasis option enable is not implemented'],
      [44100,'aemphasis=1:1:0:4:9',234,'No aemphasis option name near 9']];
    let index=0;
    for(const [rate,chain,status,message]of cases){
      const out=`${index++}.raw`,run=await refusal(root,frontend,['-f','s16le','-ar',String(rate),'-ac','2','-i','/in.raw','-af',chain,'-f','f64le'],out);
      expect(run.status,`${chain} ${run.stderr}`).toBe(status);
      expect(run.result.exitCode,chain).not.toBe(0);expect(run.written,chain).toBe(false);
      expect(run.result.diagnostics[0]?.message,chain).toBe(message);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
