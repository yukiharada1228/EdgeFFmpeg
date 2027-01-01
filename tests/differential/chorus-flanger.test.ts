import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg');
/** The kernels model the pinned darwin-arm64 object code (fused multiply-adds) and the tables use the reference host's libsystem_m sin (darwin-libm.ts). */
const darwin=process.platform==='darwin'&&process.arch==='arm64';
const formats={u8:['pcm_u8',1],s16le:['pcm_s16le',2],s32le:['pcm_s32le',4],f32le:['pcm_f32le',4],f64le:['pcm_f64le',8]} as const;
type Raw=keyof typeof formats;
/** Two tones plus a slow ramp inside the integer range and [-1, 1]; a negative zero leads the floating inputs. */
function pcm(raw:Raw,count:number,scale=1):Uint8Array{
 const width=formats[raw][1],data=new Uint8Array(count*width),view=new DataView(data.buffer);
 for(let i=0;i<count;i++){
  const v=(Math.sin(i*0.37)*0.45+Math.sin(i*2.1)*0.3+((i%997)/997-0.5)*0.2)*scale;
  if(raw==='u8')view.setUint8(i,Math.round(128+v*120));else if(raw==='s16le')view.setInt16(i*2,Math.round(v*32000),true);else if(raw==='s32le')view.setInt32(i*4,Math.round(v*2.1e9),true);
  else if(raw==='f32le')view.setFloat32(i*4,i===0?-0:v,true);else view.setFloat64(i*8,i===0?-0:v,true);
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
const choruses=['chorus=0.7:0.9:55:0.4:0.25:2','chorus=0.6:0.9:50|60:0.4|0.32:0.25|0.4:2|1.3','chorus=in_gain=0.5:out_gain=0.9:delays=40|60|50:decays=0.4|0.3|0.3:speeds=0.25|0.4|0.3:depths=2|2.3|1.3','chorus=1:1:1|7:1|-0.5:9|200:0.3|5'];
const flangers=['flanger','flanger=delay=5:depth=4:regen=-30:width=60:speed=2:shape=t:phase=50:interp=quadratic','flanger=1:3:95:100:10:s:100:quadratic','flanger=delay=30:depth=10:regen=-95:width=0:speed=0.1','flanger=regen=50:interp=quadratic:phase=0'];
it.runIf(darwin)('matches native framecrc for both filters into s16/f32/f64 output: s16/s32/f32/f64/u8 input, 1/2/6 channels, 8000/22050/44100/48000 Hz',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-chorus-flanger-');let runs=0;
 try{
  for(const raw of ['s16le','s32le','f32le','f64le','u8'] as const)for(const channels of [1,2,6])for(const rate of [8000,22050,44100,48000]){
   // u8 and s32 inputs cover mono and stereo at two rates; the rest of the grid runs on s16/f32/f64.
   if((raw==='u8'||raw==='s32le')&&(channels===6||rate===22050||rate===48000))continue;
   writeFileSync(join(root,'input.raw'),pcm(raw,5000*channels));
   for(const chain of [...choruses,...flangers])for(const codec of ['pcm_s16le','pcm_f32le','pcm_f64le']){
    await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels)],['-af',chain,'-c:a',codec,'-bitexact','-f','framecrc'],`${raw}/${channels}/${rate}/${codec}/${chain}`);runs++;
   }
  }
  expect(runs).toBe((3*12+2*4)*9*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},3600000);
it.runIf(darwin)('matches native on long multi-frame inputs, where the chorus tail only follows the last input frame',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-chorus-flanger-long-');let runs=0;
 try{
  for(const raw of ['s16le','f32le'] as const)for(const rate of [8000,44100]){
   writeFileSync(join(root,'input.raw'),pcm(raw,30000*2));
   for(const chain of [choruses[0]!,choruses[1]!,'chorus=0.5:0.7:300:0.8:0.5:4',flangers[0]!,flangers[1]!])for(const codec of ['pcm_s16le','pcm_f32le']){
    const crc=(await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac','2'],['-af',chain,'-c:a',codec,'-bitexact','-f','framecrc'],`${raw}/${rate}/${chain}/${codec}`)).toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>Number(line.split(',')[3]));
    runs++;
    if(chain.startsWith('chorus')){
     // Every tail frame is 2048 samples but the last; together they hold max_samples = max (int)((delay + depth) * rate_f / 1000.0).
     const lists=chain.slice(7).split(':'),delays=lists[2]!.split('|').map(Number),depths=lists[5]!.split('|').map(Number);
     const max=Math.max(...delays.map((delay,n)=>Math.trunc(Math.fround(Math.fround(Math.fround(delay)+Math.fround(depths[n]!))*Math.fround(rate))/1000)));
     expect(crc.reduce((a,b)=>a+b,0)).toBe(30000+max);
    }else expect(crc.reduce((a,b)=>a+b,0)).toBe(30000);
   }
  }
  expect(runs).toBe(2*2*5*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('matches native option forms and edge cases: list parsing, table sizes, range ends, shapes and interpolations',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-chorus-flanger-options-');let runs=0;
 const options=['chorus=delays=||5|:decays=|.5:speeds=1|:depths=-0|','chorus=in_gain=max/2:out_gain=default:delays=20:decays=0.5:speeds=3:depths=1','chorus=0.5:0.9:50:-0.4:+0.25:2','chorus=delays=0:decays=1:speeds=7:depths=0.3',
  'chorus=delays=12.5|3:decays=.5|.5:speeds=3|90:depths=1|0.1','chorus=1:1:0.2:1:4000:0.2','chorus=0:0:50:0.4:0.25:2','chorus=0.3:1:90|1|33|12:0.9|0.9|0.9|0.9:0.1|5|1.5|9:8|0|3|0.5',
  'flanger=delay=0:depth=0','flanger=delay=30:depth=10','flanger=speed=10','flanger=speed=0.1:shape=t','flanger=regen=95:width=100','flanger=regen=-95:interp=quadratic','flanger=phase=100','flanger=phase=33.3:speed=3.7',
  'flanger=delay=0.7:depth=0.01:interp=1:shape=1','flanger=width=max:regen=min','flanger=delay=2.5:depth=1.25:speed=3.3'];
 try{
  for(const [raw,codec]of [['s16le','pcm_s16le'],['f32le','pcm_f32le'],['f64le','pcm_f64le'],['s32le','pcm_s32le']] as const)for(const [channels,rate]of [[2,8000],[1,44100],[3,48000],[2,96000]] as const){
   writeFileSync(join(root,'input.raw'),pcm(raw,4000*channels));
   for(const chain of options){await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels)],['-af',chain,'-c:a',codec,'-bitexact','-f','framecrc'],`${raw}/${channels}/${rate}/${chain}`);runs++;}
  }
  expect(runs).toBe(4*4*options.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('matches native chains with neighbours and each other, and input/output time selection over the chorus tail',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-chorus-flanger-chains-');let runs=0;
 const chainList=['asetnsamples=n=333,chorus=0.7:0.9:55:0.4:0.25:2','chorus=0.7:0.9:20|300:0.5|0.3:0.25|2:2|1,asetnsamples=500','apad=pad_len=100:packet_size=70,chorus=0.7:0.9:30:0.5:1:2','chorus=0.7:0.9:30:0.5:1:2,apad=pad_len=10',
  'volume=0.5,chorus=0.6:0.9:50|60:0.4|0.32:0.25|0.4:2|1.3','chorus=0.7:0.9:55:0.4:0.25:2,aformat=sample_fmts=s16','flanger,chorus=0.7:0.9:55:0.4:0.25:2','asetnsamples=n=1,flanger=speed=3',
  'volume=2,flanger','flanger,aformat=sample_fmts=flt','flanger=shape=t,flanger=interp=quadratic','anull,flanger=regen=40,anull','aformat=sample_fmts=dblp,flanger,volume=0.5'];
 const profiles:[string[],string[]][]=[[[],[]],[['-ss','0.05'],[]],[['-t','0.2'],[]],[['-ss','0.1','-t','0.02'],['-t','0.3']],[[],['-ss','0.1']],[[],['-ss','0.3']],[[],['-t','0.15']],[[],['-ss','0.03','-to','0.2']],[[],['-frames:a','2']],[[],['-t','0.00001']]];
 try{
  for(const raw of ['s16le','f32le'] as const)for(const channels of [1,2]){
   writeFileSync(join(root,'input.raw'),pcm(raw,2600*channels));
   for(const chain of chainList)for(const [input,output]of profiles){
    await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar','8000','-ac',String(channels),...input],['-af',chain,...output,'-c:a','pcm_s16le','-bitexact','-f','framecrc'],`${raw}/${channels}/${chain}/${input.join(' ')}/${output.join(' ')}`);runs++;
   }
  }
  expect(runs).toBe(2*2*chainList.length*profiles.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('matches native output for configured empty input: chorus emits only its silent tail, flanger nothing',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-chorus-flanger-empty-');let runs=0;
 try{
  writeFileSync(join(root,'empty.raw'),new Uint8Array(0));
  for(const [raw,codec]of [['u8','pcm_u8'],['s16le','pcm_s16le'],['f32le','pcm_f32le']] as const)for(const chain of [choruses[0]!,choruses[1]!,'chorus=0.7:0.9:20:0.5:1:2,asetnsamples=100'])for(const output of [[],['-t','0.01'],['-ss','0.01'],['-frames:a','1']]){
   await compare(root,frontend,'empty.raw',['-cpuflags','0','-f',raw,'-ar','8000','-ac','2'],['-af',chain,...output,'-c:a',codec,'-bitexact','-f','framecrc'],`${raw}/${chain}/${output.join(' ')}`);runs++;
  }
  // Native writes a header-only framecrc for flanger on empty input.
  for(const raw of ['s16le','f64le'] as const){await compare(root,frontend,'empty.raw',['-cpuflags','0','-f',raw,'-ar','8000','-ac','2'],['-af','flanger','-c:a','pcm_s16le','-bitexact','-f','framecrc'],`${raw}/flanger`);runs++;}
  expect(runs).toBe(3*3*4+2);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it.runIf(darwin)('writes native-identical WAV (pcm_s16le/pcm_f32le), raw PCM and framemd5 from WAV and raw inputs, including a 6-channel WAV',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-chorus-flanger-files-');let index=0;
 try{
  for(const raw of ['s16le','f32le'] as const)for(const channels of [2,6])for(const source of ['raw','wav'] as const)for(const [container,codec,format]of [['wav','pcm_s16le','wav'],['wav','pcm_f32le','wav'],['pcm','pcm_s16le','s16le'],['pcm','pcm_f32le','f32le'],['md5','pcm_s16le','framemd5'],['md5','pcm_f32le','framemd5']] as const)for(const chain of [choruses[1]!,flangers[0]!,flangers[1]!]){
   writeFileSync(join(root,'input.raw'),pcm(raw,3000*channels));
   const input=source==='raw'?['-f',raw,'-ar','44100','-ac',String(channels),'-i']:['-i'];
   if(source==='wav')execFileSync(native,['-v','error','-y','-f',raw,'-ar','44100','-ac',String(channels),'-i',join(root,'input.raw'),'-c:a','copy',join(root,'input.wav')]);
   const name=`/${index++}.${container}`,reference=join(root,`reference${name.slice(1)}`),after=['-af',chain,'-c:a',codec,'-bitexact','-f',format];
   execFileSync(native,['-v','error','-y','-cpuflags','0',...input,join(root,`input.${source}`),...after,reference]);
   const result=await frontend.exec(['-cpuflags','0',...input,`/input.${source}`,...after,name]);
   expect(result.exitCode,JSON.stringify({raw,channels,source,container,chain,diagnostics:result.diagnostics})).toBe(0);
   expect(readFileSync(join(root,name.slice(1))).equals(readFileSync(reference)),`${raw}/${channels}/${source}/${codec}/${format}/${chain}`).toBe(true);
  }
  expect(index).toBe(2*2*2*6*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it('fails explicitly before output where native fails, and for accepted forms that remain unimplemented',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-chorus-flanger-errors-');
 try{
  let index=0;writeFileSync(join(root,'input.raw'),pcm('s16le',256*2));
  const run=async(args:readonly string[],rate=8000)=>{
   const before=['-cpuflags','0','-f','s16le','-ar',String(rate),'-ac','2'],out=`/${index++}.crc`,result=await frontend.exec([...before,'-i','/input.raw',...args,'-f','framecrc',out]);
   return {result,out,nativeStatus:spawnSync(native,['-v','error',...before,'-i',join(root,'input.raw'),...args,'-f','framecrc','-']).status};
  };
  const ok=':decays=.4:speeds=.25:depths=2';
  // [args, rate, native accepts]: missing/mismatched/empty lists, range errors, zero/negative speeds, an empty delay buffer, unknown options, enable and bad constants fail natively;
  // partial list mismatches (native reads past the shorter lists), sscanf forms beyond plain decimals, generic options, negative delays and automatic resampling run natively.
  const cases:readonly (readonly [readonly string[],number,boolean])[]=[
   [['-af','chorus'],8000,false],[['-af','chorus=0.5:0.9:50:0.4:0.25'],8000,false],[['-af','chorus=delays=1|2:decays=0.4:speeds=0.25:depths=2'],8000,false],[['-af','chorus=delays=:decays=:speeds=:depths='],8000,false],
   [['-af',`chorus=in_gain=2:delays=5${ok}`],8000,false],[['-af','chorus=delays=5:decays=.4:speeds=0:depths=2'],8000,false],[['-af','chorus=delays=5:decays=.4:speeds=-1:depths=2'],8000,false],
   [['-af','chorus=delays=0.01:decays=0.4:speeds=0.25:depths=0.01'],8000,false],[['-af',`chorus=enable=1:delays=5${ok}`],8000,false],[['-af',`chorus=foo=1:delays=5${ok}`],8000,false],
   [['-af','flanger=enable=1'],8000,false],[['-af','flanger=speed=11'],8000,false],[['-af','flanger=shape=2'],8000,false],[['-af','flanger=interp=cubic'],8000,false],[['-af','flanger=foo=1'],8000,false],
   [['-af','flanger=1:2:3:4:5:s:6:linear:9'],8000,false],[['-af','flanger=regen=96'],8000,false],[['-af','flanger=delay=0/0'],8000,false],
   [['-af','chorus=delays=1|2:decays=0.4:speeds=0.25|0.3:depths=2|2'],8000,true],[['-af',`chorus=delays=5ms${ok}`],8000,true],[['-af',`chorus=delays=1e1${ok}`],8000,true],
   [['-af','chorus=delays=-1:decays=.4:speeds=.25:depths=5'],8000,true],[['-af',`chorus=delays=-5${ok}`],8000,false],[['-af',`chorus=threads=1:delays=5${ok}`],8000,true],[['-af','flanger=threads=1'],8000,true],[['-af',`chorus=delays=5${ok}`,'-ar','16000'],8000,true],
   [['-af','flanger','-ar','22050'],8000,true]];
  for(const [args,rate,nativeAccepts]of cases){
   const {result,out,nativeStatus}=await run(args,rate),label=args.join(' ');
   expect(nativeStatus===0,label).toBe(nativeAccepts);expect(result.exitCode,label).not.toBe(0);expect(existsSync(join(root,out.slice(1))),label).toBe(false);
   expect(result.diagnostics.at(-1)?.message,label).toMatch(/chorus|flanger/);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses tables and delay buffers above the buffer budget before opening output',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-chorus-flanger-budget-',65536,1<<22);
 try{
  writeFileSync(join(root,'input.raw'),pcm('s16le',64*2));
  // 44100 / 0.25 = 176400 int32 table entries, and 441000 LFO floats at speed 0.1, exceed 65536 buffer bytes.
  for(const chain of ['chorus=0.7:0.9:55:0.4:0.25:2','flanger=speed=0.1']){
   const result=await frontend.exec(['-cpuflags','0','-f','s16le','-ar','44100','-ac','2','-i','/input.raw','-af',chain,'-f','framecrc','/too-large.crc']);
   expect(result.exitCode,chain).not.toBe(0);expect(result.diagnostics.at(-1)?.code,chain).toBe('resource-budget');expect(existsSync(join(root,'too-large.crc'))).toBe(false);
  }
  for(const chain of ['chorus=0.7:0.9:5:0.4:7:1','flanger=speed=10']){const fits=await frontend.exec(['-cpuflags','0','-f','s16le','-ar','8000','-ac','1','-i','/input.raw','-af',chain,'-f','framecrc',`/fits-${chain.slice(0,5)}.crc`]);expect(fits.exitCode,JSON.stringify(fits.diagnostics)).toBe(0);}
 }finally{rmSync(root,{recursive:true,force:true});}
},60000);
