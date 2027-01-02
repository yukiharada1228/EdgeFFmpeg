import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {Ac3Encoder,AC3_ENCODER_CHANNEL_LAYOUTS} from '@edge-ffmpeg/avcodec';

// The eac3 encoder (eac3enc.c plus the s->eac3 branches of ac3enc.c, ac3enc_template.c and ac3enc_float.c) and its WAV
// input, raw eac3, Matroska and MP4 wiring against the pinned darwin-arm64 reference: every output file is compared byte for
// byte.
const native=resolve('.build/reference/ffmpeg');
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
 expect(encoders).toMatch(/A\.\.\.\.D eac3\s/);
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
/** Whether Native's MP4 holds a sample: handle_eac3 drops a trailing incomplete six-block group (possibly every frame). */
async function mp4HasSamples(root:string,args:readonly string[],output:string):Promise<boolean>{
 const probe=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,`/probe.${output.slice(1)}`])],{encoding:'utf8',timeout:60000});
 if(probe.status!==0)return false;
 // Without any sample Native writes a moov with no track at all (ffprobe lists no stream).
 const packets=spawnSync(resolve('.build/reference/ffprobe'),['-v','error','-count_packets','-show_entries','stream=nb_read_packets','-of','csv=p=0',join(root,`probe.${output.slice(1)}`)],{encoding:'utf8'}).stdout.trim();
 return packets!==''&&packets!=='0';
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

it('matches native raw E-AC-3 in every accepted channel layout, sample rate and AC-3 table bit rate',async()=>{
 checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-eac3enc-layouts-');
 try{
  let compared=0,failed=0;
  for(const mask of AC3_ENCODER_CHANNEL_LAYOUTS)for(const rate of RATES){
   const input=`/in-${mask}-${rate}.wav`;writeFileSync(join(root,input.slice(1)),wav('s16',popcount(mask),rate,7000,mask+rate,mask));
   for(const kbps of [null,...KBPS]){
    const result=await sameOrBothFail(root,ffmpeg,['-i',input,'-c:a','eac3',...(kbps===null?[]:['-b:a',`${kbps}k`])],`/out-${mask}-${rate}-${kbps??'d'}.eac3`);
    if(result==='failed')failed++;else compared++;
   }
  }
  expect({compared,failed}).toEqual({compared:883,failed:77});
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
/** Native rejects the bit rate when the encoder opens (exit 234); the port refuses before creating the output. */
async function sameInvalidBitRate(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string,message:string){
 const {native:run,result,actualPath}=await both(root,ffmpeg,args,output);
 expect(run.status,output).toBe(234);expect(run.stderr,output).toContain(message);
 expect(result.exitCode,output).toBe(234);expect(result.diagnostics.at(-1)?.message,output).toBe(message);
 expect(existsSync(actualPath),output).toBe(false);
}
it('matches native at arbitrary bit rates: words per frame, 1/2/3/6 blocks, the frame size alternation and the limits',async()=>{
 checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-eac3enc-bitrates-');
 try{
  let compared=0,failed=0,invalid=0;
  const limits:Record<number,[number,number][]>={48000:[[512,1024000],[1008,2048000],[1504,3072000],[3008,6144000]],44100:[[464,940800],[928,1881600],[1392,2822400],[2768,5644800]],32000:[[336,682656],[672,1365328],[1008,2048000],[2000,4096000]]};
  for(const [mask,rate] of [[3,48000],[0x3f,44100],[4,32000],[0x107,48000]] as const){
   const input=`/in-${mask}.wav`;writeFileSync(join(root,input.slice(1)),wav('s16',popcount(mask),rate,13000,mask*5+rate,mask));
   const table=limits[rate]!,max=table[3]![1];
   const rates=['0','1000','20k','33333','95999','100000','192k','333333','640k','700001','1000k',...table.flatMap(([min,top])=>[String(min),String(top),String(top+1)]),'2500k',String(max-1)];
   for(const bitRate of rates){
    const bps=Number(bitRate.replace('k','000'));
    if(bps>max){await sameInvalidBitRate(root,ffmpeg,['-i',input,'-c:a','eac3','-b:a',bitRate],`/br-${mask}-${bitRate}.eac3`,`invalid bit rate. must be ${table[3]![0]} to ${max} for this sample rate`);invalid++;continue;}
    if(await sameOrBothFail(root,ffmpeg,['-i',input,'-c:a','eac3','-b:a',bitRate],`/br-${mask}-${bitRate}.eac3`)==='failed')failed++;else compared++;
   }
   for(const bitRate of ['1','100',String(table[3]![1]+1),'100M']){
    const bps=Number(bitRate.replace('M','000000'));
    // Above every maximum the loop ends on one block; below the six-block minimum it stops at six blocks.
    const message=bps>max?`invalid bit rate. must be ${table[3]![0]} to ${max} for this sample rate`:`invalid bit rate. must be ${table[0]![0]} to ${table[0]![1]} for this sample rate`;
    await sameInvalidBitRate(root,ffmpeg,['-i',input,'-c:a','eac3','-b:a',bitRate],`/bad-${mask}-${bitRate}.eac3`,message);invalid++;
   }
  }
  expect({compared,failed,invalid}).toEqual({compared:71,failed:25,invalid:20});
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native for the encoder options: rematrixing, coupling, coupling start bands, dialnorm, dsur_mode and the ignored AC-3 mix levels',async()=>{
 checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-eac3enc-options-');
 try{
  const variants:string[][]=[
   ['-stereo_rematrixing','0'],['-stereo_rematrixing','off'],['-stereo_rematrixing:a','false'],['-channel_coupling','0'],['-channel_coupling','1'],['-channel_coupling','auto'],
   ...Array.from({length:16},(_,b)=>['-channel_coupling','1','-cpl_start_band',String(b)]),['-cpl_start_band','auto'],['-cpl_start_band','3'],['-channel_coupling','1','-cpl_start_band','max'],
   ['-dialnorm','-1'],['-dialnorm','-20'],['-dialnorm:a','-5.5'],['-dialnorm:a:0','min'],['-dsur_mode','on'],['-dsur_mode','off'],['-dsur_mode','notindicated'],['-dsur_mode','1+1'],['-dsur_mode','-1'],
   // AC-3-only private options: the eac3 encoder class does not have them, so Native never parses or applies them.
   ['-center_mixlev','0.3'],['-surround_mixlev','0'],['-center_mixlev','abc'],['-surround_mixlev:a','5'],
  ];
  let compared=0;
  for(const [mask,rate,kbps] of [[3,48000,'192k'],[0x3f,44100,'448k'],[0x107,48000,'320k'],[0x103,32000,'224k'],[3,32000,'96k'],[0x603,48000,'1500k']] as const){
   const input=`/in-${mask}-${rate}.wav`;writeFileSync(join(root,input.slice(1)),wav('s16',popcount(mask),rate,9000,rate+mask,mask));
   for(const [index,variant] of variants.entries()){await same(root,ffmpeg,['-i',input,'-c:a','eac3','-b:a',kbps,...variant],`/opt-${mask}-${rate}-${index}.eac3`);compared++;}
  }
  expect(compared).toBe(6*variants.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('converts every WAV sample format like native before the encoder',async()=>{
 checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-eac3enc-formats-');
 try{
  let compared=0;
  for(const format of ['u8','s16','s24','s32','f32','f64'] as const)for(const [channels,mask] of [[1,0],[2,3],[6,0x60f]] as const){
   const input=`/in-${format}-${channels}.wav`;writeFileSync(join(root,input.slice(1)),wav(format,channels,48000,8000,channels*7+format.length,mask));
   await same(root,ffmpeg,['-i',input,'-c:a','eac3'],`/fmt-${format}-${channels}.eac3`);compared++;
  }
  expect(compared).toBe(18);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native raw E-AC-3, Matroska and MP4 files at every frame boundary and block count',async()=>{
 checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-eac3enc-containers-');
 try{
  let compared=0,refused=0;
  const outputs:[string,string[]][]=[['eac3',[]],['ec3',[]],['mka',['-bitexact']],['mkv',['-fflags','+bitexact']],['mp4',[]],['mp4',['-bitexact']]];
  // 192k/448k/96k use six blocks; 1500k (3 blocks at 48 kHz), 2500k (2 blocks at 48 kHz) and 4000k (1 block at 32 kHz) group
  // frames into six-block MP4 samples.
  for(const [mask,rate,kbps] of [[3,48000,'192k'],[0x3f,44100,'448k'],[4,32000,'96k'],[3,48000,'1500k'],[0xb,48000,'2500k'],[4,32000,'4000k']] as const)for(const samples of [1,255,256,257,511,512,767,768,1279,1280,1281,1535,1536,1537,3071,3072,3073,9216,20000]){
   const input=`/in-${mask}-${rate}-${samples}.wav`;writeFileSync(join(root,input.slice(1)),wav('s16',popcount(mask),rate,samples,samples+mask,mask));
   for(const [index,[extension,extra]] of outputs.entries()){
    const output=`/c-${mask}-${kbps}-${samples}-${index}.${extension}`,args=['-i',input,'-c:a','eac3','-b:a',kbps,...extra];
    if(extension==='mp4'&&!await mp4HasSamples(root,args,output)){
     // Native writes a moov without a track; the port refuses before creating the output.
     const result=await ffmpeg.exec(['-y',...args,output]);
     expect(result.exitCode,output).toBe(1);expect(result.diagnostics.at(-1)?.message,output).toContain('shorter than one six-block sample');
     expect(existsSync(join(root,output.slice(1))),output).toBe(false);refused++;continue;
    }
    await same(root,ffmpeg,args,output);compared++;
   }
  }
  expect({compared,refused}).toEqual({compared:632,refused:52});
  // The default audio codec of the eac3 muxer is eac3, and -f names the muxers.
  writeFileSync(join(root,'def.wav'),wav('s16',2,48000,5000,77,0));
  for(const [extra,output] of [[[],'/def.eac3'],[[],'/def.ec3'],[['-f','eac3'],'/def.bin'],[['-c:a','eac3','-bitexact','-f','matroska'],'/def.out'],[['-c:a','eac3','-f','mp4'],'/def.m'],[['-c:a','eac3','-map','0:a:0','-vn','-map_metadata','-1'],'/def2.eac3']] as const){
   await same(root,ffmpeg,['-i','/def.wav',...extra],output);compared++;
  }
  // A long 44.1 kHz stream alternates frame sizes to hold the average bit rate.
  writeFileSync(join(root,'long.wav'),wav('s16',2,44100,1536*300+77,5,3));
  for(const [kbps,output] of [['384k','/long.eac3'],['200001','/long.mp4'],['1234567','/long.mkv']] as const){await same(root,ffmpeg,['-i','/long.wav','-c:a','eac3','-b:a',kbps,'-bitexact'],output);compared++;}
  expect(compared).toBe(632+6+3);
  expect(readdirSync(root).some(name=>name.endsWith('.tmp'))).toBe(false);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('refuses option errors with native statuses and unported inputs, options and outputs before any output',async()=>{
 checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-eac3enc-refusals-');
 try{
  writeFileSync(join(root,'st.wav'),wav('s16',2,48000,4000,3,3));writeFileSync(join(root,'six.wav'),wav('s16',6,48000,4000,3,0x3f));
  const stereo=['-i','/st.wav'];
  // AVOption errors fail when the encoder opens and muxer codec mismatches when the header is written: Native exits with
  // the status and message below (leaving no or an empty file); the port writes nothing.
  const rows:[string,string[],string,number,string][]=[
   ['dialnorm-range',[...stereo,'-c:a','eac3','-dialnorm','0'],'eac3',222,"Value 0.000000 for parameter 'dialnorm' out of range [-31 - -1]"],
   ['dsur-text',[...stereo,'-c:a','eac3','-dsur_mode','foo'],'eac3',234,'Unable to parse "dsur_mode" option value "foo"'],
   ['rematrix-text',[...stereo,'-c:a','eac3','-stereo_rematrixing','maybe'],'eac3',234,'Unable to parse "stereo_rematrixing" option value "maybe" as boolean'],
   ['cpl-band-range',[...stereo,'-c:a','eac3','-cpl_start_band','16'],'eac3',222,"Value 16.000000 for parameter 'cpl_start_band' out of range [-1 - 15]"],
   ['coupling-range',[...stereo,'-c:a','eac3','-channel_coupling','2'],'eac3',222,"Value 2.000000 for parameter 'channel_coupling' out of range [-1 - 1]"],
   ['bitrate-negative',[...stereo,'-c:a','eac3','-b:a','-5'],'eac3',222,"Value -5.000000 for parameter 'b' out of range [0 - 9.22337e+18]"],
   ['bitrate-text',[...stereo,'-c:a','eac3','-b:a','abc'],'eac3',234,'Unable to parse "b" option value "abc"'],
   ['bitrate-low',[...stereo,'-c:a','eac3','-b:a','500'],'eac3',234,'invalid bit rate. must be 512 to 1024000 for this sample rate'],
   ['bitrate-high',['-i','/six.wav','-c:a','eac3','-b:a','7M'],'eac3',234,'invalid bit rate. must be 3008 to 6144000 for this sample rate'],
   ['eac3-in-ac3',[...stereo,'-c:a','eac3'],'ac3',234,'ac3 muxer supports only codec ac3 for type audio'],
   ['ac3-in-eac3',[...stereo,'-c:a','ac3'],'eac3',234,'eac3 muxer supports only codec eac3 for type audio'],
   ['ac3-fixed-in-eac3',[...stereo,'-c:a','ac3_fixed','-f','eac3'],'out',234,'eac3 muxer supports only codec eac3 for type audio'],
   ['bitrate-before-muxer',[...stereo,'-c:a','eac3','-b:a','100'],'ac3',234,'invalid bit rate. must be 512 to 1024000 for this sample rate'],
  ];
  for(const [label,args,extension,status,message] of rows){
   const output=`/${label}.${extension}`,nativeOut=join(root,`native-${label}.${extension}`);
   const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,args),nativeOut],{encoding:'utf8',timeout:30000});
   expect(run.status,`${label} ${run.stderr}`).toBe(status);expect(run.stderr,label).toContain(message);
   const result=await ffmpeg.exec(['-y',...args,output]);
   expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(status);
   expect(result.diagnostics.at(-1)?.message,label).toBe(message);
   expect(existsSync(join(root,output.slice(1))),label).toBe(false);expect(result.outputs).toEqual([]);
  }
  // Native accepts these (writing the metadata syntax, converting, remixing or other containers); the port refuses them.
  writeFileSync(join(root,'noext.wav'),wav('s16',6,48000,3000,5,0));writeFileSync(join(root,'odd.wav'),wav('s16',3,48000,3000,5,0x109));
  writeFileSync(join(root,'r22.wav'),wav('s16',2,22050,3000,5,3));writeFileSync(join(root,'short.wav'),wav('s16',2,48000,700,5,3));
  for(const [label,args] of [
   ['unmasked-6ch',['-i','/noext.wav','-c:a','eac3']],['remix-layout',['-i','/odd.wav','-c:a','eac3']],['rate-22050',['-i','/r22.wav','-c:a','eac3']],
   ['room-type',[...stereo,'-c:a','eac3','-room_type','large']],['mixing-level',[...stereo,'-c:a','eac3','-mixing_level','90']],['dmix-mode',['-i','/six.wav','-c:a','eac3','-dmix_mode','ltrt']],
   ['ltrt-cmixlev',['-i','/six.wav','-c:a','eac3','-ltrt_cmixlev','0.5']],['ad-conv',[...stereo,'-c:a','eac3','-ad_conv_type','hdcd']],['dheadphone',[...stereo,'-c:a','eac3','-dheadphone_mode','on']],
   ['dsurex',['-i','/six.wav','-c:a','eac3','-dsurex_mode','on']],['cutoff',[...stereo,'-c:a','eac3','-cutoff','8000']],['copyright',[...stereo,'-c:a','eac3','-copyright','1']],
   ['original',[...stereo,'-c:a','eac3','-original','0']],['per-frame',[...stereo,'-c:a','eac3','-per_frame_metadata','1']],['service-type',[...stereo,'-c:a','eac3','-audio_service_type','ke']],
   ['ar',[...stereo,'-c:a','eac3','-ar','44100']],['ac',[...stereo,'-c:a','eac3','-ac','1']],['frames',[...stereo,'-c:a','eac3','-frames:a','1']],
   ['mov',[...stereo,'-c:a','eac3','-f','mov']],['m4a',[...stereo,'-c:a','eac3','-f','ipod']],['ts',[...stereo,'-c:a','eac3','-f','mpegts']],['vob',[...stereo,'-c:a','eac3','-f','vob']],
   ['mka-random-uids',[...stereo,'-c:a','eac3','-f','matroska']],['mp4-no-sample',['-i','/short.wav','-c:a','eac3','-b:a','3M','-f','mp4']],
  ] as const){
   const result=await ffmpeg.exec(['-y',...args,`/${label}.out`]);
   expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(1);
   expect(result.diagnostics.at(-1)?.code,label).toBe('unsupported-command');
   expect(existsSync(join(root,`${label}.out`)),label).toBe(false);expect(result.outputs).toEqual([]);
  }
  // Native encodes until the failing frame and exits 234; the port's first pass finds it before creating the output.
  const failing=await both(root,ffmpeg,['-i','/six.wav','-c:a','eac3','-b:a','20k'],'/fail.eac3');
  expect(failing.native.status).toBe(234);expect(failing.result.exitCode).toBe(234);expect(existsSync(failing.actualPath)).toBe(false);
  expect(readdirSync(root).some(name=>name.endsWith('.tmp'))).toBe(false);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native whole files through the Node launcher',()=>{
 checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-eac3enc-launcher-'));
 try{
  writeFileSync(join(root,'in.wav'),wav('s16',6,48000,9000,9,0x3f));
  for(const [extra,output] of [[[],'/actual.eac3'],[['-c:a','eac3','-b:a','2M'],'/actual.eac3'],[['-c:a','eac3','-bitexact'],'/actual.mka'],[['-c:a','eac3'],'/actual.mp4']] as const){
   const args=['-i','/in.wav',...extra],nativeOut=output.replace('actual','native');
   const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,nativeOut])],{encoding:'utf8',timeout:30000});expect(run.status,run.stderr).toBe(0);
   const actual=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...args,output],{encoding:'utf8',timeout:60000});
   expect(actual.status,actual.stderr).toBe(0);
   expect(readFileSync(join(root,output.slice(1))).equals(readFileSync(join(root,nativeOut.slice(1))))).toBe(true);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('encodes like native through the codec API for planar frames of 6, 3, 2 and 1 blocks',()=>{
 checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-eac3enc-api-'));
 try{
  let compared=0;
  for(const [mask,rate,bitRate] of [[3,48000,0n],[3,44100,200000n],[0x3f,32000,0n],[0xb,48000,1500000n],[4,48000,2500000n],[0x3f,48000,5000000n]] as const){
   const encoder=new Ac3Encoder({arithmetic:'float',eac3:true,channelMask:mask,sampleRate:rate,bitRate}),frameSamples=encoder.plan.frameSamples;
   const channels=popcount(mask),frames=7,bytes=wav('s16',channels,rate,frameSamples*frames,rate+mask,mask);
   writeFileSync(join(root,'in.wav'),bytes);
   execFileSync(native,['-v','error','-y','-i',join(root,'in.wav'),'-c:a','eac3',...(bitRate?['-b:a',String(bitRate)]:[]),join(root,'out.eac3')]);
   const pcm=new DataView(bytes.buffer,68),chunks:Uint8Array[]=[];
   for(let frame=0;frame<frames;frame++){
    const planes=Array.from({length:channels},()=>new Float32Array(frameSamples));
    for(let i=0;i<frameSamples;i++)for(let c=0;c<channels;c++)planes[c]![i]=pcm.getInt16(((frame*frameSamples+i)*channels+c)*2,true)/32768;
    chunks.push(encoder.encodeFrame(planes).slice());
   }
   expect(Buffer.concat(chunks).equals(readFileSync(join(root,'out.eac3'))),`${mask} ${rate} ${bitRate}`).toBe(true);compared++;
  }
  expect(compared).toBe(6);
 }finally{rmSync(root,{recursive:true,force:true});}
});
