import {beforeAll,describe,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync,copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';

// ALAC encoder (alacenc.c), decoder (alac.c) and their MOV-family / Matroska / frame hash wiring against the pinned
// darwin-arm64 reference: every encoded file and every decoded output is compared byte for byte.
const native=resolve('.build/reference/ffmpeg'),fixtures=resolve('tests/fixtures/alac');
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const budget={maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:120000};
const MASKS=[4,3,7,0x107,0x37,0x3f,0x13f,0xff];

/** Deterministic test signals (xorshift noise, sweeps, square bursts, silence) as interleaved integer samples. */
function signal(kind:string,samples:number,channels:number,bits:16|24,seed:number):Int32Array{
 const out=new Int32Array(samples*channels),full=bits===16?32767:8388607;let state=seed>>>0||1;
 const noise=()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return ((state>>>0)/4294967296)*2-1;};
 for(let n=0;n<samples;n++)for(let c=0;c<channels;c++){
  let v:number;
  switch(kind){
   case 'silence':v=0;break;
   case 'noise':v=noise()*full;break;
   case 'quiet':v=noise()*full/4096;break;
   case 'square':v=((n>>(4+c))&1)?full:-full-1;break;
   case 'sparse':v=(n%1500)<40?noise()*full:0;break;
   default:{const phase=Math.floor(n/3000)%4;v=phase===0?0.6*full*Math.sin(n*(0.01+c*0.003)*(1+n/60000)):phase===1?noise()*full*0.3:phase===2?(((n>>5)&1)?0.8:-0.8)*full:noise()*full/512;}
  }
  out[n*channels+c]=Math.max(-full-1,Math.min(full,Math.round(v)));
 }
 return out;
}
/** RIFF WAVE with WAVE_FORMAT_PCM (<= 2 channels, no mask) or WAVE_FORMAT_EXTENSIBLE carrying `mask`. */
function wav(samples:Int32Array,channels:number,rate:number,bits:16|24|32,mask:number|null=null,extra:Uint8Array=new Uint8Array(0)):Uint8Array{
 const bytes=bits/8,data=samples.length*bytes,extensible=mask!==null,fmt=extensible?40:16,size=12+8+fmt+extra.length+8+data+(data&1);
 const out=new Uint8Array(size),view=new DataView(out.buffer);let at=0;
 const tag=(s:string)=>{for(const ch of s)out[at++]=ch.charCodeAt(0);};
 tag('RIFF');view.setUint32(at,size-8,true);at+=4;tag('WAVE');tag('fmt ');view.setUint32(at,fmt,true);at+=4;
 view.setUint16(at,extensible?0xfffe:1,true);view.setUint16(at+2,channels,true);view.setUint32(at+4,rate,true);view.setUint32(at+8,rate*channels*bytes,true);view.setUint16(at+12,channels*bytes,true);view.setUint16(at+14,bits,true);at+=16;
 if(extensible){view.setUint16(at,22,true);view.setUint16(at+2,bits,true);view.setUint32(at+4,mask,true);out.set([1,0,0,0,0,0,0x10,0,0x80,0,0,0xaa,0,0x38,0x9b,0x71],at+8);at+=24;}
 out.set(extra,at);at+=extra.length;
 tag('data');view.setUint32(at,data,true);at+=4;
 for(const s of samples){if(bytes===2)view.setInt16(at,s,true);else if(bytes===3){view.setUint8(at,s&255);view.setUint8(at+1,(s>>8)&255);view.setInt8(at+2,s>>16);}else view.setInt32(at,s,true);at+=bytes;}
 return out;
}
async function setup(prefix:string){
 const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});
 return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget})};
}
const nativeArgs=(root:string,args:readonly string[])=>args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value);
/** Runs Native (into native.<name>) and the port (into <name>) on the same argv and requires identical bytes. */
async function same(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string):Promise<Uint8Array>{
 const nativeOut=`/native.${output.slice(1)}`;
 const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,nativeOut])],{encoding:'utf8',timeout:60000});
 expect(run.status,`${output} ${run.stderr}`).toBe(0);
 const result=await ffmpeg.exec(['-y',...args,output]);
 expect(result.exitCode,`${output} ${JSON.stringify(result.diagnostics)}`).toBe(0);
 const actual=readFileSync(join(root,output.slice(1))),expected=readFileSync(join(root,nativeOut.slice(1)));
 expect(actual.equals(expected),`${output}: ${actual.length} vs native ${expected.length} bytes`).toBe(true);
 return actual;
}
/** Native refuses with `status`; the port refuses with the same exit code and creates no output file. */
async function refused(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string,status:number|null,message:RegExp){
 const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,`/native.${output.slice(1)}`])],{encoding:'utf8',timeout:60000});
 if(status!==null)expect(run.status,`${output} ${run.stderr}`).toBe(status);
 const result=await ffmpeg.exec(['-y',...args,output]);
 expect(result.exitCode,output).toBe(status??1);
 expect(JSON.stringify(result.diagnostics),output).toMatch(message);
 expect(existsSync(join(root,output.slice(1))),output).toBe(false);
}
beforeAll(()=>{
 expect(pinnedReference().ffmpeg).toBe(sha(readFileSync(native)));
 const encoders=execFileSync(native,['-v','error','-encoders'],{encoding:'utf8'}),decoders=execFileSync(native,['-v','error','-decoders'],{encoding:'utf8'});
 expect(encoders).toMatch(/A\.\.\.\.D alac\s/);expect(decoders).toMatch(/AF\.\.\.D alac\s/);
});

describe('ALAC encoding to m4a (ipod) and decoding back to WAV',()=>{
 it('matches native for s16 and s24 WAV input, mono and stereo, every compression level and signal shape',async()=>{
  const {root,ffmpeg}=await setup('edge-alac-enc-');
  try{
   let files=0,decodes=0;
   for(const bits of [16,24] as const)for(const channels of [1,2])for(const kind of ['mixed','noise','quiet','square','silence','sparse']){
    const input=`/in-${bits}-${channels}-${kind}.wav`;writeFileSync(join(root,input.slice(1)),wav(signal(kind,14000,channels,bits,bits*31+channels*7+kind.length),channels,44100,bits));
    for(const level of [null,'0','1','2']){
     const out=`/enc-${bits}-${channels}-${kind}-${level??'d'}.m4a`;
     await same(root,ffmpeg,['-i',input,'-c:a','alac',...(level===null?[]:['-compression_level',level])],out);files++;
     // Decode the native file with both: default pcm_s16le and (24-bit) pcm_s24le WAV.
     const encoded=`/native.${out.slice(1)}`;
     await same(root,ffmpeg,['-i',encoded],`/dec-${bits}-${channels}-${kind}-${level??'d'}.wav`);decodes++;
     if(bits===24){await same(root,ffmpeg,['-i',encoded,'-c:a','pcm_s24le'],`/dec24-${channels}-${kind}-${level??'d'}.wav`);decodes++;}
    }
   }
   expect({files,decodes}).toEqual({files:96,decodes:144});
  }finally{rmSync(root,{recursive:true,force:true});}
 },600000);
 it('matches native at frame-boundary lengths and sample rates, including the halved MP4-family entry rate',async()=>{
  const {root,ffmpeg}=await setup('edge-alac-len-');
  try{
   let compared=0;
   for(const samples of [1,2,5,7,31,4095,4096,4097,8192,12289])for(const bits of [16,24] as const){
    const input=`/len-${samples}-${bits}.wav`;writeFileSync(join(root,input.slice(1)),wav(signal('mixed',samples,2,bits,samples),2,48000,bits));
    await same(root,ffmpeg,['-i',input,'-c:a','alac'],`/len-${samples}-${bits}.m4a`);
    await same(root,ffmpeg,['-i',`/native.len-${samples}-${bits}.m4a`,'-f','framemd5'],`/len-${samples}-${bits}.md5`);compared+=2;
   }
   for(const rate of [8000,11025,22050,32000,88200,96000,192000]){
    const input=`/rate-${rate}.wav`;writeFileSync(join(root,input.slice(1)),wav(signal('mixed',9000,2,16,rate),2,rate,16));
    for(const ext of ['m4a','mp4'])await same(root,ffmpeg,['-i',input,'-c:a','alac'],`/rate-${rate}.${ext}`);
    await same(root,ffmpeg,['-i',`/native.rate-${rate}.m4a`],`/rate-${rate}.wav`);compared+=3;
   }
   expect(compared).toBe(20*2+7*3);
  }finally{rmSync(root,{recursive:true,force:true});}
 },600000);
 it('matches native for every min/max prediction order pair bound and option spelling',async()=>{
  const {root,ffmpeg}=await setup('edge-alac-order-');
  try{
   let compared=0;
   const input='/order.wav';writeFileSync(join(root,'order.wav'),wav(signal('mixed',9000,2,16,77),2,44100,16));
   const input24='/order24.wav';writeFileSync(join(root,'order24.wav'),wav(signal('mixed',9000,1,24,78),1,44100,24));
   for(const [min,max] of [[1,1],[1,2],[2,8],[4,6],[1,8],[8,9],[6,16],[1,30],[12,30],[30,30],[9,17],[3,24]]){
    for(const source of [input,input24]){await same(root,ffmpeg,['-i',source,'-c:a','alac','-min_prediction_order',String(min),'-max_prediction_order',String(max)],`/order-${min}-${max}-${source.slice(1,-4)}.m4a`);compared++;}
   }
   for(const [name,value] of [['-compression_level','1.5'],['-compression_level','5'],['-compression_level','-3'],['-compression_level','max'],['-compression_level','min'],['-compression_level','1+0.4'],['-compression_level:a','0'],['-max_prediction_order:a','8'],['-min_prediction_order','default'],['-max_prediction_order','max']] as const){
    await same(root,ffmpeg,['-i',input,'-c:a','alac',name,value],`/spell-${compared}.m4a`);compared++;
   }
   expect(compared).toBe(24+10);
  }finally{rmSync(root,{recursive:true,force:true});}
 },600000);
});

describe('ALAC frames that overflow the packet buffer',()=>{
 it('matches native where put_bits holds tiny multichannel frames and refuses where native aborts (SIGABRT)',async()=>{
  const {root,ffmpeg}=await setup('edge-alac-tiny-');
  try{
   const counts={same:0,aborted:0};
   for(let channels=2;channels<=8;channels++)for(const samples of [1,2,3,5,8])for(const bits of [16,24] as const){
    const input=`/tiny-${channels}-${samples}-${bits}.wav`;writeFileSync(join(root,input.slice(1)),wav(signal('noise',samples,channels,bits,channels*samples+bits),channels,44100,bits,channels>2?MASKS[channels-1]!:null));
    for(const level of ['1','2']){
     const output=`/tiny-${channels}-${samples}-${bits}-${level}.m4a`,args=['-i',input,'-c:a','alac','-compression_level',level];
     const run=spawnSync(native,['-v','quiet','-nostdin','-y',...nativeArgs(root,[...args,`/native.${output.slice(1)}`])],{encoding:'utf8',timeout:60000});
     if(run.status===0){await same(root,ffmpeg,args,output);counts.same++;continue;}
     expect(run.signal??run.status,output).toSatisfy((value:unknown)=>value==='SIGABRT'||value===134);
     const result=await ffmpeg.exec(['-y',...args,output]);
     expect(result.exitCode,output).toBe(1);expect(JSON.stringify(result.diagnostics),output).toMatch(/native aborts/);expect(existsSync(join(root,output.slice(1))),output).toBe(false);
     counts.aborted++;
    }
   }
   expect(counts.same+counts.aborted).toBe(7*5*2*2);expect(counts.aborted).toBeGreaterThan(0);expect(counts.same).toBeGreaterThan(0);
  }finally{rmSync(root,{recursive:true,force:true});}
 },600000);
});

describe('ALAC in the MOV family, Matroska and frame hash outputs',()=>{
 it('matches native mp4, mov, ipod, matroska, framecrc and framemd5 bytes with and without bitexact flags',async()=>{
  const {root,ffmpeg}=await setup('edge-alac-mux-');
  try{
   let compared=0;
   for(const [bits,channels] of [[16,2],[24,2],[16,1],[24,1]] as const){
    const input=`/mux-${bits}-${channels}.wav`;writeFileSync(join(root,input.slice(1)),wav(signal('mixed',20000,channels,bits,bits+channels),channels,44100,bits));
    for(const flags of [[],['-fflags','+bitexact'],['-bitexact']]){
     const tag=`${bits}-${channels}-${flags.length?flags[0]!.slice(1):'plain'}`;
     for(const ext of ['m4a','m4b','mp4','mov']){await same(root,ffmpeg,['-i',input,'-c:a','alac',...flags],`/mux-${tag}.${ext}`);compared++;}
     for(const format of ['ipod','mp4','mov']){await same(root,ffmpeg,['-i',input,'-c:a','alac',...flags,'-f',format],`/mux-${tag}-${format}.bin`);compared++;}
     for(const format of ['framecrc','framemd5']){await same(root,ffmpeg,['-i',input,'-c:a','alac',...flags,'-f',format],`/mux-${tag}.${format}`);compared++;}
     if(flags.length){await same(root,ffmpeg,['-i',input,'-c:a','alac',...flags],`/mux-${tag}.mkv`);await same(root,ffmpeg,['-i',input,'-c:a','alac',...flags,'-f','matroska'],`/mux-${tag}-mkv.bin`);compared+=2;}
     for(const level of ['0','1']){await same(root,ffmpeg,['-i',input,'-c:a','alac','-compression_level',level,...flags],`/mux-${tag}-l${level}.mov`);compared++;}
    }
   }
   expect(compared).toBe(4*(3*(4+3+2+2)+2*2));
  }finally{rmSync(root,{recursive:true,force:true});}
 },600000);
 it('matches native for three to eight channels in the ALAC layouts (m4a, mp4, mkv) and decodes them back',async()=>{
  const {root,ffmpeg}=await setup('edge-alac-multi-');
  try{
   let compared=0;
   for(let channels=1;channels<=8;channels++)for(const bits of [16,24] as const){
    const input=`/multi-${channels}-${bits}.wav`;writeFileSync(join(root,input.slice(1)),wav(signal('mixed',10000,channels,bits,channels*bits),channels,48000,bits,channels>2||channels===1&&bits===24?MASKS[channels-1]!:null));
    for(const ext of ['m4a','mp4']){await same(root,ffmpeg,['-i',input,'-c:a','alac'],`/multi-${channels}-${bits}.${ext}`);compared++;}
    await same(root,ffmpeg,['-i',input,'-c:a','alac','-fflags','+bitexact'],`/multi-${channels}-${bits}.mkv`);
    await same(root,ffmpeg,['-i',input,'-c:a','alac','-f','framemd5'],`/multi-${channels}-${bits}.md5`);
    await same(root,ffmpeg,['-i',`/native.multi-${channels}-${bits}.m4a`],`/multi-${channels}-${bits}-m4a.wav`);
    await same(root,ffmpeg,['-i',`/native.multi-${channels}-${bits}.mkv`,'-c:a',bits===16?'pcm_s16le':'pcm_s24le'],`/multi-${channels}-${bits}-mkv.wav`);
    await same(root,ffmpeg,['-i',`/native.multi-${channels}-${bits}.mp4`,'-f','framecrc'],`/multi-${channels}-${bits}-dec.crc`);
    compared+=5;
   }
   expect(compared).toBe(8*2*7);
  }finally{rmSync(root,{recursive:true,force:true});}
 },600000);
});

describe('ALAC decoding of independently encoded files',()=>{
 const manifest=JSON.parse(readFileSync(join(fixtures,'manifest.json'),'utf8')) as {files:Record<string,{bytes:number;sha256:string}>};
 it('decodes the Apple (afconvert) fixtures like native to WAV, raw PCM, AIFF, AU, framecrc and framemd5',async()=>{
  const {root,ffmpeg}=await setup('edge-alac-apple-');
  try{
   let compared=0;
   for(const [name,entry] of Object.entries(manifest.files)){
    const bytes=readFileSync(join(fixtures,name));expect({bytes:bytes.length,sha256:sha(bytes)},name).toEqual(entry);
    copyFileSync(join(fixtures,name),join(root,name));
    const base=name.replace(/\.[^.]+$/,'');
    for(const [args,out] of [[['-map_metadata','-1'],'.wav'],[['-map_metadata','-1','-c:a','pcm_s24le'],'-24.wav'],[['-f','s16le'],'.raw'],[['-f','framecrc'],'.crc'],[['-f','framemd5'],'.md5'],[['-map_metadata','-1','-f','au'],'.au']] as const){
     await same(root,ffmpeg,['-i',`/${name}`,...args],`/${base}${out}`);compared++;
    }
    if(!name.includes('51')){await same(root,ffmpeg,['-i',`/${name}`,'-map_metadata','-1'],`/${base}.aiff`);compared++;}
   }
   expect(compared).toBeGreaterThanOrEqual(Object.keys(manifest.files).length*6);
  }finally{rmSync(root,{recursive:true,force:true});}
 },300000);
 it('decodes declared -f mov/mp4/m4a/matroska inputs and -frames:a like native',async()=>{
  const {root,ffmpeg}=await setup('edge-alac-declared-');
  try{
   writeFileSync(join(root,'src.wav'),wav(signal('mixed',30000,2,24,5),2,44100,24));
   execFileSync(native,['-v','error','-y','-i',join(root,'src.wav'),'-c:a','alac',join(root,'src.m4a')]);
   execFileSync(native,['-v','error','-y','-i',join(root,'src.wav'),'-c:a','alac','-fflags','+bitexact',join(root,'src.mkv')]);
   execFileSync(native,['-v','error','-y','-i',join(root,'src.wav'),'-c:a','alac',join(root,'src.mov')]);
   for(const format of ['mov','mp4','m4a'])await same(root,ffmpeg,['-f',format,'-i','/src.m4a','-f','framemd5'],`/declared-${format}.md5`);
   await same(root,ffmpeg,['-f','matroska','-i','/src.mkv','-c:a','pcm_s24le'],'/declared-mkv.wav');
   await same(root,ffmpeg,['-i','/src.mov','-c:a','pcm_s24le'],'/mov24.wav');
   await same(root,ffmpeg,['-i','/src.m4a','-frames:a','3','-f','framecrc'],'/frames.crc');
   await same(root,ffmpeg,['-i','/src.mkv','-f','s24le'],'/mkv.raw');
  }finally{rmSync(root,{recursive:true,force:true});}
 },300000);
});

describe('ALAC refusals',()=>{
 it('refuses unsupported inputs, options and outputs before any output exists, with native exit codes where native fails',async()=>{
  const {root,ffmpeg}=await setup('edge-alac-refuse-');
  try{
   const samples=signal('mixed',5000,2,16,9);
   writeFileSync(join(root,'s16.wav'),wav(samples,2,44100,16));
   writeFileSync(join(root,'s32.wav'),wav(Int32Array.from(samples,v=>v*65536),2,44100,32));
   writeFileSync(join(root,'three.wav'),wav(signal('mixed',5000,3,16,3),3,44100,16));
   writeFileSync(join(root,'three-21.wav'),wav(signal('mixed',5000,3,16,3),3,44100,16,0xb));
   const info=new Uint8Array([0x4c,0x49,0x53,0x54,18,0,0,0,0x49,0x4e,0x46,0x4f,0x49,0x4e,0x41,0x4d,6,0,0,0,0x54,0x69,0x74,0x6c,0x65,0]);
   writeFileSync(join(root,'tagged.wav'),wav(samples,2,44100,16,null,info));
   // Native failures: exit codes and no Edge output.
   await refused(root,ffmpeg,['-i','/s16.wav','-c:a','alac','-min_prediction_order','8','-max_prediction_order','7'],'/minmax.m4a',234,/invalid prediction orders: min=8 max=7/);
   await refused(root,ffmpeg,['-i','/s16.wav','-c:a','alac','-max_prediction_order','31'],'/order31.m4a',222,/Value 31\.000000 for parameter 'max_prediction_order' out of range \[1 - 30\]/);
   await refused(root,ffmpeg,['-i','/s16.wav','-c:a','alac','-min_prediction_order','0'],'/order0.m4a',222,/out of range \[1 - 30\]/);
   await refused(root,ffmpeg,['-i','/s16.wav','-c:a','alac','-compression_level','abc'],'/abc.m4a',234,/Unable to parse \\"compression_level\\" option value \\"abc\\"/);
   await refused(root,ffmpeg,['-i','/s16.wav','-c:a','alac','-compression_level','3000000000'],'/big.m4a',222,/out of range \[-2\.14748e\+09 - 2\.14748e\+09\]/);
   await refused(root,ffmpeg,['-i','/s16.wav','-c:a','alac'],'/out.3gp',234,/Could not find tag for codec alac/);
   await refused(root,ffmpeg,['-i','/s16.wav','-c:a','alac','-f','3g2'],'/out.bin',234,/Could not find tag for codec alac/);
   // Encoder options and alac_encode_init fail before the 3gp/3g2/psp muxer's missing tag (avformat_write_header).
   await refused(root,ffmpeg,['-i','/s16.wav','-c:a','alac','-max_prediction_order','31'],'/order31.3gp',222,/Value 31\.000000 for parameter 'max_prediction_order' out of range \[1 - 30\]/);
   await refused(root,ffmpeg,['-i','/s16.wav','-c:a','alac','-compression_level','3000000000','-f','psp'],'/big.psp.bin',222,/out of range \[-2\.14748e\+09 - 2\.14748e\+09\]/);
   await refused(root,ffmpeg,['-i','/s16.wav','-c:a','alac','-compression_level','abc','-f','3g2'],'/abc.3g2',234,/Unable to parse \\"compression_level\\" option value \\"abc\\"/);
   await refused(root,ffmpeg,['-i','/s16.wav','-c:a','alac','-min_prediction_order','8','-max_prediction_order','7'],'/minmax.3gp',234,/invalid prediction orders: min=8 max=7/);
   // Scoped refusals (Native succeeds or converts): clear errors, no output.
   for(const [args,out,message] of [
    [['-i','/s32.wav','-c:a','alac'],'/s32.m4a',/32-bit PCM is not implemented/],
    [['-i','/three.wav','-c:a','alac'],'/three.m4a',/requires the 3\.0 channel layout/],
    [['-i','/three-21.wav','-c:a','alac'],'/three21.m4a',/requires the 3\.0 channel layout/],
    [['-i','/tagged.wav','-c:a','alac'],'/tagged.m4a',/WAV input metadata/],
    [['-i','/s16.wav','-c:a','alac'],'/nobitexact.mkv',/requires -bitexact/],
    // CAF output of the encoder is implemented and compared with Native in tests/differential/caf.test.ts.
    [['-i','/s16.wav','-c:a','alac','-b:a','256k'],'/b.m4a',/bit_rate option/],
    [['-i','/s16.wav','-c:a','alac','-ar','22050'],'/ar.m4a',/-ar with the ALAC encoder/],
    [['-i','/s16.wav','-c:a','alac','-sample_fmt','s32p'],'/fmt.m4a',/Unsupported option: -sample_fmt|-sample_fmt with the ALAC encoder/],
    [['-i','/s16.wav','-c:a','alac','-af','volume=0.5'],'/af.m4a',/Audio filters before ALAC encoding/],
    [['-i','/s16.wav','-c:a','alac','-f','wav'],'/alac.wav',/ALAC output to the wav muxer is not implemented/],
    [['-i','/s16.wav','-c:a','alac','-movflags','+faststart'],'/fast.m4a',/Unsupported option: -movflags|-movflags is not implemented/],
    [['-f','s16le','-i','/s16.wav','-c:a','alac'],'/raw.m4a',/WAV input only/],
    [['-i','/native.minmax.m4a','-c:a','alac'],'/again.m4a',/WAV \(pcm_s16le, pcm_s24le\) input only|Invalid|moov/]
   ] as const){
    const result=await ffmpeg.exec(['-y',...args,out]);
    expect(result.exitCode,out).toBe(1);expect(JSON.stringify(result.diagnostics),out).toMatch(message);expect(existsSync(join(root,out.slice(1))),out).toBe(false);
   }
   // QuickTime v1 ALAC entries are read by the decode route only: Native copies ALAC MOV into MP4 by rewriting the entry
   // (v0 alac + btrt), which the generic MP4 stream copy cannot do, so it refuses instead of writing a wave/chan entry.
   const movSource=spawnSync(native,['-v','error','-nostdin','-y','-i',join(root,'s16.wav'),'-c:a','alac',join(root,'native.src.mov')],{encoding:'utf8',timeout:60000});
   expect(movSource.status,movSource.stderr).toBe(0);
   const nativeCopy=spawnSync(native,['-v','error','-nostdin','-y','-i',join(root,'native.src.mov'),'-c','copy',join(root,'native.copy.mp4')],{encoding:'utf8',timeout:60000});
   expect(nativeCopy.status,nativeCopy.stderr).toBe(0);
   const nativeEntry=readFileSync(join(root,'native.copy.mp4'));
   expect(nativeEntry.includes(Buffer.from('btrt'))&&!nativeEntry.includes(Buffer.from('wave'))).toBe(true);
   for(const copyArgs of [['-c','copy'],['-c:a','copy'],['-f','mp4','-c','copy']] as const){
    const copy=await ffmpeg.exec(['-y','-i','/native.src.mov',...copyArgs,'/copy.mp4']);
    expect(copy.exitCode,copyArgs.join(' ')).toBe(1);expect(JSON.stringify(copy.diagnostics)).toMatch(/Versioned MP4 audio sample entries are not implemented/);expect(existsSync(join(root,'copy.mp4'))).toBe(false);
   }
   await same(root,ffmpeg,['-i','/native.src.mov'],'/src-decoded.wav');
   rmSync(join(root,'src-decoded.wav'));
   // MOV needs SoundDescription v2 above two channels.
   writeFileSync(join(root,'three30.wav'),wav(signal('mixed',5000,3,16,3),3,44100,16,7));
   const mov=await ffmpeg.exec(['-y','-i','/three30.wav','-c:a','alac','/three.mov']);
   expect(mov.exitCode).toBe(1);expect(JSON.stringify(mov.diagnostics)).toMatch(/SoundDescription version 2/);expect(existsSync(join(root,'three.mov'))).toBe(false);
   expect(readdirSync(root).filter(name=>!name.startsWith('native.')&&!name.endsWith('.wav'))).toEqual([]);
  }finally{rmSync(root,{recursive:true,force:true});}
 },300000);
});

describe('ALAC through the Node launcher',()=>{
 it('encodes and decodes whole files like native through tools/cli/run.mjs',()=>{
  const root=mkdtempSync(join(tmpdir(),'edge-alac-launcher-'));
  try{
   writeFileSync(join(root,'in.wav'),wav(signal('mixed',9000,2,24,41),2,44100,24));
   for(const [args,output] of [[['-i','/in.wav','-c:a','alac'],'/cli.m4a'],[['-i','/in.wav','-c:a','alac','-compression_level','1'],'/cli.mov'],[['-i','/in.wav','-c:a','alac','-fflags','+bitexact'],'/cli.mkv'],[['-i','/native.cli.m4a','-c:a','pcm_s24le'],'/cli.wav']] as const){
    const expected=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,`/native.${output.slice(1)}`])],{encoding:'utf8',timeout:60000});
    expect(expected.status,expected.stderr).toBe(0);
    const actual=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...args,output],{encoding:'utf8',timeout:60000});
    expect(actual.status,actual.stdout+actual.stderr).toBe(0);
    expect(readFileSync(join(root,output.slice(1))).equals(readFileSync(join(root,`native.${output.slice(1)}`))),output).toBe(true);
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 },120000);
});
