import {expect,it} from 'vitest';
import {rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {compare,harness,pcm,referencePlatform,refusal,writeNative} from '../helpers/audio-native.js';
const sources=[['u8',1],['s16le',2],['s32le',4],['f32le',4],['f64le',8]] as const;
/** Every mode by name and number, each balance mode in and out on both sides, mutes, phase inversions, side/middle level, balance and
 * pan, stereo base both signs, delay both signs, whole-degree phase rotation and the level limits. */
const sweep=['stereotools',...['lr>lr','lr>ms','ms>lr','lr>ll','lr>rr','lr>l+r','lr>rl','ms>ll','ms>rr','ms>rl','lr>l-r'].map(mode=>`stereotools=mode=${mode}:slev=0.7:sbal=0.3:mlev=1.6:mpan=-0.4`),
  'stereotools=mode=9:slev=3:sbal=-0.8:mlev=0.25:mpan=0.9','stereotools=mode=2:sbal=-1:mpan=1','stereotools=mode=7:sbal=1:mpan=-1:slev=64:mlev=0.015625',
  ...['balance','amplitude','power'].flatMap(mode=>[`stereotools=bmode_in=${mode}:balance_in=0.35:bmode_out=${mode}:balance_out=-0.6`,`stereotools=bmode_in=${mode}:balance_in=-1:bmode_out=${mode}:balance_out=1`]),
  'stereotools=bmode_in=2:balance_in=0.75:bmode_out=1:balance_out=0.2','stereotools=mutel=1','stereotools=muter=true:phasel=1','stereotools=phaser=on:phasel=yes',
  'stereotools=base=0.6','stereotools=base=-0.45:mode=ms>lr','stereotools=base=1','stereotools=base=-1',
  'stereotools=delay=7.3','stereotools=delay=-12','stereotools=delay=20','stereotools=delay=-0.01','stereotools=delay=0.2:base=0.3',
  'stereotools=phase=90','stereotools=phase=1','stereotools=phase=180:base=0.2','stereotools=phase=359','stereotools=phase=360','stereotools=phase=45:delay=-3:mode=lr>ms',
  'stereotools=level_in=0.015625:level_out=64','stereotools=level_in=3.5:level_out=0.2:mode=lr>l-r',
  'stereotools=0.5:2:0.1:-0.2:0:1:0:0:1:6:0.9:0.1:1.2:-0.3:0.4:-5:50:30:1:2',
  'stereotools=mode=ms>rl:slev=0.5:sbal=0.25:mlev=2:mpan=-0.5:base=0.3:delay=-7.5:phase=270:bmode_in=power:balance_in=0.4:bmode_out=amplitude:balance_out=-0.15:mutel=0:phaser=1:level_in=1.25:level_out=0.8'];
it.runIf(referencePlatform)('matches native PCM bytes for every mode, balance mode, mute/phase, base, delay and phase option at 8000/44100/48000 Hz from every stereo source format',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-stereotools-');
  let compared=0,index=0;
  try{
    for(const [raw,width]of sources){
      writeFileSync(join(root,`${raw}.raw`),pcm(width,raw.startsWith('f'),6000*2));
      for(const rate of [8000,44100,48000])for(const chain of raw==='f64le'||rate===44100?sweep:sweep.slice(0,12))for(const [format,codec]of raw==='f64le'&&rate===44100&&chain.length<40?([['f64le','pcm_f64le'],['f32le','pcm_f32le'],['s16le','pcm_s16le']] as [string,string][]):([['f64le','pcm_f64le']] as [string,string][])){
        const {ours,theirs}=await compare(root,frontend,['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac','2','-i',`/${raw}.raw`,'-af',chain,'-c:a',codec,'-f',format],`${index++}.${format}`);
        expect(ours.equals(theirs),`${raw}/${rate}/${chain}/${format}`).toBe(true);compared++;
      }
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  // f64 input: 44 sweeps at 3 rates plus f32/s16 output for the 19 short sweeps at 44100 Hz (170); each other source: all 44 sweeps at
  // 44100 Hz and the default plus 11 modes at 8000/48000 Hz (68).
  expect(compared).toBe(132+38+4*68);
},900000);
it.runIf(referencePlatform)('matches native framecrc across frame splits, WAV input, neighbours, input/output selection and frame limits, with the delay line wrapping',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-stereotools-crc-');
  let compared=0,index=0;
  try{
    writeFileSync(join(root,'in.raw'),pcm(2,false,9000*2));
    writeNative(['-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a','copy',join(root,'in.wav')]);
    const chains=['stereotools=delay=-20:base=0.5','asetnsamples=7:p=0,stereotools=delay=19.9:phase=10,asetnsamples=1000:p=0','stereotools=mode=lr>ms,stereotools=mode=ms>lr','volume=0.5,stereotools=bmode_out=power:balance_out=0.3,aformat=fltp'];
    const profiles:[string[],string[]][]=[[[],[]],[['-ss','0.01'],[]],[[],['-ss','0.05']],[[],['-t','0.02']],[[],['-frames:a','2']],[['-t','0.15'],['-ss','0.003','-t','0.05']]];
    for(const input of [['-f','s16le','-ar','44100','-ac','2','-i','/in.raw'],['-i','/in.wav']])for(const chain of chains)for(const [selection,output]of profiles){
      const {ours,theirs}=await compare(root,frontend,['-cpuflags','0',...selection,...input,'-af',chain,...output,'-c:a','pcm_f64le','-bitexact','-f','framecrc'],`${index++}.crc`);
      expect(ours.toString(),`${input.join(' ')}/${chain}/${selection.join(' ')}/${output.join(' ')}`).toBe(theirs.toString());compared++;
    }
    // The delay line holds FFALIGN((rate + 9) / 10, 2) doubles: odd-sized rings at low rates, delays reaching the ring size.
    writeFileSync(join(root,'wrap.raw'),pcm(8,true,8000*2,3));
    for(const rate of [15,100,1001,11025,96000,192000])for(const chain of ['stereotools=delay=20','stereotools=delay=-19.99:base=-0.2']){
      const {ours,theirs}=await compare(root,frontend,['-cpuflags','0','-f','f64le','-ar',String(rate),'-ac','2','-i','/wrap.raw','-af',chain,'-c:a','pcm_f64le','-f','f64le'],`${index++}.f64`);
      expect(ours.equals(theirs),`${rate}/${chain}`).toBe(true);compared++;
    }
  }finally{rmSync(root,{recursive:true,force:true});}
  expect(compared).toBe(2*4*6+12);
},600000);
it.runIf(referencePlatform)('refuses mono, multichannel, softclip, untabulated phases and invalid options before output, beside native status',async()=>{
  const {root,frontend}=await harness('edgeffmpeg-stereotools-refuse-');
  try{
    writeFileSync(join(root,'in.raw'),pcm(2,false,600*6));
    // [channels, filter, native status, our message]: native remixes mono/3.0 implicitly and runs softclip and fractional phases (libm).
    const cases:[number,string,number,string][]=[
      [1,'stereotools',0,'stereotools requires a stereo layout'],[3,'stereotools=mode=lr>ms',0,'stereotools requires a stereo layout'],
      [2,'stereotools=softclip=1',0,'stereotools softclip requires per-sample libm atan, which is not implemented'],
      [2,'stereotools=phase=12.5',0,'stereotools requires libm sincos(3fcbecde5da115a9), which is not tabulated from the reference platform'],
      [2,'stereotools=level_in=0',222,'Value 0 for stereotools option level_in out of range [0.015625 - 64]'],[2,'stereotools=delay=20.5',222,'Value 20.5 for stereotools option delay out of range [-20 - 20]'],
      [2,'stereotools=mode=11',222,'Value 11 for stereotools option mode out of range [0 - 10]'],[2,'stereotools=bmode_in=3',222,'Value 3 for stereotools option bmode_in out of range [0 - 2]'],
      [2,'stereotools=sclevel=0.5',222,'Value 0.5 for stereotools option sclevel out of range [1 - 100]'],[2,'stereotools=phase=-1',222,'Value -1 for stereotools option phase out of range [0 - 360]'],
      [2,'stereotools=mutel=2',234,'Unable to parse stereotools option mutel value 2 as boolean'],[2,'stereotools=mode=lr>xx',234,'Unable to parse stereotools option mode value lr>xx: Unsupported expression token or function'],
      [2,'stereotools=foo=1',8,'Unsupported stereotools option: foo'],[2,'stereotools=enable=1',0,'stereotools option enable is not implemented'],
      [2,'stereotools=1:1:0:0:0:0:0:0:0:0:1:0:1:0:0:0:1:0:0:0:1',234,'No stereotools option name near 1'],[2,'stereotools=level_in=2:0.5',234,'No stereotools option name near 0.5']];
    let index=0;
    for(const [channels,chain,status,message]of cases){
      const out=`${index++}.raw`,run=await refusal(root,frontend,['-f','s16le','-ar','8000','-ac',String(channels),'-i','/in.raw','-af',chain,'-f','f64le'],out);
      expect(run.status,`${chain} ${run.stderr}`).toBe(status);
      expect(run.result.exitCode,chain).not.toBe(0);expect(run.written,chain).toBe(false);
      expect(run.result.diagnostics[0]?.message,chain).toBe(message);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
