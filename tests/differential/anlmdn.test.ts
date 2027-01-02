import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {exists,native,normalizerHarness,normalizerPinned} from '../helpers/normalizer-fixtures.js';
import {restorationSignal,writeRestorationFixture} from '../helpers/restoration-fixtures.js';
const pinnedIt=normalizerPinned?it:it.skip;
if(!normalizerPinned)console.warn('anlmdn byte comparisons skipped: expf and fmadd contraction are pinned to the darwin-arm64 reference build');
/** H = 2K + 1 with K = av_rescale(patch, rate, 1000000). */
const frameOf=(rate:number,patchUs:number)=>2*Math.floor((patchUs*rate+500000)/1000000)+1;
/**
 * Native's filter_channel writes H output samples even into the shorter last frame (ff_inlink_consume_samples hands over the
 * remainder at EOF), overrunning that frame's buffer; the overrun can corrupt the heap and the reference then fails at random.
 * Byte comparisons therefore use inputs that are whole multiples of H (the port computes the same defined values either way).
 */
const whole=(rate:number,patchUs:number,target:number)=>{const h=frameOf(rate,patchUs);return h*Math.ceil(target/h);};
/** [filter, patch in microseconds]: defaults, the three output modes, strength/smooth extremes, the smallest patch and research, long ones, positional and duration forms. */
const grid:[string,number][]=[
  ['anlmdn',2000],['anlmdn=o=n',2000],['anlmdn=o=i',2000],['anlmdn=output=o:s=0.5',2000],['anlmdn=s=0.01:p=1ms:r=2ms:m=1',1000],
  ['anlmdn=s=1:m=1000',2000],['anlmdn=s=10000:m=1',2000],['anlmdn=strength=0.0001:patch=0.004:research=0.03:output=n:smooth=3',4000],
  ['anlmdn=0.002:3ms:9ms:o:20.5',3000],['anlmdn=s=0.2:p=0.0015:r=0.0075:m=7.3',1500]
];
pinnedIt('matches native framemd5/framecrc bytes on s16, f32 and f64 input, mono and stereo, into s16/f32',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-anlmdn-');
  try{
    for(const [raw,rate,channels,target]of [['s16le',44100,2,30000],['f32le',48000,1,30000],['f64le',22050,2,15000]] as const)for(const [filter,patch]of grid){
      const fixture=writeRestorationFixture(harness.root,raw,rate,channels,whole(rate,patch,target),'noisy');
      for(const [codec,format]of [['pcm_s16le','framecrc'],['pcm_f32le','framemd5']] as const)
        await harness.compare(fixture.rawName,fixture.raw,['-af',filter,'-c:a',codec,'-f',format],`${raw}/${channels}/${filter}/${codec}`);
    }
    expect(harness.count()).toBe(3*grid.length*2);
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},1800000);
pinnedIt('matches native on WAV input, chains, one-frame and empty inputs, and files',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-anlmdn-wav-');
  try{
    const count=whole(44100,2000,40000),fixture=writeRestorationFixture(harness.root,'s16le',44100,2,count,'noisy');
    for(const filter of ['anlmdn','anlmdn=o=n:s=0.001'])for(const codec of ['pcm_s16le','pcm_f32le','pcm_f64le'])
      await harness.compare(fixture.wav,[],['-af',filter,'-c:a',codec,'-f','framecrc'],`wav ${filter}/${codec}`);
    // Chains whose steps keep the count a multiple of anlmdn's frame.
    for(const chain of ['volume=0.5,anlmdn','anlmdn,asetnsamples=777','asetnsamples=n=333:p=0,anlmdn','aformat=s16p,anlmdn,aformat=dblp','anlmdn,adeclick','anlmdn,anlmdn=o=n','anlmdn,apad=pad_len=100'])
      await harness.compare(fixture.wav,[],['-af',chain,'-c:a','pcm_s16le','-f','framecrc'],`chain ${chain}`);
    for(const [format,codec]of [['wav','pcm_s16le'],['wav','pcm_f32le'],['aiff','pcm_s16be'],['f32le','pcm_f32le']] as const)
      await harness.compare(fixture.wav,[],['-af','anlmdn=s=0.001','-c:a',codec,'-bitexact','-f',format],`file ${format}/${codec}`);
    for(const frames of [1,2,0]){
      writeFileSync(join(harness.root,'short.raw'),restorationSignal(frames*177,2,'s16le','noisy'));
      for(const filter of ['anlmdn','anlmdn=s=1:o=n'])
        await harness.compare('short.raw',['-f','s16le','-ar','44100','-ac','2'],['-af',filter,'-c:a','pcm_f32le','-f','framemd5'],`short ${frames} ${filter}`);
    }
  }finally{rmSync(harness.root,{recursive:true,force:true});}
},1800000);
it('refuses unimplemented and invalid forms before any output is opened, recording native status',async()=>{
  const harness=await normalizerHarness('edgeffmpeg-anlmdn-errors-');
  try{
    writeFileSync(join(harness.root,'input.raw'),restorationSignal(33*8,2,'s16le','noisy'));
    const before=['-cpuflags','0','-f','s16le','-ar','8000','-ac','2'];
    const cases:[string,string[],boolean,RegExp][]=[
      // Native rejects these too.
      ['strength 0',['-af','anlmdn=s=0'],false,/out of range \[1e-05 - 10000\]/],
      ['patch 0.5ms',['-af','anlmdn=p=0.5ms'],false,/for parameter 'p' out of range \[0\.001 - 0\.1\]/],
      ['research 301ms',['-af','anlmdn=r=301ms'],false,/out of range \[0\.002 - 0\.3\]/],
      ['output 3',['-af','anlmdn=o=3'],false,/out of range \[0 - 2\]/],
      ['output name',['-af','anlmdn=o=x'],false,/Unable to parse "o" option value "x"/],
      ['smooth 0.5',['-af','anlmdn=m=0.5'],false,/out of range \[1 - 1000\]/],
      ['bad duration',['-af','anlmdn=p=abc'],false,/Unable to parse "p" option value "abc" as duration/],
      ['unknown option',['-af','anlmdn=foo=1'],false,/Option not found/],
      // Native accepts these; they are not implemented and never approximated.
      ['timeline',['-af','anlmdn=enable=gte(t\\,0.1)'],true,/anlmdn timeline enable is not implemented/],
      ['threads',['-af','anlmdn=threads=2'],true,/anlmdn option threads is not implemented/],
      ['rate conversion',['-af','anlmdn','-ar','16000'],true,/anlmdn with sample rate conversion is not implemented/],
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
