import {expect,it} from 'vitest';
import {rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {compare,harness,pcm,referencePlatform,refusal,writeNative} from '../helpers/audio-native.js';
const sweep=['deesser','deesser=i=1','deesser=i=0.5','deesser=i=0.35:m=0.9:f=0.2','deesser=i=0.8:m=0:f=1','deesser=i=0.6:m=1:f=0.05','deesser=i=0.75:m=0.25:f=0.123456','deesser=i=0.99:m=0.01:f=0.999',
  'deesser=i=0.5:s=i','deesser=i=0.5:s=o','deesser=i=0.5:s=e','deesser=i=0.9:m=0.3:f=0.7:s=e','deesser=0.4:0.6:0.8:2','deesser=i=0.5:s=0','deesser=m=0.5*1:i=0.15*2'];
it.runIf(referencePlatform)('matches native PCM bytes for intensity, max, frequency and every output mode from 1, 2 and 3 channels of every source format at rates on both sides of 44100 Hz',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-deesser-');
  let compared=0,index=0;
  try{
    for(const [raw,width]of [['u8',1],['s16le',2],['s32le',4],['f32le',4],['f64le',8]] as const){
      writeFileSync(join(root,`${raw}.raw`),pcm(width,raw.startsWith('f'),5000*3,1));
      for(const channels of [1,2,3])for(const rate of [8000,22050,44100,48000,96000])for(const chain of raw==='f64le'&&channels===2?sweep:sweep.slice(0,5)){
        const {ours,theirs}=await compare(root,frontend,['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels),'-i',`/${raw}.raw`,'-af',chain,'-c:a','pcm_f64le','-f','f64le'],`${index++}.f64`);
        expect(ours.equals(theirs),`${raw}/${channels}/${rate}/${chain}`).toBe(true);compared++;
      }
    }
    // The whole tabulated grid of i and m (0.01 steps) at 44100 Hz, s16 output.
    writeFileSync(join(root,'grid.raw'),pcm(8,true,3000*2,2));
    for(let k=0;k<=100;k+=3){
      const value=(k/100).toFixed(2),{ours,theirs}=await compare(root,frontend,['-cpuflags','0','-f','f64le','-ar','44100','-ac','2','-i','/grid.raw','-af',`deesser=i=${value}:m=${(1-k/100).toFixed(2)}:f=0.9`,'-c:a','pcm_s16le','-f','s16le'],`${index++}.s16`);
      expect(ours.equals(theirs),value).toBe(true);compared++;
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  // f64 stereo: 15 sweeps at 5 rates; every other source/channel pairing: 5 sweeps at 5 rates; the grid: 34 values.
  expect(compared).toBe(15*5+14*5*5+34);
},900000);
it.runIf(referencePlatform)('matches native framecrc across frame splits, WAV input, neighbours and input/output selection',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-deesser-crc-');
  let compared=0,index=0;
  try{
    writeFileSync(join(root,'in.raw'),pcm(2,false,9000*2,4));
    writeNative(['-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a','copy',join(root,'in.wav')]);
    const chains=['deesser=i=0.7','asetnsamples=7:p=0,deesser=i=0.4:f=0.9,asetnsamples=1000:p=0','deesser=i=0.5,deesser=i=0.5:s=e','volume=2,deesser=i=1:m=0.2,aformat=flt'];
    const profiles:[string[],string[]][]=[[[],[]],[['-ss','0.01'],[]],[[],['-ss','0.05']],[[],['-t','0.02']],[[],['-frames:a','2']],[['-t','0.15'],['-ss','0.003','-t','0.05']]];
    for(const input of [['-f','s16le','-ar','44100','-ac','2','-i','/in.raw'],['-i','/in.wav']])for(const chain of chains)for(const [selection,output]of profiles){
      const {ours,theirs}=await compare(root,frontend,['-cpuflags','0',...selection,...input,'-af',chain,...output,'-c:a','pcm_f64le','-bitexact','-f','framecrc'],`${index++}.crc`);
      expect(ours.toString(),`${input.join(' ')}/${chain}/${selection.join(' ')}/${output.join(' ')}`).toBe(theirs.toString());compared++;
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  expect(compared).toBe(2*4*6);
},600000);
it.runIf(referencePlatform)('refuses untabulated intensity and max values and invalid options before output, beside native status',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-deesser-refuse-');
  try{
    writeFileSync(join(root,'in.raw'),pcm(2,false,600*2));
    // [filter, native status, our message]: pow(i, 5) and __exp10 come from the reference libm and are tabulated on a 0.01 grid.
    const cases:[string,number,string][]=[
      ['deesser=i=0.123',0,'deesser requires libm pow(3fbf7ced916872b0,4014000000000000), which is not tabulated from the reference platform'],
      ['deesser=m=0.555',0,'deesser requires libm exp10(bff116872b020c4a), which is not tabulated from the reference platform'],
      ['deesser=i=1.5',222,'Value 1.5 for deesser option i out of range [0 - 1]'],['deesser=f=-0.1',222,'Value -0.1 for deesser option f out of range [0 - 1]'],
      ['deesser=s=3',222,'Value 3 for deesser option s out of range [0 - 2]'],['deesser=s=x',234,'Unable to parse deesser option s value x: Unsupported expression token or function'],
      ['deesser=foo=1',8,'Unsupported deesser option: foo'],['deesser=enable=0',0,'deesser option enable is not implemented'],
      ['deesser=0.1:0.2:0.3:1:5',234,'No deesser option name near 5']];
    let index=0;
    for(const [chain,status,message]of cases){
      const out=`${index++}.raw`,run=await refusal(root,frontend,['-f','s16le','-ar','8000','-ac','2','-i','/in.raw','-af',chain,'-f','f64le'],out);
      expect(run.status,`${chain} ${run.stderr}`).toBe(status);
      expect(run.result.exitCode,chain).not.toBe(0);expect(run.written,chain).toBe(false);
      expect(run.result.diagnostics[0]?.message,chain).toBe(message);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
