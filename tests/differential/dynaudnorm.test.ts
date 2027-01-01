import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {exists,native,normalizerHarness,normalizerPinned,speechLike,writeFixture} from '../helpers/normalizer-fixtures.js';
const pinnedIt=normalizerPinned?it:it.skip;
if(!normalizerPinned)console.warn('dynaudnorm byte comparisons skipped: erf/exp and fmadd contraction are pinned to the darwin-arm64 reference build');
/** Every option and option path: defaults, the two scoped commands, both boundary modes, coupling, DC correction, compression (coupled and not),
 * thresholds, target RMS, peak 0, the smallest and largest frame and filter sizes, an even gausssize, overlap windows and channel selections. */
const grid=[
  'dynaudnorm','dynaudnorm=f=100:g=15','dynaudnorm=g=3','dynaudnorm=g=16','dynaudnorm=n=0','dynaudnorm=c=1','dynaudnorm=b=1','dynaudnorm=b=1:g=9',
  'dynaudnorm=r=0.3','dynaudnorm=s=3','dynaudnorm=s=3:n=0','dynaudnorm=t=0.2','dynaudnorm=t=1:b=1','dynaudnorm=p=0.5:m=3','dynaudnorm=p=0:b=1',
  'dynaudnorm=o=0.5','dynaudnorm=o=0.25:f=100','dynaudnorm=f=33:o=0.9:b=1:c=1:r=0.1','dynaudnorm=h=FL','dynaudnorm=c=1:h=FR:s=2',
  'dynaudnorm=f=10:g=301','dynaudnorm=m=100:r=1:b=1:n=0:c=1:s=30',
  'dynaudnorm=framelen=200:gausssize=7:peak=0.9:maxgain=20:targetrms=0.2:coupling=0:correctdc=1:altboundary=1:compress=3:threshold=0.01:channels=FL+FC:overlap=0.5',
  'dynaudnorm=150:11:0.8:5',
];
pinnedIt('matches native framecrc bytes for every option path on s16, f32 and f64 input, mono, stereo and 5.1, into s16/f32/f64',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-dynaudnorm-');
  try{
    for(const [raw,rate,channels,count]of [['s16le',44100,2,100000],['f32le',48000,1,60000],['f64le',22050,6,40000]] as const){
      const fixture=writeFixture(harness.root,raw,rate,channels,count,raw==='f32le');
      for(const filter of grid)for(const codec of ['pcm_s16le','pcm_f32le','pcm_f64le'])
        await harness.compare('input.raw',fixture.raw,['-af',filter,'-c:a',codec,'-bitexact','-f','framecrc'],`${raw}/${channels}/${filter}/${codec}`);
    }
    expect(harness.count()).toBe(3*grid.length*3);
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},1800000);
pinnedIt('matches native on WAV input (s16, f32, 5.1 with a WAVEFORMATEXTENSIBLE mask), short and empty inputs, chains and output time selection',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-dynaudnorm-wav-');
  try{
    for(const [raw,channels]of [['s16le',2],['f32le',2],['s16le',6]] as const){
      const fixture=writeFixture(harness.root,raw,44100,channels,90000);
      for(const filter of ['dynaudnorm','dynaudnorm=f=100:g=15','dynaudnorm=c=1:s=5:n=0:h=FL+FR+LFE'])for(const codec of ['pcm_s16le','pcm_f32le'])
        await harness.compare(fixture.wav,[],['-af',filter,'-c:a',codec,'-f','framecrc'],`wav ${raw}/${channels}/${filter}/${codec}`);
    }
    const fixture=writeFixture(harness.root,'s16le',44100,2,100000);
    const chains=['dynaudnorm=f=100:g=15','volume=0.5,dynaudnorm=f=100:g=15','aformat=s32p,dynaudnorm=f=80:g=5,aformat=fltp','dynaudnorm=f=50:g=5,asetnsamples=777',
      'asetnsamples=333,dynaudnorm=f=50:g=5','dynaudnorm=f=60:g=5,apad=pad_len=100','dynaudnorm=f=50:g=5,dynaudnorm=f=120:g=9','adelay=7S|3S,dynaudnorm=f=40:g=3','dynaudnorm=o=0.3:f=80'];
    for(const chain of chains)for(const selection of [[],['-t','0.5'],['-ss','0.3'],['-ss','0.2','-t','0.4'],['-frames:a','3'],['-to','1']])
      await harness.compare(fixture.wav,[],['-af',chain,...selection,'-c:a','pcm_s16le','-f','framecrc'],`chain ${chain} ${selection.join(' ')}`);
    for(const input of [['-ss','0.37'],['-t','1.1'],['-ss','0.2','-t','0.5']])
      await harness.compare(fixture.wav,input,['-af','dynaudnorm=f=100:g=15','-c:a','pcm_s16le','-f','framecrc'],`input ${input.join(' ')}`);
    // Shorter than one frame, shorter than the gain history, and empty.
    for(const count of [1,700,9000,0]){
      writeFileSync(join(harness.root,'short.raw'),speechLike(count,2,'s16le'));
      for(const filter of ['dynaudnorm','dynaudnorm=f=10:g=31:c=1','dynaudnorm=f=10:o=0.5'])
        await harness.compare('short.raw',['-f','s16le','-ar','44100','-ac','2'],['-af',filter,'-c:a','pcm_f64le','-f','framecrc'],`short ${count} ${filter}`);
    }
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},1800000);
pinnedIt('writes native-identical WAV, AIFF and raw files',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-dynaudnorm-files-');
  try{
    const fixture=writeFixture(harness.root,'s16le',44100,2,70000);
    for(const [format,codec]of [['wav','pcm_s16le'],['wav','pcm_f32le'],['aiff','pcm_s16be'],['f64le','pcm_f64le'],['s16le','pcm_s16le']] as const)for(const input of [fixture.wav,'input.raw'])
      await harness.compare(input,input==='input.raw'?fixture.raw:[],['-af','dynaudnorm=f=100:g=15:c=1','-c:a',codec,'-bitexact','-f',format],`${format}/${codec}/${input}`);
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},600000);
it('refuses unimplemented and invalid forms before any output is opened, recording native status',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-dynaudnorm-errors-');
  try{
    writeFileSync(join(harness.root,'input.raw'),speechLike(4000,2,'s16le'));
    const before=['-cpuflags','0','-f','s16le','-ar','8000','-ac','2'];
    const cases:[string,string[],boolean,RegExp][]=[
      // Native rejects these too.
      ['framelen 9',['-af','dynaudnorm=f=9'],false,/dynaudnorm f 9 is out of range \[10 - 8000\]/],
      ['gausssize 302',['-af','dynaudnorm=g=302'],false,/out of range \[3 - 301\]/],
      ['peak 1.5',['-af','dynaudnorm=p=1.5'],false,/out of range \[0 - 1\]/],
      ['maxgain 0.5',['-af','dynaudnorm=maxgain=0.5'],false,/out of range \[1 - 100\]/],
      ['negative compress',['-af','dynaudnorm=s=-1'],false,/out of range \[0 - 30\]/],
      ['unknown option',['-af','dynaudnorm=foo=1'],false,/Unsupported dynaudnorm option: foo/],
      ['expr option',['-af','dynaudnorm=expr=1'],false,/Unsupported dynaudnorm option: expr/],
      ['bool text',['-af','dynaudnorm=n=maybe'],false,/Unsupported dynaudnorm n value: maybe/],
      ['fourteenth positional',['-af','dynaudnorm=500:31:0.95:10:0:1:0:0:0:0:all:0:p:1'],false,/Unsupported dynaudnorm option/],
      // Native accepts these; they are not implemented and never approximated.
      ['curve expression',['-af','dynaudnorm=curve=p'],true,/dynaudnorm curve expressions are not implemented/],
      ['curve alias',['-af','dynaudnorm=v=min(p\\,0.5)'],true,/dynaudnorm curve expressions are not implemented/],
      ['timeline',['-af','dynaudnorm=enable=gte(t\\,0.1)'],true,/dynaudnorm timeline enable is not implemented/],
      ['exponent',['-af','dynaudnorm=p=5e-1'],true,/Unsupported dynaudnorm p value: 5e-1/],
      ['channel mask',['-af','dynaudnorm=h=0x3'],true,/Unsupported dynaudnorm channels value: 0x3/],
      ['rate conversion',['-af','dynaudnorm','-ar','16000'],true,/dynaudnorm with sample rate conversion is not implemented/],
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
