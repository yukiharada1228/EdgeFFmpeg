import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {exists,native,normalizerHarness,normalizerPinned,speechLike,writeFixture} from '../helpers/normalizer-fixtures.js';
const pinnedIt=normalizerPinned?it:it.skip;
if(!normalizerPinned)console.warn('speechnorm byte comparisons skipped: fmadd contraction and the period scheduling are pinned to the darwin-arm64 reference build');
/** Independent and linked modes, inversion, thresholds, RMS limits, raise/fall extremes, channel selections, and fltp through aformat. */
const grid=[
  'speechnorm','speechnorm=e=6.25:r=0.00001:l=1','speechnorm=l=1','speechnorm=e=50:c=50:t=0.3:i=1','speechnorm=p=0.5:rms=0.1','speechnorm=h=FL:l=1',
  'speechnorm=f=0.1:r=0.2','speechnorm=l=1:rms=0.05:t=0.1','speechnorm=t=1:i=1:l=1','speechnorm=p=0:l=1','speechnorm=e=1:c=1',
  'speechnorm=peak=0.9:expansion=3:compression=4:threshold=0.001:raise=0.01:fall=0.02:channels=FL+FR+FC:invert=0:link=1:rms=0.2','speechnorm=0.8:4:3',
  'aformat=fltp,speechnorm','aformat=fltp,speechnorm=e=6.25:r=0.00001:l=1','aformat=fltp,speechnorm=l=1:i=1:t=0.5:e=20:rms=0.3','volume=0.7,speechnorm=l=1',
];
pinnedIt('matches native framecrc bytes for every option path on s16, f32 and f64 input, mono, stereo and 5.1, into s16/f32/f64',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-speechnorm-');
  try{
    for(const [raw,rate,channels,count,silence]of [['s16le',44100,2,100000,false],['f32le',48000,1,80000,true],['f64le',16000,6,40000,true],['s16le',8000,2,30000,true]] as const){
      const fixture=writeFixture(harness.root,raw,rate,channels,count,silence);
      for(const filter of grid)for(const codec of ['pcm_s16le','pcm_f32le','pcm_f64le'])
        await harness.compare('input.raw',fixture.raw,['-af',filter,'-c:a',codec,'-bitexact','-f','framecrc'],`${raw}/${channels}/${filter}/${codec}`);
    }
    expect(harness.count()).toBe(4*grid.length*3);
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},1800000);
pinnedIt('matches native on WAV input (s16, f32, 5.1 with a WAVEFORMATEXTENSIBLE mask), short and empty inputs, chains and time selection',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-speechnorm-wav-');
  try{
    for(const [raw,channels]of [['s16le',2],['f32le',2],['s16le',6]] as const){
      const fixture=writeFixture(harness.root,raw,44100,channels,90000,true);
      for(const filter of ['speechnorm','speechnorm=e=6.25:r=0.00001:l=1','speechnorm=l=1:h=FL+FR+LFE'])for(const codec of ['pcm_s16le','pcm_f32le'])
        await harness.compare(fixture.wav,[],['-af',filter,'-c:a',codec,'-f','framecrc'],`wav ${raw}/${channels}/${filter}/${codec}`);
    }
    const fixture=writeFixture(harness.root,'s16le',44100,2,100000);
    const chains=['speechnorm=e=6.25:r=0.00001:l=1','speechnorm,asetnsamples=1000','aformat=fltp,speechnorm=l=1,apad=pad_len=100','speechnorm,dynaudnorm=f=70:g=7','volume=0.5,speechnorm','speechnorm=l=1,aformat=s16'];
    for(const chain of chains)for(const selection of [[],['-t','0.5'],['-ss','0.3'],['-ss','0.2','-t','0.4'],['-frames:a','3'],['-to','1']])
      await harness.compare(fixture.wav,[],['-af',chain,...selection,'-c:a','pcm_s16le','-f','framecrc'],`chain ${chain} ${selection.join(' ')}`);
    for(const input of [['-ss','0.37'],['-t','1.1'],['-ss','0.2','-t','0.5']])for(const filter of ['speechnorm','speechnorm=e=6.25:r=0.00001:l=1'])
      await harness.compare(fixture.wav,input,['-af',filter,'-c:a','pcm_s16le','-f','framecrc'],`input ${input.join(' ')} ${filter}`);
    for(const count of [1,700,9000,0]){
      writeFileSync(join(harness.root,'short.raw'),speechLike(count,2,'s16le',true));
      for(const filter of ['speechnorm','speechnorm=l=1','speechnorm=e=6.25:r=0.00001:l=1'])
        await harness.compare('short.raw',['-f','s16le','-ar','44100','-ac','2'],['-af',filter,'-c:a','pcm_f64le','-f','framecrc'],`short ${count} ${filter}`);
    }
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},1800000);
pinnedIt('writes native-identical WAV, AIFF and raw files',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-speechnorm-files-');
  try{
    const fixture=writeFixture(harness.root,'s16le',44100,2,70000,true);
    for(const [format,codec]of [['wav','pcm_s16le'],['wav','pcm_f32le'],['aiff','pcm_s16be'],['f64le','pcm_f64le'],['s16le','pcm_s16le']] as const)for(const input of [fixture.wav,'input.raw'])
      await harness.compare(input,input==='input.raw'?fixture.raw:[],['-af','speechnorm=e=6.25:r=0.00001:l=1','-c:a',codec,'-bitexact','-f',format],`${format}/${codec}/${input}`);
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},600000);
it('refuses unimplemented and invalid forms before any output is opened, recording native status',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-speechnorm-errors-');
  try{
    writeFileSync(join(harness.root,'input.raw'),speechLike(4000,2,'s16le'));
    const before=['-cpuflags','0','-f','s16le','-ar','8000','-ac','2'];
    const cases:[string,string[],boolean,RegExp][]=[
      // Native rejects these too.
      ['expansion 0.5',['-af','speechnorm=e=0.5'],false,/speechnorm e 0.5 is out of range \[1 - 50\]/],
      ['compression 51',['-af','speechnorm=c=51'],false,/out of range \[1 - 50\]/],
      ['raise 2',['-af','speechnorm=raise=2'],false,/out of range \[0 - 1\]/],
      ['unknown option',['-af','speechnorm=foo=1'],false,/Unsupported speechnorm option: foo/],
      ['bool text',['-af','speechnorm=l=maybe'],false,/Unsupported speechnorm l value: maybe/],
      ['eleventh positional',['-af','speechnorm=0.95:2:2:0:0.001:0.001:all:0:0:0:1'],false,/Unsupported speechnorm option/],
      // Native accepts these; they are not implemented and never approximated.
      ['timeline',['-af','speechnorm=enable=gte(t\\,0.1)'],true,/speechnorm timeline enable is not implemented/],
      ['exponent',['-af','speechnorm=r=1e-5'],true,/Unsupported speechnorm r value: 1e-5/],
      ['channel count',['-af','speechnorm=h=2c'],true,/Unsupported speechnorm channels value: 2c/],
      ['reframed input',['-af','asetnsamples=100,speechnorm'],true,/speechnorm after the asetnsamples filter is not implemented/],
      ['normalised input',['-af','dynaudnorm,speechnorm'],true,/speechnorm after the dynaudnorm filter is not implemented/],
      ['rate conversion',['-af','speechnorm','-ar','16000'],true,/speechnorm with sample rate conversion is not implemented/],
    ];
    for(const [label,args,nativeAccepts,message]of cases){
      const out=`/refused-${label.replace(/\W/g,'-')}.crc`,result=await harness.frontend.exec([...before,'-i','/input.raw',...args,'-f','framecrc',out]);
      const status=spawnSync(native,['-v','error',...before,'-i',join(harness.root,'input.raw'),...args,'-f','framecrc','-']).status;
      expect(status===0,label).toBe(nativeAccepts);
      expect(result.exitCode,label).not.toBe(0);
      expect(result.diagnostics.at(-1)?.message,label).toMatch(message);
      expect(exists(harness.root,out),label).toBe(false);
    }
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},120000);
