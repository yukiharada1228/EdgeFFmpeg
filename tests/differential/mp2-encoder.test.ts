import {beforeAll,expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {createMp2Encoder,mp2EncoderTables,planMp2Encoder} from '@edge-ffmpeg/avcodec';
import {pinnedReference} from '../helpers/reference-identity.js';
const native=resolve('.build/reference/ffmpeg');
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const budget={maxResidentBytes:1<<22,maxBufferBytes:4096,maxPendingPackets:2,maxCpuTimeMs:20000};
const rates=[44100,48000,32000,22050,24000,16000] as const;
const kbps={mpeg1:[32,48,56,64,80,96,112,128,160,192,224,256,320,384],lsf:[8,16,24,32,40,48,56,64,80,96,112,128,144,160]};
function checkReference(){
  const lock=JSON.parse(readFileSync('compat/upstream.lock.json','utf8')) as {commit:string},metadata=JSON.parse(readFileSync('.build/reference/build-metadata.json','utf8')) as {commit:string};expect(metadata.commit).toBe(lock.commit);
  const encoders=execFileSync(native,['-v','error','-encoders'],{encoding:'utf8'});
  expect(encoders).toMatch(/A\.\.\.\.D mp2\s/);expect(encoders).toMatch(/A\.\.\.\.D mp2fixed\s/);
}
/** Sine sweeps, white noise, full-scale square bursts, near-silence and exact silence: every scale factor and transmission pattern. */
function synth(samples:number,channels:number,seed:number):Uint8Array{
  const bytes=new Uint8Array(samples*channels*2),view=new DataView(bytes.buffer);let state=seed>>>0||1;
  for(let n=0;n<samples;n++)for(let c=0;c<channels;c++){
    state=(Math.imul(state,1664525)+1013904223)>>>0;
    const phase=Math.floor(n/2500)%5,noise=(state>>>16)-32768;
    const value=phase===0?Math.round(14000*Math.sin(n*(0.01+c*0.004)*(1+n/40000))):phase===1?noise:phase===2?((n>>4)&1?32767:-32768):phase===3?Math.round(noise/2048):0;
    view.setInt16((n*channels+c)*2,value,true);
  }
  return bytes;
}
async function setup(prefix:string){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:4096,maxWriteBytes:4096});
  // Decoding MPEG audio and filters that reframe hold whole frames: the wider profile.
  const wide=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
  return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget}),wide:new FFmpeg({filesystem:wide,backend:createMediaBackend(),budget:{...budget,maxResidentBytes:1<<25,maxBufferBytes:65536}})};
}
const nativeArgs=(root:string,args:readonly string[])=>args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value);
/** Runs native (into native.<name>) and the port (into <name>) on the same argv. */
async function both(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string){
  const nativeOut=`/native.${output.slice(1)}`;
  const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,nativeOut])],{encoding:'utf8',timeout:30000});
  const result=await ffmpeg.exec(['-y',...args,output]);
  return {native:run,result,nativePath:join(root,nativeOut.slice(1)),actualPath:join(root,output.slice(1))};
}
async function same(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string):Promise<void>{
  const {native:run,result,nativePath,actualPath}=await both(root,ffmpeg,args,output);
  expect(run.status,`${output} ${run.stderr}`).toBe(0);
  expect(result.exitCode,`${output} ${JSON.stringify(result.diagnostics)}`).toBe(0);
  expect(readFileSync(actualPath).equals(readFileSync(nativePath)),output).toBe(true);
}
beforeAll(()=>{
  execFileSync(process.execPath,['tools/differential-runner/build-oracle.mjs','mp2-encoder'],{timeout:120000,maxBuffer:1<<22,stdio:['ignore','ignore','ignore']});
  const provenance=JSON.parse(readFileSync('.build/oracles/mp2-encoder/provenance.json','utf8'));
  expect(sha(readFileSync('.build/oracles/mp2-encoder/native'))).toBe(provenance.binarySha256);
  expect(provenance.reference.artifacts.ffmpeg).toBe(pinnedReference().ffmpeg);
  expect(sha(readFileSync('tools/differential-runner/mp2/encoder-oracle.c'))).toBe(provenance.sourceSha256);
  expect(provenance.includedSource).toBe('libavcodec/mpegaudioenc.c');
},240000);
it('matches mpa_encode_init compiled from the pinned source: every plan, status and table',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-mp2enc-init-'));
  try{
    const out=join(directory,'init.bin');execFileSync(resolve('.build/oracles/mp2-encoder/native'),['init',out],{timeout:30000});
    const bin=readFileSync(out),view=new DataView(bin.buffer,bin.byteOffset,bin.byteLength);let at=0,plans=0,refusals=0;
    const i32=()=>{const v=view.getInt32(at,true);at+=4;return v;},i64=()=>{const v=view.getBigInt64(at,true);at+=8;return v;};
    const bitrates=[0n,1n,999n,8000n,16000n,24000n,32000n,40000n,48000n,56000n,64000n,80000n,96000n,112000n,128000n,144000n,160000n,160999n,176000n,192000n,224000n,256000n,288000n,320000n,352000n,384000n,416000n,448000n,200000n,4294967296n+64000n,4294967296n*3n+192500n,2147483647n,2147483648n+128000n];
    for(const fixed of [false,true])for(const channels of [1,2])for(const sampleRate of rates)for(const bitRate of bitrates){
      const label=`${fixed?'mp2fixed':'mp2'} ${channels}ch ${sampleRate} ${bitRate}`;
      const status=i32(),avctxBitRate=i64(),frameSize=i32(),initialPadding=i32(),lsf=i32(),freqIndex=i32(),bitrateIndex=i32(),frameBits=i32(),frameFracIncr=i32(),sblimit=i32(),table=i32();
      expect(frameSize,label).toBe(1152);expect(initialPadding,label).toBe(481);
      let plan;
      try{plan=planMp2Encoder({sampleRate,channels,bitRate});}
      catch(error){expect(status,label).toBe(-22);expect(avctxBitRate,label).toBe(bitRate);expect(String(error),label).toMatch(/bitrate -?\d+ is not allowed in mp2/);refusals++;continue;}
      expect(status,label).toBe(0);
      expect({bitRate:plan.bitRate,lsf:plan.lsf,freqIndex:plan.freqIndex,bitrateIndex:plan.bitrateIndex,frameBits:plan.frameBits,frameFracIncr:plan.frameFracIncr,sblimit:plan.sblimit,table:plan.table},label)
        .toEqual({bitRate:avctxBitRate,lsf,freqIndex,bitrateIndex,frameBits,frameFracIncr,sblimit,table});
      plans++;
    }
    const tables=mp2EncoderTables();
    const take=(bytes:number)=>{const copy=new Uint8Array(bytes);copy.set(bin.subarray(at,at+bytes));at+=bytes;return copy;};
    expect(new Int16Array(take(1024).buffer)).toEqual(tables.filterBank);
    expect(new Int32Array(take(256).buffer)).toEqual(tables.scaleFactorTable);
    expect(new Uint8Array(take(128))).toEqual(tables.scaleDiffTable);
    expect(new Uint16Array(take(34).buffer)).toEqual(tables.totalQuantBits);
    expect(new Int8Array(take(64).buffer)).toEqual(tables.scaleFactorShift);
    expect(new Uint16Array(take(128).buffer)).toEqual(tables.scaleFactorMult);
    // Bit patterns: scale_factor_inv_table holds libm exp2 results rounded to binary32.
    expect(new Uint32Array(take(256).buffer)).toEqual(new Uint32Array(tables.scaleFactorInv.buffer.slice(0)));
    expect(at).toBe(bin.length);
    expect({plans,refusals}).toEqual({plans:420,refusals:372});
  }finally{rmSync(directory,{recursive:true,force:true});}
});
it('matches native raw mp2 bytes for both encoders at every rate, channel count and Layer II bit rate',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-mp2-raw-');
  try{
    let compared=0;
    for(const channels of [1,2])for(const rate of rates){
      const input=`in-${channels}-${rate}.raw`;writeFileSync(join(root,input),synth(14000,channels,rate+channels));
      for(const encoder of ['mp2','mp2fixed'])for(const bitRate of [null,...(rate>=32000?kbps.mpeg1:kbps.lsf)]){
        const args=['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',`/${input}`,'-c:a',encoder,...(bitRate===null?[]:['-b:a',`${bitRate}k`])];
        await same(root,ffmpeg,args,`/out-${encoder}-${channels}-${rate}-${bitRate??'d'}.mp2`);compared++;
      }
    }
    expect(compared).toBe(2*6*2*15);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native for every frame-boundary length, the default muxer codec and each output extension',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-mp2-length-');
  try{
    let compared=0;
    for(const samples of [0,1,480,670,671,672,1151,1152,1153,2303,2304,3456+671,11111]){
      const input=`in-${samples}.raw`;writeFileSync(join(root,input),synth(samples,2,samples+3));
      for(const [encoder,ext] of [[null,'mp2'],['mp2fixed','m2a'],['mp2','mpa']] as const){
        await same(root,ffmpeg,['-f','s16le','-ar','48000','-ac','2','-i',`/${input}`,...(encoder?['-c:a',encoder]:[]),'-b:a','128k'],`/len-${samples}-${encoder??'d'}.${ext}`);compared++;
      }
      // -f mp2 on an unrelated extension.
      await same(root,ffmpeg,['-f','s16le','-ar','48000','-ac','2','-i',`/${input}`,'-f','mp2'],`/len-${samples}.bin`);compared++;
    }
    expect(compared).toBe(13*4);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native framecrc, framemd5, framehash, hash muxers and null including the padded last packet',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-mp2-hash-');
  try{
    let compared=0;
    const muxers:readonly (readonly string[])[]=[['framecrc'],['framemd5'],['framehash'],['framehash','-hash','sha160'],['md5'],['hash'],['crc'],['streamhash'],['framemd5','-hash','crc32']];
    for(const [channels,samples,encoder,rate] of [[1,0,'mp2',32000],[1,1,'mp2',32000],[2,100,'mp2fixed',44100],[2,670,'mp2',22050],[1,671,'mp2fixed',16000],[2,5000,'mp2',48000],[2,4608,'mp2fixed',24000]] as const){
      const input=`in-${channels}-${samples}.raw`;writeFileSync(join(root,input),synth(samples,channels,samples+7));
      for(const muxer of muxers)for(const bitexact of [false,true]){
        const name=`/${muxer.join('-')}-${channels}-${samples}-${bitexact?'b':'n'}.txt`;
        await same(root,ffmpeg,['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',`/${input}`,'-c:a',encoder,...(bitexact?['-bitexact']:[]),'-f',...muxer],name);compared++;
      }
      const result=await ffmpeg.exec(['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',`/${input}`,'-c:a',encoder,'-f','null','/null-output']);
      expect(result.exitCode).toBe(0);expect(result.outputs).toEqual([]);expect(existsSync(join(root,'null-output'))).toBe(false);
    }
    expect(compared).toBe(7*9*2);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native WAV (WAVE_FORMAT_MPEG, MPEG1WAVEFORMAT, fact) with and without -bitexact and for odd bit rates',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-mp2-wav-');
  try{
    let compared=0;
    for(const [channels,rate,samples] of [[1,16000,0],[2,44100,1],[2,48000,7000],[1,32000,3456],[2,22050,10000],[1,24000,1153]] as const){
      const input=`in-${channels}-${rate}-${samples}.raw`;writeFileSync(join(root,input),synth(samples,channels,rate+samples));
      const lsf=rate<32000;
      for(const [encoder,bitRate] of [['mp2',null],['mp2fixed',null],['mp2',lsf?'64000.5':'160000.6'],['mp2fixed',lsf?'8k':'32k'],['mp2',lsf?'4294967296+24000':'4294967296+64000']] as const)for(const bitexact of [false,true]){
        await same(root,ffmpeg,['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',`/${input}`,'-c:a',encoder,...(bitRate?['-b:a',bitRate]:[]),...(bitexact?['-bitexact']:[])],`/out-${channels}-${rate}-${samples}-${encoder}-${bitRate??'d'}-${bitexact}.wav`);compared++;
      }
    }
    expect(compared).toBe(6*5*2);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native -b:a, -b:a:0, -b:0 and -ab spellings, expressions, suffixes and the int conversion of avctx->bit_rate',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-mp2-bitrate-');
  try{
    writeFileSync(join(root,'in.raw'),synth(6000,2,77));
    const raw=['-f','s16le','-ar','44100','-ac','2','-i','/in.raw'];
    let compared=0;
    for(const [name,value] of [['-b:a','192k'],['-b:a','192000'],['-b:a:0','96k'],['-b:0','256000'],['-ab','128k'],['-b:a','0'],['-b:a','min'],['-b:a','none'],['-b:a','0.192M'],['-b:a','64Ki-1536'],['-b:a','8KiB-1536'],['-b:a','1.6e5'],['-b:a','320999.4'],['-b:a','8589934592+224000'],['-b:a','56k+499']] as const){
      await same(root,ffmpeg,[...raw,'-c:a','mp2',name,value],`/rate-${compared}.mp2`);compared++;
    }
    // The last option occurrence wins, as av_dict_set replaces the entry.
    await same(root,ffmpeg,[...raw,'-c:a','mp2fixed','-b:a','32k','-ab','112k'],'/last.mp2');compared++;
    expect(compared).toBe(16);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native after sample-format, layout and rate conversion, time selection and filtering',async()=>{
  checkReference();const {root,ffmpeg,wide}=await setup('edgeffmpeg-mp2-convert-');
  try{
    writeFileSync(join(root,'in.raw'),synth(12000,2,11));
    for(const codec of ['pcm_u8','pcm_s24le','pcm_s32be','pcm_f32le','pcm_f64be','pcm_alaw','pcm_mulaw','pcm_s16be'])execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a',codec,'-f',codec==='pcm_alaw'?'alaw':codec==='pcm_mulaw'?'mulaw':codec.slice(4),join(root,`in.${codec}`)]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a','pcm_s24le',join(root,'in24.wav')]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a','pcm_s16be',join(root,'in.aiff')]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','1','-i',join(root,'in.raw'),'-bitexact',join(root,'mono.wav')]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','8000','-ac','1','-i',join(root,'in.raw'),'-bitexact',join(root,'low.wav')]);
    const raw=['-f','s16le','-ar','44100','-ac','2','-i','/in.raw'];
    const profiles:{readonly label:string;readonly args:readonly string[];readonly wide?:boolean}[]=[
      ...(['pcm_u8','pcm_s24le','pcm_s32be','pcm_alaw','pcm_mulaw','pcm_s16be'] as const).map(codec=>({label:codec,args:['-f',codec==='pcm_alaw'?'alaw':codec==='pcm_mulaw'?'mulaw':codec.slice(4),'-ar','44100','-ac','2','-i',`/in.${codec}`]})),
      ...(['pcm_f32le','pcm_f64be'] as const).map(codec=>({label:codec,args:['-cpuflags','0','-f',codec.slice(4),'-ar','44100','-ac','2','-i',`/in.${codec}`]})),
      {label:'wav-s24',args:['-i','/in24.wav']},
      {label:'aiff',args:['-i','/in.aiff']},
      {label:'mono-wav',args:['-i','/mono.wav']},
      {label:'mono-to-stereo',args:['-i','/mono.wav','-ac','2']},
      {label:'stereo-to-mono',args:['-cpuflags','0',...raw,'-ac','1']},
      {label:'resample-down',args:['-cpuflags','0',...raw,'-ar','22050']},
      {label:'resample-up',args:['-cpuflags','0','-i','/low.wav','-ar','16000']},
      {label:'resample-48k',args:['-cpuflags','0',...raw,'-ar','48000','-b:a','224k']},
      {label:'input-ss-t',args:['-ss','0.05','-t','0.1','-f','s16le','-ar','44100','-ac','2','-i','/in.raw']},
      {label:'output-t',args:[...raw,'-t','0.12']},
      {label:'output-ss-t',args:[...raw,'-ss','0.01','-t','0.12']},
      {label:'output-to',args:[...raw,'-to','0.2','-b:a','64k']},
      {label:'volume',args:['-cpuflags','0',...raw,'-af','volume=0.5']},
      {label:'volume-fixed',args:[...raw,'-af','volume=0.25:precision=fixed']},
      {label:'aformat-chain',args:['-cpuflags','0',...raw,'-af','anull,volume=2']},
      {label:'apad-len',wide:true,args:[...raw,'-af','apad=pad_len=1500']},
      {label:'asetnsamples',wide:true,args:[...raw,'-af','asetnsamples=n=300']}
    ];
    let compared=0;
    for(const profile of profiles)for(const [encoder,output] of [['mp2','mp2'],['mp2fixed','framecrc']] as const){
      await same(root,profile.wide?wide:ffmpeg,[...profile.args,'-c:a',encoder,'-f',output],`/${profile.label}-${encoder}.${output}`);compared++;
    }
    expect(compared).toBe(2*profiles.length);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('round-trips through the mpegaudio decoders exactly like native decodes the native file',async()=>{
  checkReference();const {root,ffmpeg,wide}=await setup('edgeffmpeg-mp2-roundtrip-');
  try{
    let compared=0;
    for(const [channels,rate,encoder,bitRate] of [[2,44100,'mp2','192k'],[1,48000,'mp2fixed','64k'],[2,22050,'mp2','96k'],[1,16000,'mp2fixed','32k']] as const){
      writeFileSync(join(root,'in.raw'),synth(23456,channels,channels*31+rate));
      const encode=await both(root,ffmpeg,['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i','/in.raw','-c:a',encoder,'-b:a',bitRate],'/coded.mp2');
      expect(encode.native.status,encode.native.stderr).toBe(0);expect(encode.result.exitCode,JSON.stringify(encode.result.diagnostics)).toBe(0);
      expect(readFileSync(encode.actualPath).equals(readFileSync(encode.nativePath))).toBe(true);
      // The port decodes its own file; native decodes its own file (default fixed mp2 decoder, then mp2float).
      for(const decoder of [[],['-c:a','mp2float']] as const){
        const decoded=await wide.exec(['-y','-f','mp3',...decoder,'-i','/coded.mp2','-c:a','pcm_s16le','-f','s16le','/decoded.raw']);
        expect(decoded.exitCode,JSON.stringify(decoded.diagnostics)).toBe(0);
        execFileSync(native,['-v','error','-y','-f','mp3',...decoder,'-i',join(root,'native.coded.mp2'),'-c:a','pcm_s16le','-f','s16le',join(root,'native-decoded.raw')]);
        expect(readFileSync(join(root,'decoded.raw')).equals(readFileSync(join(root,'native-decoded.raw')))).toBe(true);compared++;
      }
    }
    expect(compared).toBe(8);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses what native refuses with its exit status before creating any output, and the unported paths explicitly',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-mp2-refuse-');
  try{
    writeFileSync(join(root,'st.raw'),synth(3000,2,3));writeFileSync(join(root,'mo.raw'),synth(3000,1,4));writeFileSync(join(root,'three.raw'),synth(3000,3,5));
    const stereo=['-f','s16le','-ar','44100','-ac','2','-i','/st.raw'],mono=['-f','s16le','-ar','32000','-ac','1','-i','/mo.raw'],lsf=['-f','s16le','-ar','22050','-ac','2','-i','/st.raw'];
    // [label, argv, native exit status, native message fragment]
    const rows:readonly (readonly [string,readonly string[],number,string])[]=[
      ['bitrate-100',[...stereo,'-c:a','mp2','-b:a','100k','-f','mp2'],234,'bitrate 100 is not allowed in mp2'],
      ['bitrate-fixed',[...stereo,'-c:a','mp2fixed','-b:a','1.5M','-f','wav'],234,'bitrate 1500 is not allowed in mp2'],
      ['bitrate-lsf-192',[...lsf,'-c:a','mp2','-b:a','192k','-f','mp2'],234,'bitrate 192 is not allowed in mp2'],
      ['bitrate-mpeg1-8',[...mono,'-c:a','mp2','-b:a','8k','-f','mp2'],234,'bitrate 8 is not allowed in mp2'],
      ['bitrate-default',[...stereo,'-c:a','mp2','-b:a','default','-f','mp2'],234,'bitrate 200 is not allowed in mp2'],
      ['bitrate-max',[...stereo,'-c:a','mp2','-b:a','max','-f','mp2'],234,'bitrate 0 is not allowed in mp2'],
      ['bitrate-int-wrap',[...stereo,'-c:a','mp2','-b:a','2147483648+128000','-f','mp2'],234,'bitrate -2147355 is not allowed in mp2'],
      ['bitrate-before-muxer',[...stereo,'-c:a','mp2','-b:a','7k','-f','aiff'],234,'bitrate 7 is not allowed in mp2'],
      ['bitrate-negative',[...stereo,'-c:a','mp2','-b:a','-5','-f','mp2'],222,"Value -5.000000 for parameter 'b' out of range [0 - 9.22337e+18]"],
      ['bitrate-huge',[...stereo,'-c:a','mp2','-b:a','1e19','-f','mp2'],222,"out of range [0 - 9.22337e+18]"],
      ['bitrate-text',[...stereo,'-c:a','mp2','-b:a','abc','-f','mp2'],234,'Unable to parse "b" option value "abc"'],
      ['bitrate-nan',[...stereo,'-c:a','mp2','-b:a','nan','-f','mp2'],234,'Unable to parse "b" option value "nan"'],
      ['bitrate-zero-over-zero',[...stereo,'-c:a','mp2fixed','-b:a','0/0','-f','mp2'],234,'Unable to parse "b" option value "0/0"'],
      ['bitrate-sqrt-negative',[...stereo,'-c:a','mp2','-b:a','sqrt(-1)','-f','wav'],234,'Unable to parse "b" option value "sqrt(-1)"'],
      ['pcm-to-mp2',[...stereo,'-c:a','pcm_s16le','-f','mp2'],234,'mp2 muxer supports only codec mp2 for type audio'],
      ['s16le',[...stereo,'-c:a','mp2','-f','s16le'],234,'s16le muxer supports only codec pcm_s16le for type audio'],
      ['u8',[...stereo,'-c:a','mp2fixed','-f','u8'],234,'u8 muxer supports only codec pcm_u8 for type audio'],
      ['aiff',[...stereo,'-c:a','mp2','-f','aiff'],234,'Could not write header'],
      ['au',[...stereo,'-c:a','mp2','-f','au'],234,'unsupported codec'],
      ['ircam',[...stereo,'-c:a','mp2','-f','ircam'],234,'unsupported codec'],
      ['sox',[...stereo,'-c:a','mp2','-f','sox'],234,'invalid codec; use pcm_s32le or pcm_s32be'],
      ['rso-stereo',[...stereo,'-c:a','mp2','-f','rso'],183,'Invalid data found when processing input'],
      ['rso-mono',[...mono,'-c:a','mp2','-f','rso'],183,'Invalid data found when processing input']
    ];
    for(const [label,args,status,message] of rows){
      const output=`/${label}.out`,nativeOut=join(root,`native-${label}.out`);
      const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,args),nativeOut],{encoding:'utf8',timeout:30000});
      expect(run.status,`${label} ${run.stderr}`).toBe(status);expect(run.stderr,label).toContain(message);
      const result=await ffmpeg.exec(['-y',...args,output]);
      expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(status);
      if(message.includes('not allowed')||message.includes("parameter 'b'")||message.includes('"b" option'))expect(result.diagnostics.at(-1)?.message,label).toContain(message);
      expect(existsSync(join(root,output.slice(1))),label).toBe(false);expect(result.outputs).toEqual([]);
    }
    // Native accepts these (negotiating, downmixing or writing the stream); the port refuses them explicitly before any output.
    writeFileSync(join(root,'low.raw'),synth(3000,2,6));
    for(const [label,args] of [
      ['rate-8000',['-f','s16le','-ar','8000','-ac','2','-i','/low.raw','-c:a','mp2','-f','mp2']],
      ['rate-96000',['-f','s16le','-ar','96000','-ac','2','-i','/low.raw','-c:a','mp2fixed','-f','mp2']],
      ['downmix',['-f','s16le','-ar','44100','-ac','3','-i','/three.raw','-c:a','mp2','-f','mp2']],
      ['unguessed-layout',['-guess_layout_max','0',...stereo,'-c:a','mp2','-f','mp2']],
      ['frames',[...stereo,'-c:a','mp2','-frames:a','1','-f','mp2']],
      ['asetpts',[...stereo,'-c:a','mp2','-af','asetpts=N*2','-f','mp2']],
      ['w64',[...stereo,'-c:a','mp2','-f','w64']],
      ['avi',[...stereo,'-c:a','mp2','-f','avi']],
      ['matroska',[...stereo,'-c:a','mp2','-f','matroska']],
      ['bitrate-pcm',[...stereo,'-c:a','pcm_s16le','-b:a','128k','-f','wav']],
      ['bitrate-video',[...stereo,'-c:a','mp2','-b:v','128k','-f','mp2']]
    ] as const){
      const result=await ffmpeg.exec(['-y',...args,`/${label}.out`]);
      expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(1);
      expect(existsSync(join(root,`${label}.out`)),label).toBe(false);expect(result.outputs).toEqual([]);
      expect(result.diagnostics.at(-1)?.code,label).toBe('unsupported-command');
    }
    // block_size with mp2: native warns that the option was unused and encodes normally.
    const unused=await both(root,ffmpeg,[...stereo,'-c:a','mp2','-block_size','512'],'/unused.mp2');
    expect(unused.native.status).toBe(0);expect(unused.result.exitCode).toBe(0);
    expect(unused.result.diagnostics.map(entry=>entry.code)).toEqual(['unused-option']);
    expect(readFileSync(unused.actualPath).equals(readFileSync(unused.nativePath))).toBe(true);
    expect(readdirSync(root).some(name=>name.endsWith('.tmp'))).toBe(false);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native whole files through the Node launcher, and keeps other inputs\' refusals',()=>{
  checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-mp2-launcher-'));
  try{
    writeFileSync(join(root,'in.raw'),synth(9000,2,9));
    for(const [extra,output] of [[[],'/actual.mp2'],[['-c:a','mp2fixed','-b:a','256k'],'/actual.mp2'],[['-ac','1','-cpuflags','0','-c:a','mp2','-b:a','48k'],'/actual.wav']] as const){
      const args=['-f','s16le','-ar','32000','-ac','2','-i','/in.raw',...extra],nativeOut=output.replace('actual','native');
      const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,nativeOut])],{encoding:'utf8',timeout:30000});expect(run.status,run.stderr).toBe(0);
      const actual=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...args,output],{encoding:'utf8',timeout:30000});
      expect(actual.status,actual.stderr).toBe(0);
      expect(readFileSync(join(root,output.slice(1))).equals(readFileSync(join(root,nativeOut.slice(1))))).toBe(true);
    }
    // FLAC input keeps the FLAC backend's codec refusal (the decoded-FLAC path has no mp2 encoder).
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','32000','-ac','2','-i',join(root,'in.raw'),join(root,'in.flac')]);
    const flac=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--flac-wasm',resolve('.build/codecs/flac/edge-flac.wasm'),'--','-y','-i','/in.flac','-c:a','mp2','/flac.mp2'],{encoding:'utf8',timeout:30000});
    expect(flac.status).toBe(1);expect(existsSync(join(root,'flac.mp2'))).toBe(false);
    // MPEG audio input (the decode path) does not re-encode.
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','32000','-ac','2','-i',join(root,'in.raw'),'-c:a','mp2',join(root,'in.mp2')]);
    const mpa=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y','-f','mp3','-i','/in.mp2','-c:a','mp2','/re.mp2'],{encoding:'utf8',timeout:30000});
    expect(mpa.status).toBe(1);expect(existsSync(join(root,'re.mp2'))).toBe(false);
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('encodes like native through the codec API for arbitrary frame sequences',()=>{
  checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-mp2-api-'));
  try{
    let compared=0;
    for(const [arithmetic,channels,rate,bitRate] of [['float',2,44100,384000n],['fixed',2,44100,384000n],['float',1,16000,8000n],['fixed',1,24000,160000n],['float',2,32000,32000n],['fixed',2,48000,56000n]] as const){
      const samples=1152*9,pcm=synth(samples,channels,rate+channels*5);
      writeFileSync(join(root,'in.raw'),pcm);
      execFileSync(native,['-v','error','-y','-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',join(root,'in.raw'),'-c:a',arithmetic==='float'?'mp2':'mp2fixed','-b:a',String(bitRate),'-f','mp2',join(root,'out.mp2')]);
      const encoder=createMp2Encoder({arithmetic,sampleRate:rate,channels,bitRate}),view=new Int16Array(pcm.buffer),chunks:Uint8Array[]=[];
      for(let frame=0;frame<9;frame++)chunks.push(encoder.encodeFrame(view.slice(frame*1152*channels,(frame+1)*1152*channels)));
      expect(Buffer.concat(chunks).equals(readFileSync(join(root,'out.mp2')))).toBe(true);compared++;
    }
    expect(compared).toBe(6);
  }finally{rmSync(root,{recursive:true,force:true});}
});
