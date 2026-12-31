import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg');
/** The wave tables and kernels model the pinned darwin-arm64 object code (fused multiply-adds) and its libsystem_m sin error bound. */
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
async function harness(prefix:string){
 const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:1<<24,maxWriteBytes:1<<24});
 return {root,frontend:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<27,maxBufferBytes:1<<24,maxPendingPackets:2,maxCpuTimeMs:300000}})};
}
type Frontend=Awaited<ReturnType<typeof harness>>['frontend'];
const uncertain=/^(tremolo|vibrato) at \d+ Hz depends on the rounding of the platform libm, which is not reproduced, unless its output is only converted to u8 or s16$/;
let counter=0;
/** Runs both sides into the given muxer on stdout / a file; returns 'match', or 'refused' when the refusal is allowed (no output file then). */
async function compare(root:string,frontend:Frontend,input:string,before:readonly string[],after:readonly string[],label:string,mayRefuse?:RegExp):Promise<'match'|'refused'>{
 const expected=execFileSync(native,['-v','error',...before,'-i',join(root,input),...after,'-'],{maxBuffer:1<<26}),out=`/${counter++}.out`,result=await frontend.exec([...before,'-i',`/${input}`,...after,out]);
 if(result.exitCode!==0&&mayRefuse&&mayRefuse.test(result.diagnostics.at(-1)?.message??'')){expect(existsSync(join(root,out.slice(1))),label).toBe(false);return 'refused';}
 expect(result.exitCode,JSON.stringify({label,diagnostics:result.diagnostics})).toBe(0);
 expect(readFileSync(join(root,out.slice(1))).equals(expected),label).toBe(true);
 return 'match';
}
const chains=['tremolo','tremolo=f=10:d=0.8','tremolo=2:0.3','tremolo=f=440:d=1','vibrato','vibrato=f=7:d=0.9','vibrato=12:0.25','vibrato=f=0.5:d=1',
 'aphaser','aphaser=type=s','aphaser=0.6:0.66:3:0.6:0.5:t','aphaser=in_gain=0.5:out_gain=0.8:delay=1.5:decay=0.2:speed=1.3:type=sinusoidal','aphaser=delay=5:decay=0.99:speed=0.1'];
it.runIf(darwin)('matches native framecrc for every filter into s16/u8 output: s16/s32/f32/u8 input, 1/2/6 channels, 8000/44100/48000 Hz, multi-frame inputs',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-modulation-');let runs=0;
 try{
  for(const raw of ['s16le','s32le','f32le','u8'] as const)for(const channels of [1,2,6])for(const rate of [8000,44100,48000]){
   if(raw==='u8'&&(channels===6||rate===48000))continue;
   writeFileSync(join(root,'input.raw'),pcm(raw,6000*channels));
   for(const chain of chains){await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels)],['-af',chain,'-c:a',raw==='u8'?'pcm_u8':'pcm_s16le','-bitexact','-f','framecrc'],`${raw}/${channels}/${rate}/${chain}`);runs++;}
  }
  expect(runs).toBe((3*9+4)*chains.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('matches native into s32/f32/f64 output wherever it does not depend on libm rounding, and refuses the rest before output',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-modulation-wide-');const outcomes:Record<string,number>={match:0,refused:0},matched:string[]=[];
 try{
  for(const raw of ['s32le','f32le','f64le'] as const)for(const channels of [1,2])for(const rate of [8000,44100]){
   writeFileSync(join(root,'input.raw'),pcm(raw,6000*channels));
   for(const chain of [...chains,'tremolo=d=0','vibrato=d=0','tremolo=f=20000:d=0.6']){
    const label=`${raw}/${channels}/${rate}/${chain}`,outcome=await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels)],['-af',chain,'-c:a',formats[raw][0],'-bitexact','-f','framecrc'],label,uncertain);
    outcomes[outcome]!++;if(outcome==='match'&&!chain.startsWith('aphaser'))matched.push(`${rate}/${chain}`);
   }
  }
  // aphaser's tables are integers and always run; tremolo and vibrato run where every gain/offset is libm-independent: depth 0, and a one-entry
  // tremolo table (20000 Hz at 8000 Hz holds only sin(pi/2)). Every other tremolo/vibrato configuration is refused before output.
  expect([...new Set(matched)].sort()).toEqual(['44100/tremolo=d=0','44100/vibrato=d=0','8000/tremolo=d=0','8000/tremolo=f=20000:d=0.6','8000/vibrato=d=0']);
  expect(outcomes).toEqual({match:12*(5+2)+6,refused:12*9-6});
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('matches native option forms and edge cases: table sizes, ranges, clipping and wrapping integer conversions',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-modulation-options-');let runs=0;
 // Positional and named forms, expressions and SI suffixes, range ends (one-entry and 441000-entry tables), depth 0/1,
 // aphaser delay at its smallest positive buffer, decay 0/0.99, saturating and wrapping integer outputs, infinite float outputs and type constants.
 const options=['tremolo=f=20000','tremolo=f=0.1:d=1','tremolo=f=1k/100','tremolo=d=max','tremolo=f=3.7:d=0.01','vibrato=f=20000','vibrato=f=0.1:d=1','vibrato=f=1000:d=0.5','vibrato=d=min+0.25','vibrato=7.77',
  'aphaser=delay=0.07','aphaser=delay=5:decay=0','aphaser=decay=0.99:in_gain=1:out_gain=1','aphaser=out_gain=40','aphaser=out_gain=1e9','aphaser=type=1','aphaser=type=0:speed=2','aphaser=type=t:speed=0.1',
  'aphaser=1:1:5:0.99:0.1:s','aphaser=in_gain=0:out_gain=0'];
 try{
  for(const [raw,codec]of [['s16le','pcm_s16le'],['s32le','pcm_s32le'],['f32le','pcm_f32le'],['f64le','pcm_s16le']] as const)for(const [channels,rate]of [[2,8000],[1,44100],[3,48000]] as const){
   writeFileSync(join(root,'input.raw'),pcm(raw,5000*channels));
   for(const chain of options){
    // Native's out-of-range double to s16 conversion is outside the implemented conversion profile.
    if(!chain.startsWith('aphaser')&&codec!=='pcm_s16le'||raw==='f64le'&&chain==='aphaser=out_gain=1e9')continue;
    await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels)],['-af',chain,'-c:a',codec,'-bitexact','-f','framecrc'],`${raw}/${channels}/${rate}/${chain}`);runs++;
   }
  }
  expect(runs).toBe(2*3*20+2*3*10-3);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('matches native every aphaser sample format, including packed 8- and 12-channel layouts native vectorises',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-modulation-formats-');let runs=0;
 try{
  for(const format of ['dbl','dblp','flt','fltp','s32','s32p','s16','s16p'])for(const channels of [1,2,8,12]){
   writeFileSync(join(root,'input.raw'),pcm('f32le',3000*channels,0.9));
   for(const chain of [`aformat=sample_fmts=${format},aphaser`,`aformat=sample_fmts=${format},aphaser=type=s:in_gain=0.9:out_gain=0.9:decay=0.1`]){
    await compare(root,frontend,'input.raw',['-cpuflags','0','-f','f32le','-ar','44100','-ac',String(channels)],['-af',chain,'-c:a','pcm_f32le','-bitexact','-f','framecrc'],`${format}/${channels}/${chain}`);runs++;
   }
  }
  expect(runs).toBe(8*4*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('matches native chains with volume, aformat, asetnsamples and each other, and input/output time selection',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-modulation-chains-');let runs=0;
 const chainList=['asetnsamples=n=333,tremolo','volume=0.5,tremolo=f=9','tremolo,aformat=sample_fmts=s16','tremolo,asetnsamples=n=77,anull','vibrato,apad=pad_len=100','volume=2,vibrato=f=3',
  'aphaser,afade','volume=0.5,aphaser','aformat=sample_fmts=s16p,aphaser=type=s','aformat=sample_fmts=dbl,aphaser,tremolo','vibrato,aformat=sample_fmts=flt','asetnsamples=n=1,vibrato=f=11:d=0.2','aphaser=speed=2,aphaser=type=s'];
 const profiles:[string[],string[]][]=[[[],[]],[['-ss','0.05'],[]],[['-t','0.2'],[]],[[],['-ss','0.1']],[[],['-t','0.15']],[[],['-ss','0.03','-to','0.2']],[[],['-frames:a','2']]];
 try{
  for(const raw of ['s16le','f32le'] as const)for(const channels of [1,2]){
   writeFileSync(join(root,'input.raw'),pcm(raw,4000*channels));
   for(const chain of chainList)for(const [input,output]of profiles){
    await compare(root,frontend,'input.raw',['-cpuflags','0','-f',raw,'-ar','8000','-ac',String(channels),...input],['-af',chain,...output,'-c:a','pcm_s16le','-bitexact','-f','framecrc'],`${raw}/${channels}/${chain}/${input.join(' ')}/${output.join(' ')}`);runs++;
   }
  }
  expect(runs).toBe(2*2*13*profiles.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it.runIf(darwin)('writes native-identical WAV and raw files from WAV and raw inputs, including a 6-channel WAV',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-modulation-files-');let index=0;
 try{
  for(const raw of ['s16le','f32le','u8'] as const)for(const channels of [2,6])for(const source of ['raw','wav'])for(const container of ['wav','raw'] as const)for(const chain of ['tremolo=f=6:d=0.7','vibrato=f=4:d=0.6','aphaser=type=s:speed=1.1']){
   const output=raw==='u8'?'u8':'s16le';
   writeFileSync(join(root,'input.raw'),pcm(raw,3000*channels));
   const input=source==='raw'?['-f',raw,'-ar','44100','-ac',String(channels),'-i']:['-i'];
   if(source==='wav')execFileSync(native,['-v','error','-y','-f',raw,'-ar','44100','-ac',String(channels),'-i',join(root,'input.raw'),'-c:a','copy',join(root,'input.wav')]);
   const name=`/${index++}.${container==='raw'?'pcm':'wav'}`,reference=join(root,`reference${name.slice(1)}`),after=['-af',chain,'-c:a',formats[output][0],'-bitexact','-f',container==='raw'?output:'wav'];
   execFileSync(native,['-v','error','-y','-cpuflags','0',...input,join(root,`input.${source}`),...after,reference]);
   const result=await frontend.exec(['-cpuflags','0',...input,`/input.${source}`,...after,name]);
   expect(result.exitCode,JSON.stringify({raw,channels,source,container,chain,diagnostics:result.diagnostics})).toBe(0);
   expect(readFileSync(join(root,name.slice(1))).equals(readFileSync(reference)),`${raw}/${channels}/${source}/${container}/${chain}`).toBe(true);
  }
  expect(index).toBe(3*2*2*2*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},1800000);
it('fails explicitly before output where native fails, and for accepted forms that remain unimplemented',async()=>{
 const {root,frontend}=await harness('edgeffmpeg-modulation-errors-');
 try{
  let index=0;
  const run=async(raw:Raw,channels:number,rate:number,args:readonly string[])=>{
   writeFileSync(join(root,`input-${raw}-${channels}.raw`),pcm(raw,256*channels));
   const before=['-cpuflags','0','-f',raw,'-ar',String(rate),'-ac',String(channels)],out=`/${index++}.crc`,result=await frontend.exec([...before,'-i',`/input-${raw}-${channels}.raw`,...args,'-f','framecrc',out]);
   return {result,out,nativeStatus:spawnSync(native,['-v','error',...before,'-i',join(root,`input-${raw}-${channels}.raw`),...args,'-f','framecrc','-']).status};
  };
  // [input, channels, rate, args, native accepts]: timeline, generic options, double/float/s32 outputs of libm-dependent tables, arithmetic after them,
  // a channel conversion, packed integer 8-channel overflow and automatic resampling run natively; the rest fail natively.
  const cases:readonly (readonly [Raw,number,number,readonly string[],boolean])[]=[
   ['s16le',2,8000,['-af','tremolo=enable=1'],true],['s16le',2,8000,['-af','vibrato=enable=1'],true],['s16le',2,8000,['-af','tremolo=threads=1'],true],
   ['s16le',2,8000,['-af','tremolo','-c:a','pcm_f64le'],true],['s16le',2,8000,['-af','vibrato','-c:a','pcm_f32le'],true],['s16le',2,8000,['-af','tremolo','-c:a','pcm_s32le'],true],
   ['s16le',2,8000,['-af','tremolo,volume=0.5'],true],['s16le',2,8000,['-af','vibrato,aphaser'],true],['s16le',2,8000,['-af','tremolo,vibrato'],true],['s16le',2,8000,['-af','tremolo','-ac','1'],true],
   ['s16le',8,8000,['-af','aphaser=out_gain=1e6'],true],['s16le',2,8000,['-af','aphaser','-ar','16000'],true],['s16le',2,8000,['-af','aphaser=f=1'],false],
   ['s16le',2,8000,['-af','tremolo=f=0'],false],['s16le',2,8000,['-af','tremolo=f=20001'],false],['s16le',2,8000,['-af','tremolo=d=1.1'],false],['s16le',2,8000,['-af','tremolo=x=1'],false],
   ['s16le',2,8000,['-af','vibrato=d=-0.1'],false],['s16le',2,8000,['-af','vibrato=f=1:d=0.5:x'],false],['s16le',2,8000,['-af','aphaser=enable=1'],false],
   ['s16le',2,8000,['-af','aphaser=type=x'],false],['s16le',2,8000,['-af','aphaser=type=2'],false],['s16le',2,8000,['-af','aphaser=delay=0'],false],
   ['s16le',2,8000,['-af','aphaser=delay=0.05'],false],['s16le',2,8000,['-af','aphaser=speed=0.05'],false],['s16le',2,8000,['-af','aphaser=out_gain=2e9'],false],
   ['s16le',2,8000,['-af','aphaser=decay=1'],false],['s16le',2,8000,['-af','aphaser=in_gain=-1'],false]];
  for(const [raw,channels,rate,args,nativeAccepts]of cases){
   const {result,out,nativeStatus}=await run(raw,channels,rate,args),label=args.join(' ');
   expect(nativeStatus===0,label).toBe(nativeAccepts);expect(result.exitCode,label).not.toBe(0);expect(existsSync(join(root,out.slice(1))),label).toBe(false);
   expect(result.diagnostics.at(-1)?.message,label).toMatch(/tremolo|vibrato|aphaser/);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
