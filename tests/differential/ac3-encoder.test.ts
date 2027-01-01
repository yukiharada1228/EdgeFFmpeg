import {beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {Ac3Encoder,Ac3ForwardMdctFloat,Ac3ForwardMdctInt32,AC3_ENCODER_CHANNEL_LAYOUTS} from '@edge-ffmpeg/avcodec';
import {pinnedReference} from '../helpers/reference-identity.js';

// The ac3 (float) and ac3_fixed encoders (ac3enc.c, ac3enc_template.c, ac3enc_float.c, ac3enc_fixed.c) and their WAV
// input, raw ac3, Matroska, MOV-family and MPEG-TS wiring against the pinned darwin-arm64 reference: every output file is
// compared byte for byte.
const native=resolve('.build/reference/ffmpeg');
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const budget={maxResidentBytes:1<<25,maxBufferBytes:65536,maxPendingPackets:4,maxCpuTimeMs:120000};
const RATES=[48000,44100,32000] as const;
const KBPS=[32,40,48,56,64,80,96,112,128,160,192,224,256,320,384,448,512,576,640];
const popcount=(v:number)=>{let n=0;for(;v;v&=v-1)n++;return n;};
type Format='u8'|'s16'|'s24'|'s32'|'f32'|'f64';
const BYTES:Record<Format,number>={u8:1,s16:2,s24:3,s32:4,f32:4,f64:8};
/**
 * A WAV file: WAVE_FORMAT_EXTENSIBLE with the given channel mask (or WAVE_FORMAT_PCM/IEEE_FLOAT when mask is 0) and a
 * deterministic signal cycling through sweeps, noise, full-scale squares, impulses, near-silence and silence (float
 * formats also carry out-of-range values).
 */
function wav(format:Format,channels:number,rate:number,samples:number,seed:number,mask:number):Uint8Array{
 const bytes=BYTES[format],data=new Uint8Array(samples*channels*bytes),view=new DataView(data.buffer);let state=seed>>>0||1;
 for(let n=0;n<samples;n++)for(let c=0;c<channels;c++){
  state=(Math.imul(state,1664525)+1013904223)>>>0;
  const u=state/4294967296*2-1,phase=Math.floor(n/1700)%7;
  let x=phase===0?Math.sin(n*(0.01+c*0.004)*(1+n/40000))*0.45:phase===1?u:phase===2?(((n>>(2+c))&1)?1:-1):phase===3?(n%777===0?1:0):phase===4?u/4096:phase===5?0:Math.sin(n*n*1e-5*(c+1))*1.2;
  const at=(n*channels+c)*bytes;
  if(format==='f32')view.setFloat32(at,x,true);
  else if(format==='f64')view.setFloat64(at,x,true);
  else{
   x=Math.max(-1,Math.min(1,x));
   if(format==='s16')view.setInt16(at,Math.max(-32768,Math.min(32767,Math.round(x*32768))),true);
   else if(format==='s24'){const v=Math.max(-8388608,Math.min(8388607,Math.round(x*8388608)));data[at]=v&255;data[at+1]=(v>>8)&255;data[at+2]=(v>>16)&255;}
   else if(format==='s32')view.setInt32(at,Math.max(-2147483648,Math.min(2147483647,Math.round(x*2147483648))),true);
   else data[at]=Math.max(0,Math.min(255,Math.round(x*128+128)));
  }
 }
 const float=format==='f32'||format==='f64',bits=bytes*8,extensible=mask!==0,fmt=new Uint8Array(extensible?40:16),f=new DataView(fmt.buffer);
 f.setUint16(0,extensible?0xfffe:float?3:1,true);f.setUint16(2,channels,true);f.setUint32(4,rate,true);f.setUint32(8,rate*channels*bytes,true);f.setUint16(12,channels*bytes,true);f.setUint16(14,bits,true);
 if(extensible){f.setUint16(16,22,true);f.setUint16(18,bits,true);f.setUint32(20,mask,true);fmt.set([float?3:1,0,0,0,0,0,0x10,0,0x80,0,0,0xaa,0,0x38,0x9b,0x71],24);}
 const out=new Uint8Array(12+8+fmt.length+8+data.length),o=new DataView(out.buffer),ascii=(at:number,text:string)=>{for(let i=0;i<4;i++)out[at+i]=text.charCodeAt(i);};
 ascii(0,'RIFF');o.setUint32(4,out.length-8,true);ascii(8,'WAVE');ascii(12,'fmt ');o.setUint32(16,fmt.length,true);out.set(fmt,20);ascii(20+fmt.length,'data');o.setUint32(24+fmt.length,data.length,true);out.set(data,28+fmt.length);
 return out;
}
function checkReference(){
 const lock=JSON.parse(readFileSync('compat/upstream.lock.json','utf8')) as {commit:string},metadata=JSON.parse(readFileSync('.build/reference/build-metadata.json','utf8')) as {commit:string};expect(metadata.commit).toBe(lock.commit);
 const encoders=execFileSync(native,['-v','error','-encoders'],{encoding:'utf8'});
 expect(encoders).toMatch(/A\.\.\.\.D ac3\s/);expect(encoders).toMatch(/A\.\.\.\.D ac3_fixed\s/);
}
async function setup(prefix:string){
 const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
 return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget})};
}
const nativeArgs=(root:string,args:readonly string[])=>args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value);
/** Runs native (into native.<name>) and the port (into <name>) on the same argv. */
async function both(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string){
 const nativeOut=`/native.${output.slice(1)}`;
 const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,nativeOut])],{encoding:'utf8',timeout:60000});
 const result=await ffmpeg.exec(['-y',...args,output]);
 return {native:run,result,nativePath:join(root,nativeOut.slice(1)),actualPath:join(root,output.slice(1))};
}
async function same(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string):Promise<void>{
 const {native:run,result,nativePath,actualPath}=await both(root,ffmpeg,args,output);
 expect(run.status,`${output} ${run.stderr}`).toBe(0);
 expect(result.exitCode,`${output} ${JSON.stringify(result.diagnostics)}`).toBe(0);
 expect(readFileSync(actualPath).equals(readFileSync(nativePath)),output).toBe(true);
}
/** Both fail with bit allocation at this bit rate: Native exits 234 mid-stream, the port before creating the output. */
async function sameOrBothFail(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string):Promise<'same'|'failed'>{
 const {native:run,result,nativePath,actualPath}=await both(root,ffmpeg,args,output);
 if(run.status!==0){
  expect(run.status,output).toBe(234);expect(run.stderr,output).toContain('Bit allocation failed. Try increasing the bitrate.');
  expect(result.exitCode,output).toBe(234);expect(result.diagnostics.at(-1)?.message,output).toContain('Bit allocation failed');
  expect(existsSync(actualPath),output).toBe(false);return 'failed';
 }
 expect(result.exitCode,`${output} ${JSON.stringify(result.diagnostics)}`).toBe(0);
 expect(readFileSync(actualPath).equals(readFileSync(nativePath)),output).toBe(true);return 'same';
}
beforeAll(()=>{
 execFileSync(process.execPath,['tools/differential-runner/build-oracle.mjs','ac3-forward-mdct'],{timeout:120000,maxBuffer:1<<22,stdio:['ignore','ignore','ignore']});
 const provenance=JSON.parse(readFileSync('.build/oracles/ac3-forward-mdct/provenance.json','utf8'));
 expect(sha(readFileSync('.build/oracles/ac3-forward-mdct/native'))).toBe(provenance.binarySha256);
 expect(provenance.reference.artifacts.ffmpeg).toBe(pinnedReference().ffmpeg);
 expect(sha(readFileSync('tools/differential-runner/ac3-tx/fwddump.c'))).toBe(provenance.sourceSha256);
},240000);
it('selects the transforms Native selects and matches its forward MDCT tables and outputs bit for bit',()=>{
 const oracle=resolve('.build/oracles/ac3-forward-mdct/native');
 const tree=(kind:string)=>spawnSync(oracle,[kind],{input:new Uint8Array(0),env:{...process.env,TXDEBUG:'1'},encoding:'utf8'}).stderr.split('Transform tree:')[1]!;
 expect(tree('float')).toMatch(/mdct_fwd_float_c[^\n]*\n\s+fft_sr_ns_float_neon - type: fft_float, len: 128/);
 expect(tree('int32')).toMatch(/mdct_fwd_int32_c[^\n]*\n\s+fft128_ns_int32_c - type: fft_int32, len: 128/);
 for(const kind of ['float','int32'] as const){
  const mdct=kind==='float'?new Ac3ForwardMdctFloat():new Ac3ForwardMdctInt32(),tables=execFileSync(oracle,[kind,'tables']);
  const exp=new Uint8Array(tables.subarray(0,1024)),map=new Int32Array(tables.buffer.slice(tables.byteOffset+1024,tables.byteOffset+1536));
  const mine=new Uint8Array(1024),view=new DataView(mine.buffer);
  for(let i=0;i<128;i++){if(kind==='float'){view.setFloat32(8*i,mdct.exp.re[i]!,true);view.setFloat32(8*i+4,mdct.exp.im[i]!,true);}else{view.setInt32(8*i,mdct.exp.re[i]!,true);view.setInt32(8*i+4,mdct.exp.im[i]!,true);}}
  expect(Buffer.from(mine).equals(Buffer.from(exp)),kind).toBe(true);expect(Array.from(map)).toEqual(Array.from(mdct.exp.map));
  const blocks=400,input=kind==='float'?new Float32Array(512*blocks):new Int32Array(512*blocks);let state=kind==='float'?7:11;
  for(let i=0;i<input.length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;const block=Math.floor(i/512);input[i]=kind==='float'?((state>>>8)/16777216-0.5)*(block%3===0?1e-4:block%3===1?1:60):(state|0)>>(block%4===0?1:block%4===1?6:block%4===2?9:14);}
  const out=execFileSync(oracle,[kind],{input:new Uint8Array(input.buffer),maxBuffer:1<<24}),actual=kind==='float'?new Float32Array(256*blocks):new Int32Array(256*blocks);
  for(let b=0;b<blocks;b++){if(kind==='float')(mdct as Ac3ForwardMdctFloat).forward(actual as Float32Array,256*b,(input as Float32Array).subarray(512*b,512*b+512));else (mdct as Ac3ForwardMdctInt32).forward(actual as Int32Array,256*b,(input as Int32Array).subarray(512*b,512*b+512));}
  expect(Buffer.from(actual.buffer).equals(out),kind).toBe(true);
 }
});
it('matches native raw AC-3 for both encoders in every accepted channel layout, sample rate and AC-3 bit rate',async()=>{
 checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-ac3enc-layouts-');
 try{
  let compared=0,failed=0;
  for(const mask of AC3_ENCODER_CHANNEL_LAYOUTS)for(const rate of RATES){
   const input=`/in-${mask}-${rate}.wav`;writeFileSync(join(root,input.slice(1)),wav('s16',popcount(mask),rate,7000,mask+rate,mask));
   for(const codec of ['ac3','ac3_fixed'])for(const kbps of [null,...KBPS]){
    const result=await sameOrBothFail(root,ffmpeg,['-i',input,'-c:a',codec,...(kbps===null?[]:['-b:a',`${kbps}k`])],`/out-${mask}-${rate}-${codec}-${kbps??'d'}.ac3`);
    if(result==='failed')failed++;else compared++;
   }
  }
  expect({compared,failed}).toEqual({compared:1780,failed:140});
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native at every AC-3 bit rate (closest table rate for the others) and the bit allocation failures',async()=>{
 checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-ac3enc-bitrates-');
 try{
  let compared=0,failed=0;
  for(const [mask,rate] of [[3,44100],[0x3f,48000],[4,32000]] as const){
   const input=`/in-${mask}.wav`;writeFileSync(join(root,input.slice(1)),wav('s16',popcount(mask),rate,12000,mask*3,mask));
   for(const codec of ['ac3','ac3_fixed'])for(const bitRate of [...KBPS.map(k=>`${k}k`),'1','100k','1000000','700k','0'])
    if(await sameOrBothFail(root,ffmpeg,['-i',input,'-c:a',codec,'-b:a',bitRate],`/br-${mask}-${codec}-${bitRate}.ac3`)==='failed')failed++;else compared++;
  }
  expect({compared,failed}).toEqual({compared:134,failed:10});
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native for the encoder options: rematrixing, coupling, coupling start bands, dialnorm, dsur_mode and mix levels',async()=>{
 checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-ac3enc-options-');
 try{
  const variants:string[][]=[
   ['-stereo_rematrixing','0'],['-stereo_rematrixing','off'],['-stereo_rematrixing:a','false'],['-channel_coupling','0'],['-channel_coupling','1'],['-channel_coupling','auto'],
   ...Array.from({length:16},(_,b)=>['-channel_coupling','1','-cpl_start_band',String(b)]),['-cpl_start_band','auto'],['-cpl_start_band','3'],['-channel_coupling','1','-cpl_start_band','max'],
   ['-dialnorm','-1'],['-dialnorm','-20'],['-dialnorm:a','-5.5'],['-dialnorm:a:0','min'],['-dsur_mode','on'],['-dsur_mode','off'],['-dsur_mode','notindicated'],['-dsur_mode','1+1'],
   ['-center_mixlev','0.707'],['-center_mixlev','0.5'],['-center_mixlev','0.3'],['-center_mixlev','default'],['-surround_mixlev','0'],['-surround_mixlev','0.7071'],['-surround_mixlev','0.9'],['-surround_mixlev','max/2'],
  ];
  let compared=0;
  for(const [mask,rate,kbps] of [[3,48000,'192k'],[0x3f,44100,'448k'],[0x107,48000,'320k'],[0x103,32000,'224k'],[3,32000,'96k']] as const){
   const input=`/in-${mask}-${rate}.wav`;writeFileSync(join(root,input.slice(1)),wav('s16',popcount(mask),rate,9000,rate+mask,mask));
   for(const [index,variant] of variants.entries()){
    const codec=index%2?'ac3':'ac3_fixed';
    await same(root,ffmpeg,['-i',input,'-c:a',codec,'-b:a',kbps,...variant],`/opt-${mask}-${rate}-${index}.ac3`);compared++;
   }
  }
  expect(compared).toBe(5*variants.length);
  // validate_mix_level's warning for a level outside the list (Native logs it and uses the default).
  const warned=await ffmpeg.exec(['-y','-i','/in-63-44100.wav','-c:a','ac3','-center_mixlev','0.3','-surround_mixlev','0.9','/warn.ac3']);
  expect(warned.diagnostics.map(entry=>entry.message)).toEqual(['requested center_mix_level is not valid. using default value: 0.595','requested surround_mix_level is not valid. using default value: 0.500']);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('converts every WAV sample format like native before both encoders',async()=>{
 checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-ac3enc-formats-');
 try{
  let compared=0;
  for(const format of ['u8','s16','s24','s32','f32','f64'] as const)for(const [channels,mask] of [[1,0],[2,3],[6,0x60f]] as const){
   const input=`/in-${format}-${channels}.wav`;writeFileSync(join(root,input.slice(1)),wav(format,channels,48000,8000,channels*7+format.length,mask));
   for(const codec of ['ac3','ac3_fixed']){await same(root,ffmpeg,['-i',input,'-c:a',codec],`/fmt-${format}-${channels}-${codec}.ac3`);compared++;}
  }
  expect(compared).toBe(36);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native raw, Matroska, MOV-family and MPEG-TS files at every frame boundary',async()=>{
 checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-ac3enc-containers-');
 try{
  let compared=0;
  const outputs:[string,string[]][]=[['ac3',[]],['mka',['-bitexact']],['mkv',['-fflags','+bitexact']],['mp4',[]],['mp4',['-bitexact']],['mov',[]],['mov',['-bitexact']],['m4a',[]],['ts',[]]];
  for(const [mask,rate] of [[3,48000],[0x3f,44100],[4,32000]] as const)for(const samples of [1,255,256,1279,1280,1281,1535,1536,1537,3071,3072,3073,20000]){
   const input=`/in-${mask}-${samples}.wav`;writeFileSync(join(root,input.slice(1)),wav('s16',popcount(mask),rate,samples,samples+mask,mask));
   for(const [index,[extension,extra]] of outputs.entries()){
    if(extension==='mov'&&popcount(mask)>2)continue;
    const codec=(index+samples)%2?'ac3':'ac3_fixed';
    await same(root,ffmpeg,['-i',input,'-c:a',codec,...extra],`/c-${mask}-${samples}-${index}.${extension}`);compared++;
   }
  }
  expect(compared).toBe(3*13*9-13*2);
  // The default audio codec of the ac3 and matroska muxers is ac3, and -f names the muxers.
  writeFileSync(join(root,'def.wav'),wav('s16',2,48000,5000,77,0));
  for(const [extra,output] of [[[],'/def.ac3'],[['-bitexact'],'/def.mka'],[['-bitexact','-f','matroska'],'/def.out'],[['-f','ac3'],'/def.bin'],[['-c:a','ac3','-f','mp4'],'/def.m'],[['-c:a','ac3_fixed','-f','mpegts'],'/def.t'],[['-c:a','ac3','-f','mov'],'/def.q'],[['-c:a','ac3','-f','ipod'],'/def.i'],[['-c:a','ac3','-map','0:a:0','-vn','-map_metadata','-1'],'/def2.ac3']] as const){
   await same(root,ffmpeg,['-i','/def.wav',...extra],output);compared++;
  }
  // A long 44.1 kHz stream: ac3_adjust_frame_size alternates 1392- and 1394-byte 384 kb/s frames.
  writeFileSync(join(root,'long.wav'),wav('s16',2,44100,1536*300+77,5,3));
  for(const [codec,output] of [['ac3','/long.ac3'],['ac3_fixed','/long-fixed.ac3'],['ac3','/long.mp4'],['ac3_fixed','/long.ts']] as const){await same(root,ffmpeg,['-i','/long.wav','-c:a',codec,'-b:a','384k'],output);compared++;}
  expect(compared).toBe(3*13*9-13*2+9+4);
  expect(readdirSync(root).some(name=>name.endsWith('.tmp'))).toBe(false);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('refuses option errors with native statuses and unported inputs, options and outputs before any output',async()=>{
 checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-ac3enc-refusals-');
 try{
  writeFileSync(join(root,'st.wav'),wav('s16',2,48000,4000,3,3));writeFileSync(join(root,'six.wav'),wav('s16',6,48000,4000,3,0x3f));
  const stereo=['-i','/st.wav'];
  // AVOption errors: Native fails when the encoder opens, before the output file is written.
  const rows:[string,string[],number,string][]=[
   ['dialnorm-range',[...stereo,'-c:a','ac3','-dialnorm','0'],222,"Value 0.000000 for parameter 'dialnorm' out of range [-31 - -1]"],
   ['dialnorm-text',[...stereo,'-c:a','ac3_fixed','-dialnorm','abc'],234,'Unable to parse "dialnorm" option value "abc"'],
   ['dsur-text',[...stereo,'-c:a','ac3','-dsur_mode','foo'],234,'Unable to parse "dsur_mode" option value "foo"'],
   ['dsur-range',[...stereo,'-c:a','ac3','-dsur_mode','on+1'],222,"Value 3.000000 for parameter 'dsur_mode' out of range [-1 - 2]"],
   ['rematrix-text',[...stereo,'-c:a','ac3','-stereo_rematrixing','maybe'],234,'Unable to parse "stereo_rematrixing" option value "maybe" as boolean'],
   ['rematrix-two',[...stereo,'-c:a','ac3_fixed','-stereo_rematrixing','2'],234,'Unable to parse "stereo_rematrixing" option value "2" as boolean'],
   ['rematrix-auto',[...stereo,'-c:a','ac3','-stereo_rematrixing','auto'],234,'Unable to parse "stereo_rematrixing" option value "auto" as boolean'],
   ['cmixlev-range',[...stereo,'-c:a','ac3','-center_mixlev','2'],222,"Value 2.000000 for parameter 'center_mixlev' out of range [0 - 1]"],
   ['cpl-band-range',[...stereo,'-c:a','ac3','-cpl_start_band','16'],222,"Value 16.000000 for parameter 'cpl_start_band' out of range [-1 - 15]"],
   ['coupling-range',[...stereo,'-c:a','ac3_fixed','-channel_coupling','2'],222,"Value 2.000000 for parameter 'channel_coupling' out of range [-1 - 1]"],
   ['coupling-nan',[...stereo,'-c:a','ac3','-channel_coupling','0/0'],234,'Unable to parse "channel_coupling" option value "0/0"'],
   ['bitrate-negative',[...stereo,'-c:a','ac3','-b:a','-5'],222,"Value -5.000000 for parameter 'b' out of range [0 - 9.22337e+18]"],
   ['bitrate-text',[...stereo,'-c:a','ac3_fixed','-b:a','abc'],234,'Unable to parse "b" option value "abc"'],
  ];
  for(const [label,args,status,message] of rows){
   const output=`/${label}.ac3`,nativeOut=join(root,`native-${label}.ac3`);
   const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,args),nativeOut],{encoding:'utf8',timeout:30000});
   expect(run.status,`${label} ${run.stderr}`).toBe(status);expect(run.stderr,label).toContain(message);
   const result=await ffmpeg.exec(['-y',...args,output]);
   expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(status);
   expect(result.diagnostics.at(-1)?.message,label).toBe(message);
   expect(existsSync(join(root,output.slice(1))),label).toBe(false);expect(result.outputs).toEqual([]);
  }
  // Native accepts these (converting, remixing, writing other syntax or other containers); the port refuses them explicitly.
  writeFileSync(join(root,'noext.wav'),wav('s16',6,48000,3000,5,0));writeFileSync(join(root,'odd.wav'),wav('s16',3,48000,3000,5,0x109));
  writeFileSync(join(root,'r22.wav'),wav('s16',2,22050,3000,5,3));writeFileSync(join(root,'in.raw'),new Uint8Array(4000));
  for(const [label,args] of [
   ['eac3',[...stereo,'-c:a','eac3']],['unmasked-6ch',['-i','/noext.wav','-c:a','ac3']],['remix-layout',['-i','/odd.wav','-c:a','ac3']],['rate-22050',['-i','/r22.wav','-c:a','ac3']],
   ['room-type',[...stereo,'-c:a','ac3','-room_type','large']],['mixing-level',[...stereo,'-c:a','ac3','-mixing_level','90']],['dmix-mode',['-i','/six.wav','-c:a','ac3','-dmix_mode','ltrt']],['ad-conv',[...stereo,'-c:a','ac3','-ad_conv_type','hdcd']],
   ['cutoff',[...stereo,'-c:a','ac3','-cutoff','8000']],['copyright',[...stereo,'-c:a','ac3','-copyright','1']],['per-frame',[...stereo,'-c:a','ac3','-per_frame_metadata','1']],
   ['ar',[...stereo,'-c:a','ac3','-ar','44100']],['ac',[...stereo,'-c:a','ac3','-ac','1']],['frames',[...stereo,'-c:a','ac3','-frames:a','1']],['video-bitrate',[...stereo,'-c:a','ac3','-b','192k']],
   ['m2ts',[...stereo,'-c:a','ac3','/x.m2ts']],['avi',[...stereo,'-c:a','ac3','-f','avi']],['wav-out',[...stereo,'-c:a','ac3','-f','wav']],['mka-random-uids',[...stereo,'-c:a','ac3','-f','matroska']],['mov-6ch',['-i','/six.wav','-c:a','ac3','-f','mov']],
   ['raw-input',['-f','s16le','-ar','48000','-ac','2','-i','/in.raw','-c:a','ac3','-f','ac3']],
  ] as const){
   const target=label==='m2ts'?'':`/${label}.out`;
   const result=await ffmpeg.exec(['-y',...args,...(target?[target]:[])]);
   expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(1);
   expect(result.diagnostics.at(-1)?.code,label).toBe('unsupported-command');
   expect(existsSync(join(root,`${label}.out`)),label).toBe(false);expect(existsSync(join(root,'x.m2ts')),label).toBe(false);expect(result.outputs).toEqual([]);
  }
  // Native encodes until the failing frame and exits 234; the port's first pass finds it before creating the output.
  const failing=await both(root,ffmpeg,['-i','/six.wav','-c:a','ac3_fixed','-b:a','48k'],'/fail.ac3');
  expect(failing.native.status).toBe(234);expect(failing.result.exitCode).toBe(234);expect(existsSync(failing.actualPath)).toBe(false);
  expect(readdirSync(root).some(name=>name.endsWith('.tmp'))).toBe(false);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native whole files through the Node launcher',()=>{
 checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-ac3enc-launcher-'));
 try{
  writeFileSync(join(root,'in.wav'),wav('s16',6,48000,9000,9,0x3f));
  for(const [extra,output] of [[[],'/actual.ac3'],[['-c:a','ac3_fixed','-b:a','384k'],'/actual.ac3'],[['-c:a','ac3','-bitexact'],'/actual.mka'],[['-c:a','ac3_fixed'],'/actual.ts']] as const){
   const args=['-i','/in.wav',...extra],nativeOut=output.replace('actual','native');
   const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,nativeOut])],{encoding:'utf8',timeout:30000});expect(run.status,run.stderr).toBe(0);
   const actual=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...args,output],{encoding:'utf8',timeout:60000});
   expect(actual.status,actual.stderr).toBe(0);
   expect(readFileSync(join(root,output.slice(1))).equals(readFileSync(join(root,nativeOut.slice(1))))).toBe(true);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('encodes like native through the codec API for planar frames',()=>{
 checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-ac3enc-api-'));
 try{
  let compared=0;
  for(const [arithmetic,mask,rate] of [['float',3,48000],['fixed',3,44100],['float',0x3f,32000],['fixed',0xb,48000]] as const){
   const channels=popcount(mask),frames=7,bytes=wav('s16',channels,rate,1536*frames,rate+mask,mask);
   writeFileSync(join(root,'in.wav'),bytes);
   execFileSync(native,['-v','error','-y','-i',join(root,'in.wav'),'-c:a',arithmetic==='float'?'ac3':'ac3_fixed',join(root,'out.ac3')]);
   const encoder=new Ac3Encoder({arithmetic,channelMask:mask,sampleRate:rate,bitRate:0n}),pcm=new DataView(bytes.buffer,68),chunks:Uint8Array[]=[];
   for(let frame=0;frame<frames;frame++){
    const planes=Array.from({length:channels},()=>arithmetic==='float'?new Float32Array(1536):new Int32Array(1536));
    for(let i=0;i<1536;i++)for(let c=0;c<channels;c++){const v=pcm.getInt16(((frame*1536+i)*channels+c)*2,true);planes[c]![i]=arithmetic==='float'?v/32768:v*65536;}
    chunks.push(encoder.encodeFrame(planes).slice());
   }
   expect(Buffer.concat(chunks).equals(readFileSync(join(root,'out.ac3')))).toBe(true);compared++;
  }
  expect(compared).toBe(4);
 }finally{rmSync(root,{recursive:true,force:true});}
});
