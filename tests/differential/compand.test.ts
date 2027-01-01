import {expect,it} from 'vitest';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {darwinArm64,fileOutputs,harness,sources} from './audio-dynamics-harness.js';
/** compand evaluates log/exp per sample and atan2/hypot/sincos/exp2/exp while building the transfer function: byte parity needs the
 * macOS arm64 libsystem_m routines that the pinned reference links, so every comparison runs on that host only. */
const chains=['compand','compand=.3|.3:1|1:-90/-60|-60/-40|-40/-30|-20/-20:6:0:-90:0.2','compand=attacks=0:decays=0','compand=0.01:0.5:-80/-80|-12/-12|0/-6:soft-knee=2:gain=3',
  'compand=points=-900/-900|-20/-20|0/-10|20/-10:soft-knee=0.01','compand=attacks=0.1|0.05:decays=0.2|0.4:points=-70/-70|-60/-20|1/0:volume=-20',
  'compand=points=-40/-40|-30/-30|-20/-20|0/0','compand=points=-20/-10:gain=-5:soft-knee=6','compand=points=-90/-90|-6/-6|0/-3|10/-3:soft-knee=900:gain=-900',
  'compand=attacks=0.002|0.004|0.006|0.008|0.01|0.012|0.5:decays=0.1|0.2|0.3|0.4|0.5|0.6|0.9:volume=-900','compand=points=0/0','compand=points=-50/-50|-50/-10|0/0:gain=30'];
/** delay > 0: delayed output, the first frame shortened by delay_samples and a drain of at most 2048 samples per frame. */
const delayed=['compand=delay=0.05','compand=attacks=0.001:decays=0.001:delay=0.2:points=-60/-60|-30/-10|0/-5','compand=delay=1','compand=.3|.3:1|1:-90/-60|-60/-40|-40/-30|-20/-20:6:0:-90:0.2','compand=delay=0.0001:decays=0','compand=delay=20'];
it.runIf(darwinArm64)('matches native f64le, s16/f32/f64 WAV and framecrc bytes for mono, stereo and 5.1 sine/amix sources across attacks, decays, points, soft-knee, gain and volume',async()=>{
  const {generate,compare,totals,dispose}=await harness('edgeffmpeg-compand-');
  try{
    generate();
    for(const [input]of sources)for(const chain of chains){
      for(const [kind,args]of fileOutputs)await compare([],input,['-af',chain,...args],`${input}/${chain}/${kind}`);
      await compare([],input,['-af',chain,'-c:a','pcm_s16le','-f','framecrc'],`${input}/${chain}/framecrc`);
    }
    // Gains that overflow to infinity (and 0 * inf = NaN) stay bit-exact in f64 output; integer and f32 conversion of non-finite samples is refused by swresample.
    for(const [input]of sources)await compare([],input,['-af','compand=points=-50/-50|-50/-10|0/0:gain=900','-c:a','pcm_f64le','-f','f64le'],`${input}/gain=900`);
    expect(totals()).toEqual({compared:305,refused:0});
  }finally{dispose();}
},900000);
it.runIf(darwinArm64)('matches native delayed output and its drain, with output time selection, frame limits and composed chains',async()=>{
  const {root,generate,compare,totals,dispose}=await harness('edgeffmpeg-compand-delay-',1<<26,1<<28);
  try{
    generate();
    for(const [input]of sources)for(const chain of delayed){
      for(const [kind,args]of fileOutputs)await compare([],input,['-af',chain,...args],`${input}/${chain}/${kind}`);
      await compare([],input,['-af',chain,'-c:a','pcm_f64le','-f','framecrc'],`${input}/${chain}/framecrc`);
    }
    const profiles:readonly (readonly string[])[]=[['-t','0.1'],['-ss','0.05'],['-ss','0.2','-t','0.05'],['-frames:a','2'],['-frames:a','1'],['-t','0.001'],['-ss','0.3','-to','0.35']];
    for(const input of ['mono.wav','surround.wav'])for(const chain of ['compand=delay=0.05','compand=attacks=0.01:decays=0.3','asetnsamples=300,compand=delay=0.03','compand=delay=0.01,asetnsamples=500','compand=delay=0.02,volume=0.5','anull,compand=delay=0.02:points=-80/-80|-10/-20|0/-20,anull'])
      for(const profile of profiles)await compare([],input,['-af',chain,...profile,'-c:a','pcm_f64le','-f','framecrc'],`${input}/${chain}/${profile.join(' ')}`);
    // Inputs shorter than the delay, and a configured empty input.
    for(const samples of [1,100,2047,2048,2049,4410,4411,5000]){
      const data=new Uint8Array(samples*4),view=new DataView(data.buffer);for(let i=0;i<samples*2;i++)view.setInt16(i*2,Math.round(Math.sin(i*0.21)*20000),true);
      writeFileSync(join(root,`short${samples}.raw`),data);
      for(const chain of ['compand=delay=0.1','compand=delay=0.0001'])await compare(['-f','s16le','-ar','44100','-ac','2'],`short${samples}.raw`,['-af',chain,'-c:a','pcm_f64le','-f','framecrc'],`short${samples}/${chain}`);
    }
    writeFileSync(join(root,'empty.raw'),new Uint8Array(0));
    for(const chain of ['compand','compand=delay=0.1'])await compare(['-f','s16le','-ar','8000','-ac','2'],'empty.raw',['-af',chain,'-c:a','pcm_s16le','-f','framecrc'],`empty/${chain}`);
    expect(totals()).toEqual({compared:252,refused:0});
  }finally{dispose();}
},900000);
it('refuses before output where native fails, and for native-accepted forms that are not implemented',async()=>{
  const {generate,refuse,totals,dispose}=await harness('edgeffmpeg-compand-errors-');
  try{
    generate(['mono.wav','stereo.wav']);
    // [options, input, native status 0, message]
    const cases:readonly (readonly [string,string,boolean,RegExp])[]=[
      ['points=-70/-70|-80/-20','mono.wav',false,/must be increasing/],['points=','mono.wav',false,/Invalid and\/or missing/],['points=-70/-70||','mono.wav',false,/Invalid and\/or missing/],['points=-70','mono.wav',false,/Invalid and\/or missing/],
      ['attacks=-1','mono.wav',false,/Negative compand attack/],['decays=-0.5','mono.wav',false,/Negative compand decay/],['attacks=0.1|0.2:decays=0.3','stereo.wav',false,/Number of attacks 2 differs from number of decays 1/],
      ['attacks=||','mono.wav',false,/Missing compand attack/],['soft-knee=0','mono.wav',false,/out of range \[0\.01 - 900\]/],['gain=901','mono.wav',false,/out of range/],['volume=1','mono.wav',false,/out of range/],['delay=21','mono.wav',false,/out of range/],
      ['foo=1','mono.wav',false,/Unsupported compand option/],['enable=1','mono.wav',false,/Timeline \('enable' option\) not supported/],
      ['attacks=0.1abc','mono.wav',true,/not implemented/],['points=-70/-70|-60/-20abc','mono.wav',true,/not implemented/],['attacks=0x1p-3','mono.wav',true,/not implemented/],['gain=1/2','mono.wav',true,/not implemented/],['delay=10m','mono.wav',true,/not implemented/],['attacks=inf','mono.wav',true,/not implemented/]];
    for(const [options,input,accepted,message]of cases){
      const status=await refuse(['-cpuflags','0'],input,['-af',`compand=${options}`,'-c:a','pcm_s16le','-f','wav'],message);
      expect(status===0,options).toBe(accepted);
    }
    // Native resamples around compand; automatic sample-rate conversion next to a native format list is not implemented.
    expect(await refuse(['-cpuflags','0'],'mono.wav',['-af','compand','-ar','8000','-c:a','pcm_s16le','-f','wav'],/compand/)).toBe(0);
    expect(totals()).toEqual({compared:0,refused:21});
  }finally{dispose();}
},120000);
it('refuses a delay ring above the buffer budget before opening output',async()=>{
  const {generate,refuse,totals,dispose}=await harness('edgeffmpeg-compand-budget-',1<<16,1<<24);
  try{
    generate(['mono.wav']);
    // delay=1 at 44100 Hz holds 44100 doubles per channel, above a 65536-byte buffer budget.
    await refuse(['-cpuflags','0'],'mono.wav',['-af','compand=delay=1','-c:a','pcm_s16le','-f','wav'],/budget|allocation limit/);
    expect(totals()).toEqual({compared:0,refused:1});
  }finally{dispose();}
},60000);
it.runIf(darwinArm64)('keeps segments whose colinearity products overflow to NaN unjoined, as C truthiness of fabs(g1 - g2) does',async()=>{
  const {root,compare,totals,dispose}=await harness('edgeffmpeg-compand-nan-join-');
  try{
    const frames=4000,view=new DataView(new ArrayBuffer(frames*8));
    for(let i=0;i<frames;i++)view.setFloat64(i*8,Math.sin(i*0.05)*0.8,true);
    writeFileSync(join(root,'sine.f64'),new Uint8Array(view.buffer));
    // inf*0 or inf-inf in g1/g2: C continues (NaN is true) where a JS truthiness test would join the segments.
    const points=['-1e308/-1e308|1e308/-20','-90/-90|-1/-1|1e308/-1e308','-1e308/-1e308|-30/-10|-20/-20|1e308/0','-1e308/5|-1e307/-1e307|0/-3'];
    for(const value of points)for(const extra of ['',':soft-knee=0.01'])
      await compare(['-f','f64le','-ar','8000','-ac','1'],'sine.f64',['-af',`compand=points=${value}${extra}`,'-c:a','pcm_f64le','-f','f64le'],`${value}${extra}`);
    expect(totals()).toEqual({compared:8,refused:0});
  }finally{dispose();}
},120000);
