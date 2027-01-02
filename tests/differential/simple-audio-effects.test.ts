import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg');
/** The kernels follow the pinned darwin-arm64 object code (fused multiply-adds) and call the reference host's libsystem_m sin, sinf, exp, log,
 * exp2 and __sincos_stret (darwin-libm.ts, showspectrum-libm.ts), so byte comparisons run against the darwin-arm64 reference only. */
const darwin=process.platform==='darwin'&&process.arch==='arm64';
const formats={u8:1,s16le:2,s32le:4,f32le:4,f64le:8} as const;
type Raw=keyof typeof formats;
/** Two tones, a ramp and a few loud bursts; floating inputs lead with -0 and reach past full scale. */
function pcm(raw:Raw,count:number):Uint8Array{
 const width=formats[raw],data=new Uint8Array(count*width),view=new DataView(data.buffer);
 for(let i=0;i<count;i++){
  const burst=(i%1500)<40?1.6:1,v=(Math.sin(i*0.37)*0.45+Math.sin(i*0.021)*0.3+((i%997)/997-0.5)*0.2)*burst;
  const clipped=Math.max(-1,Math.min(1,v));
  if(raw==='u8')view.setUint8(i,Math.round(128+clipped*127));else if(raw==='s16le')view.setInt16(i*2,Math.round(clipped*32767),true);else if(raw==='s32le')view.setInt32(i*4,Math.round(clipped*2147483000),true);
  else if(raw==='f32le')view.setFloat32(i*4,i===0?-0:i===1?0:v,true);else view.setFloat64(i*8,i===0?-0:i===1?0:v,true);
 }
 return data;
}
async function harness(prefix:string,budget=1<<24,resident=1<<27){
 const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:budget,maxWriteBytes:budget});
 return {root,frontend:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:resident,maxBufferBytes:budget,maxPendingPackets:2,maxCpuTimeMs:300000}})};
}
type Frontend=Awaited<ReturnType<typeof harness>>['frontend'];
let counter=0;
async function compare(root:string,frontend:Frontend,input:string,before:readonly string[],after:readonly string[],label:string):Promise<Buffer>{
 const expected=execFileSync(native,['-v','error',...before,'-i',join(root,input),...after,'-'],{maxBuffer:1<<26}),out=`/${counter++}.out`,result=await frontend.exec([...before,'-i',`/${input}`,...after,out]);
 expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);
 expect(readFileSync(join(root,out.slice(1))).equals(expected),label).toBe(true);
 return expected;
}
const acrushers=['acrusher','acrusher=bits=4:mix=0.8:mode=log:aa=0.2:samples=3','acrusher=0.5:2:6:1:lin:1.5:0.7:10:1:30:2','acrusher=bits=1:mix=1:aa=0:dc=0.25','acrusher=bits=16:mode=log:aa=1:dc=4:mix=0',
 'acrusher=samples=7.5:lfo=1:lforange=250:lforate=200','acrusher=mode=log:bits=2.5:samples=250:lfo=true:lforange=1:lforate=0.01','acrusher=level_in=4:level_out=0.25:bits=12.3:aa=0.95:mix=0.3'];
const acontrasts=['acontrast','acontrast=contrast=0','acontrast=100','acontrast=contrast=12.34'];
const crossfeeds=['crossfeed','crossfeed=strength=1:range=1:slope=0.01','crossfeed=0:0:1:1:1','crossfeed=strength=0.7:range=0.2:slope=0.3:level_in=0.5:level_out=0.8','crossfeed=level_in=0:level_out=0.33'];
const asubboosts=['asubboost','asubboost=dry=0.7:wet=0.9:boost=6:decay=0.4:feedback=0.5:cutoff=300:slope=0.2:delay=60','asubboost=0:1:12:1:1:900:0.0001:100','asubboost=dry=1:wet=0.5:boost=1:decay=0.99:feedback=0:cutoff=50:slope=1:delay=1','asubboost=channels=FL','asubboost=channels=FR+LFE+BL:decay=0.5'];
const aexciters=['aexciter','aexciter=level_in=0.8:level_out=1.2:amount=3:drive=2:blend=-4:freq=3000:ceil=16000:listen=1','aexciter=1:1:2:5:3:9000:12000:0','aexciter=amount=64:drive=0.1:blend=10:freq=2000:ceil=20000','aexciter=amount=0:drive=10:blend=-10:freq=12000:ceil=9999.5:listen=1','aexciter=level_in=64:level_out=0:ceil=10000'];
const all=[...acrushers,...acontrasts,...crossfeeds,...asubboosts,...aexciters];
it.runIf(darwin)('matches native framecrc for every filter option sweep into s16/f32/f64 output: s16/f32/f64/u8/s32 input, 1/2/6 channels, 8000/44100/48000 Hz',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-simple-effects-');let runs=0;
 try{
  for(const raw of ['s16le','f32le','f64le','u8','s32le'] as const)for(const channels of [1,2,6])for(const rate of [8000,44100,48000]){
   // u8 and s32 inputs cover stereo at 44100 Hz; the full grid runs on s16/f32/f64.
   if((raw==='u8'||raw==='s32le')&&(channels!==2||rate!==44100))continue;
   writeFileSync(join(root,'input.raw'),pcm(raw,3000*channels));
   for(const chain of all){
    if(chain.startsWith('crossfeed')&&channels!==2||chain.startsWith('aexciter')&&rate===8000)continue;
    for(const codec of ['pcm_s16le','pcm_f32le','pcm_f64le']){
     await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels)],['-af',chain,'-c:a',codec,'-bitexact','-f','framecrc'],`${raw}/${channels}/${rate}/${codec}/${chain}`);runs++;
    }
   }
  }
  // 29 chains (24 without crossfeed's 5 on mono/6-channel input; aexciter's 6 skip 8000 Hz, where 7500 Hz lies above Nyquist and its filters diverge).
  expect(runs).toBe(2091);
 }finally{rmSync(root,{recursive:true,force:true});}
},3600000);
/** Inputs far outside [-1, 1] and near zero: sinf's table reduction (|x| >= 120), sin's Cody-Waite range, acrusher's log mode on tiny values. */
function scaled(raw:'f32le'|'f64le',count:number,scale:number):Uint8Array{
 const data=new Uint8Array(count*formats[raw]),view=new DataView(data.buffer);
 for(let i=0;i<count;i++){const v=(Math.sin(i*0.913)+0.3*Math.cos(i*0.071))*scale*((i%17)/16);if(raw==='f32le')view.setFloat32(i*4,v,true);else view.setFloat64(i*8,v,true);}
 return data;
}
it.runIf(darwin)('matches native on large and tiny floating input, where sinf takes its table reduction and acrusher log mode sees tiny magnitudes',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-simple-effects-range-');let runs=0;
 try{
  for(const raw of ['f32le','f64le'] as const)for(const scale of [1e-6,3,250,20000,300000]){
   writeFileSync(join(root,'input.raw'),scaled(raw,4000,scale));
   for(const chain of ['acontrast','acontrast=100','acrusher=mode=log:bits=8','acrusher=mode=log:bits=3:aa=0.9:mix=0.1','acrusher=bits=2:aa=0.01','acrusher=bits=64:mix=0.9','asubboost=boost=12:feedback=1','aexciter=amount=10'])for(const codec of ['pcm_f32le','pcm_f64le']){
    await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar','44100','-ac','2'],['-af',chain,'-c:a',codec,'-f',codec==='pcm_f32le'?'f32le':'f64le'],`${raw}/${scale}/${chain}/${codec}`);runs++;
   }
  }
  expect(runs).toBe(2*5*8*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('matches native chains with neighbours and each other, frame splits, and input/output time selection',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-simple-effects-chains-');let runs=0;
 const chains=['asetnsamples=n=333,acrusher=samples=9:lfo=1:lforate=5','acrusher=bits=5,asetnsamples=500','asetnsamples=n=1,crossfeed=strength=0.8','volume=0.5,acontrast=60','acontrast,aformat=sample_fmts=s16',
  'aformat=sample_fmts=fltp,acontrast=20','aformat=sample_fmts=dbl,acontrast=20','asubboost=delay=7,asetnsamples=77','aexciter=drive=3,acrusher=bits=6','crossfeed,aexciter,asubboost,acontrast,acrusher',
  'apad=pad_len=100:packet_size=70,asubboost=decay=0.9','anull,aexciter=ceil=15000,anull','adelay=5S|9S,crossfeed=range=0.9'];
 const profiles:[string[],string[]][]=[[[],[]],[['-ss','0.05'],[]],[['-t','0.2'],[]],[['-ss','0.1','-t','0.02'],['-t','0.3']],[[],['-ss','0.1']],[[],['-t','0.15']],[[],['-ss','0.03','-to','0.2']],[[],['-frames:a','2']]];
 try{
  for(const raw of ['s16le','f32le'] as const){
   writeFileSync(join(root,'input.raw'),pcm(raw,12000*2));
   for(const chain of chains)for(const [input,output]of profiles){
    await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar','44100','-ac','2',...input],['-af',chain,...output,'-c:a','pcm_s16le','-bitexact','-f','framecrc'],`${raw}/${chain}/${input.join(' ')}/${output.join(' ')}`);runs++;
   }
  }
  expect(runs).toBe(2*chains.length*profiles.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('matches native on long inputs (several native frames), where every kernel carries its state across frames',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-simple-effects-long-');let runs=0;
 try{
  for(const raw of ['s16le','f64le'] as const){
   writeFileSync(join(root,'input.raw'),pcm(raw,40000*2));
   for(const chain of ['acrusher=samples=13:lfo=1:lforange=40:lforate=3','acrusher=mode=log:samples=2.5','acontrast=70','crossfeed=strength=0.9:slope=0.2','asubboost=decay=0.7:delay=35','aexciter=blend=5:ceil=18000'])for(const codec of ['pcm_s16le','pcm_f64le']){
    await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar','48000','-ac','2'],['-af',chain,'-c:a',codec,'-bitexact','-f','framecrc'],`${raw}/${chain}/${codec}`);runs++;
   }
  }
  expect(runs).toBe(2*6*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('writes native-identical WAV (pcm_s16le/pcm_f32le), raw PCM and framemd5 from WAV and raw inputs, including 6-channel WAV with asubboost channel selection',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-simple-effects-files-');let index=0;
 try{
  for(const raw of ['s16le','f32le'] as const)for(const channels of [2,6])for(const source of ['raw','wav'] as const){
   writeFileSync(join(root,'input.raw'),pcm(raw,3000*channels));
   const input=source==='raw'?['-f',raw,'-ar','44100','-ac',String(channels),'-i']:['-i'];
   if(source==='wav')execFileSync(native,['-v','error','-y','-f',raw,'-ar','44100','-ac',String(channels),'-i',join(root,'input.raw'),'-c:a','copy',join(root,'input.wav')]);
   const chains=channels===2?['acrusher=bits=5:mode=log','acontrast=45','crossfeed=strength=0.6','asubboost=channels=FR','aexciter=listen=1']:['acrusher=lfo=1:samples=4','acontrast=45','asubboost=channels=FL+LFE+BR:boost=4','asubboost=channels=5.1','aexciter=amount=2'];
   for(const [container,codec,format]of [['wav','pcm_s16le','wav'],['wav','pcm_f32le','wav'],['pcm','pcm_s16le','s16le'],['pcm','pcm_f32le','f32le'],['md5','pcm_s16le','framemd5'],['md5','pcm_f32le','framemd5']] as const)for(const chain of chains){
    const name=`/${index++}.${container}`,reference=join(root,`reference${name.slice(1)}`),after=['-af',chain,'-c:a',codec,'-bitexact','-f',format];
    execFileSync(native,['-v','error','-y','-cpuflags','0',...input,join(root,`input.${source}`),...after,reference]);
    const result=await frontend.exec(['-cpuflags','0',...input,`/input.${source}`,...after,name]);
    expect(result.exitCode,JSON.stringify({raw,channels,source,container,chain,diagnostics:result.diagnostics})).toBe(0);
    expect(readFileSync(join(root,name.slice(1))).equals(readFileSync(reference)),`${raw}/${channels}/${source}/${codec}/${format}/${chain}`).toBe(true);
   }
  }
  expect(index).toBe(2*2*2*6*5);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('matches native option forms: expressions, positional and named mixes, bool names, unit constants and range ends',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-simple-effects-options-');let runs=0;
 const forms=['acrusher=bits=max:mix=min:dc=default','acrusher=mode=1:lfo=YES:lforate=2*3','acrusher=1:1:8:0.5:log','acrusher=lfo=on:lforange=1:samples=250','acrusher=lfo=false:samples=1.5',
  'acontrast=contrast=max/3','acontrast=contrast=1e1','acontrast=33.333333','crossfeed=strength=1/3:range=0.25:slope=min','crossfeed=0.5:0.5:0.5:0.5:0.5',
  'asubboost=cutoff=max:delay=max:slope=min','asubboost=channels=FL+FR','asubboost=channels=stereo:dry=0.5','asubboost=channels=LFE','aexciter=listen=enabled:amount=0','aexciter=ceil=max:freq=min:drive=min:blend=max','aexciter=ceil=9999.99:blend=-10'];
 try{
  for(const [raw,codec]of [['s16le','pcm_s16le'],['f32le','pcm_f32le'],['f64le','pcm_f64le']] as const)for(const [channels,rate]of [[2,44100],[1,48000],[3,96000],[2,88200]] as const){
   writeFileSync(join(root,'input.raw'),pcm(raw,2500*channels));
   for(const chain of forms){
    if(chain.startsWith('crossfeed')&&channels!==2)continue;
    await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels)],['-af',chain,'-c:a',codec,'-bitexact','-f','framecrc'],`${raw}/${channels}/${rate}/${chain}`);runs++;
   }
  }
  expect(runs).toBe(3*(2*forms.length+2*(forms.length-2)));
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('bypasses every asubboost channel on unspecified-order inputs (9/11 channels, guess_layout_max 0) like native, whatever channels says',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-simple-effects-unspec-');let runs=0;
 const chains=['asubboost','asubboost=channels=all:boost=12','asubboost=channels=FL','asubboost=channels=FR+LFE:decay=0.5','asubboost=delay=7,asetnsamples=77','volume=0.5,asubboost,acrusher=bits=6'];
 const inputs:readonly (readonly [number,readonly string[]])[]=[[9,[]],[11,[]],[13,[]],[2,['-guess_layout_max','0']],[6,['-guess_layout_max','0']]];
 try{
  for(const raw of ['s16le','f32le'] as const)for(const [channels,guess]of inputs){
   writeFileSync(join(root,'input.raw'),pcm(raw,2000*channels));
   for(const chain of chains)for(const profile of [[],['-t','0.02']]){
    const before=['-cpuflags','0',...guess,'-f',raw,'-ar','44100','-ac',String(channels)],after=['-af',chain,...profile,'-c:a','pcm_s16le','-bitexact','-f','framecrc'];
    const expected=await compare(root,frontend,'input.raw',before,after,`${raw}/${channels}/${guess.join(' ')}/${chain}/${profile.join(' ')}`);runs++;
    // The bypassed asubboost is an identity: the same chain with asubboost swapped for anull gives the same native bytes.
    const identity=execFileSync(native,['-v','error',...before,'-i',join(root,'input.raw'),'-af',chain.replace(/asubboost(=[^,]*)?/,'anull'),...profile,'-c:a','pcm_s16le','-bitexact','-f','framecrc','-'],{maxBuffer:1<<26});
    expect(expected.equals(identity),chain).toBe(true);
   }
  }
  expect(runs).toBe(2*inputs.length*chains.length*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('accepts empty and 32-bit-wrapping bool values as native set_string_bool does',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-simple-effects-bools-');let runs=0;
 const forms=['acrusher=lfo=','acrusher=lfo=:samples=4','acrusher=lfo=4294967297:lforate=3','acrusher=lfo=4294967296','aexciter=listen=','aexciter=listen=:amount=3','aexciter=listen=-4294967295'];
 try{
  writeFileSync(join(root,'input.raw'),pcm('s16le',3000*2));
  for(const chain of forms){
   await compare(root,frontend,'input.raw',['-cpuflags','0','-f','s16le','-ar','44100','-ac','2'],['-af',chain,'-c:a','pcm_s16le','-bitexact','-f','framecrc'],chain);runs++;
  }
  const out=(chain:string)=>execFileSync(native,['-v','error','-f','s16le','-ar','44100','-ac','2','-i',join(root,'input.raw'),'-af',chain,'-c:a','pcm_s16le','-bitexact','-f','framecrc','-'],{maxBuffer:1<<26});
  expect(out('aexciter=listen=').equals(out('aexciter=listen=0'))).toBe(true);expect(out('acrusher=lfo=').equals(out('acrusher=lfo=0'))).toBe(true);
  expect(out('acrusher=lfo=4294967297').equals(out('acrusher=lfo=1'))).toBe(true);
  expect(runs).toBe(forms.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it.runIf(darwin)('matches native output for configured empty input',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-simple-effects-empty-');let runs=0;
 try{
  writeFileSync(join(root,'empty.raw'),new Uint8Array(0));
  for(const raw of ['s16le','f64le'] as const)for(const chain of ['acrusher','acontrast','crossfeed','asubboost','aexciter']){
   await compare(root,frontend,'empty.raw',['-cpuflags','0','-f',raw,'-ar','8000','-ac','2'],['-af',chain,'-c:a','pcm_s16le','-bitexact','-f','framecrc'],`${raw}/${chain}`);runs++;
  }
  expect(runs).toBe(10);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('fails explicitly before output where native fails, and for accepted forms that remain unimplemented',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-simple-effects-errors-');
 try{
  let index=0;writeFileSync(join(root,'input.raw'),pcm('s16le',256*6));
  const run=async(args:readonly string[],channels:number)=>{
   const before=['-cpuflags','0','-f','s16le','-ar','44100','-ac',String(channels)],out=`/${index++}.crc`,result=await frontend.exec([...before,'-i','/input.raw',...args,'-f','framecrc',out]);
   return {result,out,nativeStatus:spawnSync(native,['-v','error',...before,'-i',join(root,'input.raw'),...args,'-f','framecrc','-']).status};
  };
  // [args, channels, native accepts, message]: range errors, bad bools (the empty value is a native 0, tested above)/constants, unknown options and acontrast's enable fail natively;
  // timeline enable, crossfeed block_size, implicit remixing/resampling, unparsed asubboost channels and generic options run natively.
  const cases:readonly (readonly [readonly string[],number,boolean,RegExp])[]=[
   [['-af','acrusher=bits=0.5'],2,false,/acrusher bits/],[['-af','acrusher=mode=cubic'],2,false,/acrusher mode/],[['-af','acrusher=lfo=2'],2,false,/lfo/],[['-af','acrusher=lfo=auto'],2,false,/lfo/],
   [['-af','acrusher=foo=1'],2,false,/Unsupported acrusher option: foo/],[['-af','acrusher=1:1:1:1:1:1:1:1:1:1:1:1'],2,false,/No option name/],[['-af','acontrast=101'],2,false,/acontrast contrast/],
   [['-af','acontrast=enable=1'],2,false,/Timeline \('enable' option\) is not supported with filter acontrast/],[['-af','crossfeed=slope=0'],2,false,/crossfeed slope/],[['-af','crossfeed=block_size=40000'],2,false,/crossfeed block_size/],
   [['-af','asubboost=cutoff=49'],2,false,/asubboost cutoff/],[['-af','asubboost=delay=0/0'],2,false,/asubboost delay/],[['-af','aexciter=ceil=9998'],2,false,/aexciter ceil/],[['-af','aexciter=listen=maybe'],2,false,/listen/],[['-af','acrusher=lfo=+'],2,false,/lfo/],[['-af','acrusher=lfo=99999999999999999999'],2,false,/lfo/],
   [['-af','acrusher=enable=1'],2,true,/acrusher timeline enable is not implemented/],[['-af','crossfeed=enable=1'],2,true,/crossfeed timeline enable is not implemented/],
   [['-af','asubboost=enable=1'],2,true,/asubboost timeline enable is not implemented/],[['-af','aexciter=enable=1'],2,true,/aexciter timeline enable is not implemented/],
   [['-af','crossfeed=block_size=256'],2,true,/crossfeed block_size 256/],[['-af','crossfeed'],1,true,/crossfeed requires a stereo layout/],[['-af','crossfeed'],6,true,/crossfeed requires a stereo layout/],
   [['-af','asubboost=channels=nonsense'],2,true,/asubboost channels 'nonsense'/],[['-af','acrusher=threads=1'],2,true,/acrusher option threads is not implemented/],
   [['-af',"acrusher=bits='4'"],2,true,/Quoted or escaped acrusher options/],[['-af','aexciter','-ar','48000'],2,true,/aexciter|sample rate|rate/],[['-af','acontrast','-ar','22050'],2,true,/acontrast|sample rate|rate/]];
  for(const [args,channels,nativeAccepts,message]of cases){
   const {result,out,nativeStatus}=await run(args,channels),label=args.join(' ');
   expect(nativeStatus===0,label).toBe(nativeAccepts);expect(result.exitCode,label).not.toBe(0);expect(existsSync(join(root,out.slice(1))),label).toBe(false);
   expect(result.diagnostics.at(-1)?.message,label).toMatch(message);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses asubboost delay buffers above the buffer budget before opening output',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-simple-effects-budget-',65536,1<<22);
 try{
  writeFileSync(join(root,'input.raw'),pcm('s16le',64*2));
  // rate / 10 doubles per channel: 96000 Hz stereo holds 2 x 9600 x 8 = 153,600 bytes, beyond 65,536 buffer bytes.
  const result=await frontend.exec(['-cpuflags','0','-f','s16le','-ar','96000','-ac','2','-i','/input.raw','-af','asubboost','-f','framecrc','/too-large.crc']);
  expect(result.exitCode).not.toBe(0);expect(result.diagnostics.at(-1)?.code).toBe('resource-budget');expect(existsSync(join(root,'too-large.crc'))).toBe(false);
  const fits=await frontend.exec(['-cpuflags','0','-f','s16le','-ar','8000','-ac','2','-i','/input.raw','-af','asubboost','-f','framecrc','/fits.crc']);expect(fits.exitCode,JSON.stringify(fits.diagnostics)).toBe(0);
 }finally{rmSync(root,{recursive:true,force:true});}
},60000);
