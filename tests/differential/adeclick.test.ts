import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {exists,native,normalizerHarness,normalizerPinned} from '../helpers/normalizer-fixtures.js';
import {restorationSignal,writeRestorationFixture} from '../helpers/restoration-fixtures.js';
const pinnedIt=normalizerPinned?it:it.skip;
if(!normalizerPinned)console.warn('adeclick/adeclip byte comparisons skipped: cos and fmadd contraction are pinned to the darwin-arm64 reference build');
/** Defaults, both overlap methods, the window/overlap/order/threshold/burst extremes, arorder 0 (clamped to order 1), positional and constant forms. */
const clickGrid=[
  'adeclick','adeclick=m=s','adeclick=method=save:a=4','adeclick=w=10:o=50:a=0:t=1:b=0','adeclick=w=100:o=95:a=25:t=5:b=10:m=save',
  'adeclick=20:60:4:3:5:1','adeclick=window=35.5:overlap=80:arorder=1.5:threshold=1.7:burst=0.5:method=a','adeclick=t=100','adeclick=o=90:b=7:m=add'
];
/** Defaults, both methods, histogram sizes and thresholds, a short window and arorder 0. */
const clipGrid=['adeclip','adeclip=m=s','adeclip=n=100:t=1','adeclip=w=20:a=0:n=9999','adeclip=hsize=300:threshold=2.5:arorder=3:overlap=60:m=save','adeclip=15:50:2:4:700:1'];
pinnedIt('adeclick matches native framemd5/framecrc bytes on s16, f32 and f64 input, mono and stereo, into s16/f32/f64',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-adeclick-');
  try{
    for(const [raw,rate,channels,count]of [['s16le',44100,2,60000],['f32le',48000,1,40000],['f64le',22050,2,30000]] as const){
      const fixture=writeRestorationFixture(harness.root,raw,rate,channels,count,'clicks');
      for(const filter of clickGrid)for(const [codec,format]of [['pcm_s16le','framecrc'],['pcm_f32le','framemd5'],['pcm_f64le','framemd5']] as const)
        await harness.compare(fixture.rawName,fixture.raw,['-af',filter,'-c:a',codec,'-f',format],`${raw}/${channels}/${filter}/${codec}`);
    }
    expect(harness.count()).toBe(3*clickGrid.length*3);
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},1800000);
pinnedIt('adeclip matches native framemd5 bytes on clipped s16 stereo and f32 mono input',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-adeclip-');
  try{
    for(const [raw,rate,channels,count]of [['s16le',44100,2,14000],['f32le',32000,1,12000]] as const){
      const fixture=writeRestorationFixture(harness.root,raw,rate,channels,count,'clipped');
      for(const filter of clipGrid)for(const codec of ['pcm_s16le','pcm_f32le'])
        await harness.compare(fixture.rawName,fixture.raw,['-af',filter,'-c:a',codec,'-f','framemd5'],`${raw}/${channels}/${filter}/${codec}`);
    }
    // adeclip on impulsive noise and adeclick on clipping: both detectors on the other damage.
    const clicks=writeRestorationFixture(harness.root,'s16le',44100,2,20000,'clicks','clicks'),clipped=writeRestorationFixture(harness.root,'s16le',44100,1,12000,'clipped','clipped');
    await harness.compare(clicks.rawName,clicks.raw,['-af','adeclip','-c:a','pcm_f32le','-f','framemd5'],'adeclip on clicks');
    await harness.compare(clipped.rawName,clipped.raw,['-af','adeclick=t=1.5','-c:a','pcm_f32le','-f','framemd5'],'adeclick on clipping');
    expect(harness.count()).toBe(2*clipGrid.length*2+2);
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},1800000);
pinnedIt('matches native on WAV input, chains, output time selection, short, window-sized and empty inputs',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-adeclick-wav-');
  try{
    const fixture=writeRestorationFixture(harness.root,'s16le',44100,2,50000,'clicks');
    for(const filter of ['adeclick','adeclick=m=s:w=30','adeclip=w=20'])for(const codec of ['pcm_s16le','pcm_f32le'])
      await harness.compare(fixture.wav,[],['-af',filter,'-c:a',codec,'-f','framecrc'],`wav ${filter}/${codec}`);
    const chains=['volume=0.5,adeclick','adeclick,asetnsamples=777','asetnsamples=333,adeclick=m=s','aformat=s32p,adeclick=w=20,aformat=fltp','adeclick,adeclick=t=3:m=s',
      'adelay=7S|3S,adeclick','adeclick=w=25,apad=pad_len=100','adeclick=w=20:o=50,adeclip=w=20:a=2'];
    for(const chain of chains)for(const selection of [[],['-t','0.5'],['-ss','0.3'],['-ss','0.2','-t','0.4'],['-frames:a','3'],['-to','0.9']])
      await harness.compare(fixture.wav,[],['-af',chain,...selection,'-c:a','pcm_s16le','-f','framecrc'],`chain ${chain} ${selection.join(' ')}`);
    for(const input of [['-ss','0.37'],['-t','0.8'],['-ss','0.2','-t','0.5']])
      await harness.compare(fixture.wav,input,['-af','adeclick=m=s','-c:a','pcm_s16le','-f','framecrc'],`input ${input.join(' ')}`);
    // Shorter than one window (the enabled flags past the input stay zero), exactly one and two windows, one sample more, and empty.
    for(const count of [1,700,2425,4850,2426,0]){
      writeFileSync(join(harness.root,'short.raw'),restorationSignal(count,2,'s16le','clicks'));
      for(const filter of ['adeclick','adeclick=m=s:t=1','adeclip=t=1:n=100'])
        await harness.compare('short.raw',['-f','s16le','-ar','44100','-ac','2'],['-af',filter,'-c:a','pcm_f64le','-f','framemd5'],`short ${count} ${filter}`);
    }
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},1800000);
pinnedIt('writes native-identical WAV, AIFF and raw files',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-adeclick-files-');
  try{
    const fixture=writeRestorationFixture(harness.root,'s16le',44100,2,40000,'clicks');
    for(const [format,codec]of [['wav','pcm_s16le'],['wav','pcm_f32le'],['aiff','pcm_s16be'],['f32le','pcm_f32le'],['s16le','pcm_s16le']] as const)for(const input of [fixture.wav,fixture.rawName])
      for(const filter of ['adeclick','adeclip=w=20'])
        await harness.compare(input,input===fixture.rawName?fixture.raw:[],['-af',filter,'-c:a',codec,'-bitexact','-f',format],`${format}/${codec}/${input}/${filter}`);
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},900000);
it('refuses unimplemented and invalid forms before any output is opened, recording native status',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-adeclick-errors-');
  try{
    writeFileSync(join(harness.root,'input.raw'),restorationSignal(4000,2,'s16le','clicks'));
    const before=['-cpuflags','0','-f','s16le','-ar','8000','-ac','2'];
    const cases:[string,string[],boolean,RegExp][]=[
      // Native rejects these too.
      ['window 9',['-af','adeclick=w=9'],false,/Value 9\.000000 for parameter 'w' out of range \[10 - 100\]/],
      ['overlap 96',['-af','adeclick=o=96'],false,/out of range \[50 - 95\]/],
      ['arorder 26',['-af','adeclip=arorder=26'],false,/out of range \[0 - 25\]/],
      ['threshold 0.5',['-af','adeclick=t=0.5'],false,/out of range \[1 - 100\]/],
      ['burst on adeclip',['-af','adeclip=b=1'],false,/Option not found/],
      ['hsize on adeclick',['-af','adeclick=n=500'],false,/Option not found/],
      ['hsize 99',['-af','adeclip=n=99'],false,/out of range \[100 - 9999\]/],
      ['method 2',['-af','adeclick=m=2'],false,/out of range \[0 - 1\]/],
      ['method name',['-af','adeclick=m=overlap'],false,/Unable to parse "m" option value "overlap"/],
      ['seventh positional',['-af','adeclick=55:75:2:2:2:0:1'],false,/No option name near|Option not found/],
      // Native accepts these; they are not implemented and never approximated.
      ['timeline',['-af','adeclick=enable=gte(t\\,0.1)'],true,/adeclick timeline enable is not implemented/],
      ['timeline adeclip',['-af','adeclip=w=20:enable=1'],true,/adeclip timeline enable is not implemented/],
      ['threads',['-af','adeclick=threads=2'],true,/adeclick option threads is not implemented/],
      ['rate conversion',['-af','adeclick','-ar','16000'],true,/adeclick with sample rate conversion is not implemented/],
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
