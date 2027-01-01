import {expect,it} from 'vitest';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {darwinArm64,fileOutputs,harness,sourceFormats,sources} from './audio-dynamics-harness.js';
/** The latency=1 trim of config_input, restated: buffer_size = (int)(rate * attack/1000 * channels) rounded down to whole frames, then buffer_size/channels - 1. */
function latencyTrim(chain:string,rate:number,channels:number):number {
  if(!/latency=(1|true)|:1$/.test(chain))return 0;
  const attack=Number(/attack=([\d.]+)/.exec(chain)?.[1]??(chain.split(':')[3]??'5'));
  const size=Math.trunc(rate*(attack/1000)*channels);return Math.trunc((size-size%channels)/channels)-1;
}
/** Chains without asc: double arithmetic only (no libm, no fused operation in af_alimiter.o), so they hold on every reference. */
const plain=['alimiter','alimiter=limit=0.5','alimiter=level_in=2:level_out=0.5:limit=0.25:attack=0.3:release=1','alimiter=attack=80:release=8000:limit=0.0625','alimiter=level=0:limit=0.7:level_in=0.015625','alimiter=release=3:attack=0.7:level_out=64:limit=0.125',
  'alimiter=latency=1','alimiter=limit=0.2:attack=20:latency=1:level=false','alimiter=latency=1:attack=80:release=200','alimiter=1:1:0.125:7.5:30:0:0.7:1:1'];
/** asc=1 scales the release with asc_coeff = exp2(0.5 - asc_level) * -2 from the host libm. */
const auto=['alimiter=asc=1','alimiter=asc=1:asc_level=0:limit=0.3','alimiter=asc=1:asc_level=1:attack=2:release=10','alimiter=asc=true:asc_level=0.37:limit=0.5:latency=1','alimiter=asc=1:attack=0.3:release=1:limit=0.0625:level_in=4'];
it('matches native f64le, s16/f32/f64 WAV and framecrc bytes for mono, stereo and 5.1 sine/amix sources across level, limit, attack, release and latency settings',async()=>{
  const {generate,compare,refuse,firstPacket,totals,dispose}=await harness('edgeffmpeg-alimiter-');
  try{
    generate();
    let refused=0;
    for(const [input]of sources)for(const chain of plain){
      const [rate,channels]=sourceFormats[input]!;
      // A first input frame swallowed whole by the latency trim leaves Native flush timestamps non-contiguous: refused before output.
      if(latencyTrim(chain,rate,channels)>=firstPacket(input)){refused++;expect(await refuse(['-cpuflags','0'],input,['-af',chain,'-c:a','pcm_f32le','-f','wav'],/first input frame no longer than its lookahead/)).toBe(0);continue;}
      for(const [kind,args]of fileOutputs)await compare([],input,['-af',chain,...args],`${input}/${chain}/${kind}`);
      await compare([],input,['-af',chain,'-c:a','pcm_s16le','-f','framecrc'],`${input}/${chain}/framecrc`);
    }
    expect(refused).toBeGreaterThan(0);
    expect(totals()).toEqual({compared:240,refused:2});
  }finally{dispose();}
},600000);
it.runIf(darwinArm64)('matches native bytes with auto release (asc), whose coefficient comes from the macOS arm64 libm exp2',async()=>{
  const {generate,compare,totals,dispose}=await harness('edgeffmpeg-alimiter-asc-');
  try{
    generate();
    for(const [input]of sources)for(const chain of auto){
      for(const [kind,args]of fileOutputs)await compare([],input,['-af',chain,...args],`${input}/${chain}/${kind}`);
      await compare([],input,['-af',chain,'-c:a','pcm_f64le','-f','framecrc'],`${input}/${chain}/framecrc`);
    }
    expect(totals()).toEqual({compared:125,refused:0});
  }finally{dispose();}
},600000);
it('matches native output time selection, frame limits, composed chains and the latency flush on inputs shorter than the lookahead',async()=>{
  const {root,generate,compare,refuse,totals,dispose}=await harness('edgeffmpeg-alimiter-time-');
  try{
    generate(['mono.wav','stereo.wav','surround.wav']);
    const profiles:readonly (readonly string[])[]=[['-t','0.1'],['-ss','0.05'],['-ss','0.2','-t','0.05'],['-frames:a','2'],['-frames:a','1'],['-t','0.001'],['-ss','0.3','-to','0.35']];
    for(const input of ['mono.wav','surround.wav'])for(const chain of ['alimiter=limit=0.5:latency=1','alimiter=limit=0.3','asetnsamples=5000,alimiter=latency=1:attack=30','alimiter=latency=1:attack=10,asetnsamples=500','alimiter=latency=1,volume=0.5','anull,alimiter=limit=0.4:latency=1,anull'])
      for(const profile of profiles)await compare([],input,['-af',chain,...profile,'-c:a','pcm_f64le','-f','framecrc'],`${input}/${chain}/${profile.join(' ')}`);
    // Inputs shorter than the latency trim: the trim continues into the flush frames (attack=80 ms is 3528 samples at 44100 Hz).
    for(const samples of [1,3,4,100,1023,1024,1025,2000,3527,3528,3529,5000]){
      const data=new Uint8Array(samples*2),view=new DataView(data.buffer);for(let i=0;i<samples;i++)view.setInt16(i*2,Math.round(Math.sin(i*0.37)*30000),true);
      writeFileSync(join(root,`short${samples}.raw`),data);
      // [chain, latency trim in samples at 44100 Hz mono]
      for(const [chain,latency]of [['alimiter=latency=1:attack=80:limit=0.5',3527],['alimiter=latency=1:attack=0.1',3]] as const)for(const out of [['-c:a','pcm_f64le','-f','framecrc'],['-c:a','pcm_s16le','-f','s16le']]){
        const before=['-cpuflags','0','-f','s16le','-ar','44100','-ac','1'],after=['-af',chain,...out];
        // No frame leaves before EOF when the input is no longer than the trim: Native's flush timestamps derive from AV_NOPTS_VALUE.
        if(samples<=latency)expect(await refuse(before,`short${samples}.raw`,after,/first input frame no longer than its lookahead/)).toBe(0);
        else await compare(before.slice(2),`short${samples}.raw`,after,`short${samples}/${chain}/${out.at(-1)}`);
      }
    }
    // A configured empty input: the flush frames are trimmed entirely.
    writeFileSync(join(root,'empty.raw'),new Uint8Array(0));
    for(const chain of ['alimiter','alimiter=latency=1'])await compare(['-f','s16le','-ar','8000','-ac','2'],'empty.raw',['-af',chain,'-c:a','pcm_s16le','-f','framecrc'],`empty/${chain}`);
    expect(totals()).toEqual({compared:112,refused:22});
  }finally{dispose();}
},600000);
it('refuses before output where native fails, and for native-accepted forms that are not implemented',async()=>{
  const {generate,refuse,totals,dispose}=await harness('edgeffmpeg-alimiter-errors-');
  try{
    generate(['mono.wav']);
    // [options, native status 0]: out-of-range and unknown options fail natively; expressions, SI suffixes, timeline enable and generic options are native-valid but refused here.
    const cases:readonly (readonly [string,boolean,RegExp])[]=[['limit=2',false,/out of range \[0\.0625 - 1\]/],['attack=0.01',false,/out of range/],['release=9000',false,/out of range/],['level_in=100',false,/out of range/],['asc_level=1.5',false,/out of range/],['foo=1',false,/Unsupported alimiter option/],['asc=2',false,/Invalid alimiter asc/],
      ['limit=1/2',true,/not implemented/],['release=1k',true,/not implemented/],['release=0x10',true,/not implemented/],['enable=gt(t\\,0.1)',true,/timeline enable is not implemented/],['threads=1',true,/Unsupported alimiter option/]];
    for(const [options,accepted,message]of cases){
      const status=await refuse([],'mono.wav',['-af',`alimiter=${options}`,'-c:a','pcm_s16le','-f','wav'],message);
      expect(status===0,options).toBe(accepted);
    }
    // Auto release can reach nextpos == -1 and read buffer[-1] (undefined behaviour: heap memory before the lookahead buffer): refused when reached.
    expect(await refuse(['-cpuflags','0'],'mono.wav',['-af','alimiter=asc=1:attack=0.1:release=1:limit=0.0625:level_in=4','-c:a','pcm_s16le','-f','wav'],/read outside its buffer is not reproducible/)).toBe(0);
    // Native resamples around alimiter; automatic sample-rate conversion next to a native format list is not implemented.
    expect(await refuse([],'mono.wav',['-af','alimiter','-ar','8000','-c:a','pcm_s16le','-f','wav'],/alimiter/)).toBe(0);
    expect(totals()).toEqual({compared:0,refused:14});
  }finally{dispose();}
},120000);
it('refuses a lookahead buffer above the buffer budget before opening output',async()=>{
  const {generate,refuse,totals,dispose}=await harness('edgeffmpeg-alimiter-budget-',1<<16,1<<24);
  try{
    generate(['surround.wav']);
    // obuffer_size is sample_rate * channels / 10 + channels entries of 20 bytes: 28806 * 20 bytes at 48000 Hz 5.1.
    await refuse(['-cpuflags','0'],'surround.wav',['-af','alimiter','-c:a','pcm_s16le','-f','wav'],/budget|allocation limit/);
    expect(totals()).toEqual({compared:0,refused:1});
  }finally{dispose();}
},60000);
it('clips non-finite samples like av_clipd (FFMIN(FFMAX(a, -limit), limit)): NaN becomes -limit, infinities the nearest bound',async()=>{
  const {root,compare,totals,dispose}=await harness('edgeffmpeg-alimiter-nan-');
  try{
    // f64le 8000 Hz sines with NaN, +inf and -inf samples; the output clip sees each one after the lookahead delay.
    const write=(name:string,channels:number,special:readonly (readonly [number,number])[])=>{
      const frames=4000,view=new DataView(new ArrayBuffer(frames*channels*8));
      for(let i=0;i<frames*channels;i++)view.setFloat64(i*8,Math.sin(i*0.07)*0.9,true);
      for(const [index,value]of special)view.setFloat64(index*8,value,true);
      writeFileSync(join(root,name),new Uint8Array(view.buffer));
    };
    write('nan.f64',1,[[100,Number.NaN],[2000,Number.POSITIVE_INFINITY]]);
    write('nan2.f64',2,[[11,Number.NaN],[12,Number.NaN],[501,Number.NEGATIVE_INFINITY],[3001,Number.NaN],[7999,Number.NaN]]);
    for(const [input,channels]of [['nan.f64','1'],['nan2.f64','2']]as const)
      for(const chain of ['alimiter','alimiter=limit=0.5','alimiter=level_in=2:level_out=0.5:limit=0.25:attack=0.3:release=1','alimiter=latency=1','alimiter=level=0:limit=0.7'])
        await compare(['-f','f64le','-ar','8000','-ac',channels],input,['-af',chain,'-c:a','pcm_f64le','-f','f64le'],`${input}/${chain}`);
    expect(totals()).toEqual({compared:10,refused:0});
  }finally{dispose();}
},120000);
