import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg');
const budget={maxResidentBytes:1<<21,maxBufferBytes:4096,maxPendingPackets:2,maxCpuTimeMs:10000};
function checkReference(){
  const lock=JSON.parse(readFileSync('compat/upstream.lock.json','utf8')) as {commit:string},metadata=JSON.parse(readFileSync('.build/reference/build-metadata.json','utf8')) as {commit:string};expect(metadata.commit).toBe(lock.commit);
  const encoders=execFileSync(native,['-v','error','-encoders'],{encoding:'utf8'}),decoders=execFileSync(native,['-v','error','-decoders'],{encoding:'utf8'});
  for(const codec of ['adpcm_ima_qt','adpcm_swf','adpcm_yamaha']){expect(encoders).toMatch(new RegExp(`A\\.\\.\\.\\.D ${codec}\\s`));expect(decoders).toMatch(new RegExp(`A\\.\\.\\.\\.D ${codec}\\s`));}
}
/** Sine sweep, white noise, full-scale square bursts and near-silence: step growth and decay, clipping and quiet decay. */
function synth(samples:number,channels:number,seed:number):Uint8Array{
  const bytes=new Uint8Array(samples*channels*2),view=new DataView(bytes.buffer);let state=seed>>>0||1;
  for(let n=0;n<samples;n++)for(let c=0;c<channels;c++){
    state=(Math.imul(state,1664525)+1013904223)>>>0;
    const phase=Math.floor(n/700)%4,noise=(state>>>16)-32768;
    const value=phase===0?Math.round(12000*Math.sin(n*(0.01+c*0.003)*(1+n/5000))):phase===1?noise:phase===2?((n>>3)&1?32767:-32768):Math.round(noise/512);
    view.setInt16((n*channels+c)*2,value,true);
  }
  return bytes;
}
async function setup(prefix:string){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:4096,maxWriteBytes:4096});
  // The decode routes hold whole packets (adpcm_swf: 4101 bytes for stereo) and decoded frames.
  const wide=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
  return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget}),decoder:new FFmpeg({filesystem:wide,backend:createMediaBackend(),budget:{...budget,maxResidentBytes:1<<23,maxBufferBytes:65536}})};
}
const nativeArgs=(root:string,args:readonly string[])=>args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value);
/** Runs native (into native.<name>) and the port (into <name>) on the same argv and compares the files byte for byte. */
async function same(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string){
  const nativeOut=`/native.${output.slice(1)}`;
  const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,nativeOut])],{encoding:'utf8',timeout:30000});
  const result=await ffmpeg.exec(['-y',...args,output]);
  expect(run.status,`${output} ${run.stderr}`).toBe(0);
  expect(result.exitCode,`${output} ${JSON.stringify(result.diagnostics)}`).toBe(0);
  expect(readFileSync(join(root,output.slice(1))).equals(readFileSync(join(root,nativeOut.slice(1)))),output).toBe(true);
  return result;
}
const raw=(rate:number,channels:number,input:string)=>['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',`/${input}`];

it('matches native adpcm_yamaha WAV, adpcm_ima_qt AIFF-C and adpcm_swf FLV bytes for mono and stereo, rates, lengths, block sizes and -bitexact',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-adpcm-qsy-encode-');
  try{
    let compared=0;
    for(const channels of [1,2])for(const samples of [0,1,2,64,65,4096,4097,9000]){
      const input=`in-${channels}-${samples}.raw`;writeFileSync(join(root,input),synth(samples,channels,channels*7+samples));
      // adpcm_yamaha: frame_size = block_size * 2 / channels; 96 kHz writes WAVEFORMATEXTENSIBLE.
      for(const rate of [8000,22050,96000])for(const block of [null,'32','512','8192']){
        const bitexact=compared%3===1?['-bitexact']:[];
        await same(root,ffmpeg,[...raw(rate,channels,input),'-c:a','adpcm_yamaha',...(block?['-block_size',block]:[]),...bitexact],`/y-${channels}-${samples}-${rate}-${block??'d'}.wav`);compared++;
      }
      // adpcm_ima_qt: 64-sample 34 * channels blocks, the COMM frame count patched in.
      for(const rate of [8000,44100,96000]){
        const bitexact=compared%2===1?['-bitexact']:[];
        await same(root,ffmpeg,[...raw(rate,channels,input),'-c:a','adpcm_ima_qt',...bitexact],`/q-${channels}-${samples}-${rate}.aiff`);compared++;
      }
      // adpcm_swf: 4096-sample packets at the three supported rates; a 0 ms last duration becomes the 4096-sample guess.
      for(const rate of [11025,22050,44100]){
        const bitexact=compared%2===0?['-bitexact']:[];
        await same(root,ffmpeg,[...raw(rate,channels,input),'-c:a','adpcm_swf',...bitexact],`/s-${channels}-${samples}-${rate}.flv`);compared++;
      }
    }
    // -block_size is never applied to adpcm_ima_qt and adpcm_swf (no AVClass): native warns, the port reports it unused.
    writeFileSync(join(root,'bs.raw'),synth(3000,2,1));
    for(const [codec,extension] of [['adpcm_ima_qt','aiff'],['adpcm_swf','flv']] as const){
      const result=await same(root,ffmpeg,[...raw(22050,2,'bs.raw'),'-c:a',codec,'-block_size','100'],`/bs-${codec}.${extension}`);compared++;
      expect(result.diagnostics.map(entry=>entry.code)).toEqual(['unused-option']);
    }
    // flvenc.c's default audio codec (no libmp3lame) is adpcm_swf.
    await same(root,ffmpeg,raw(44100,2,'bs.raw'),'/default.flv');compared++;
    expect(compared).toBe(2*8*(12+3+3)+3);
  }finally{rmSync(root,{recursive:true,force:true});}
},1800000);

it('matches native adpcm_ima_qt MOV files encoded from WAV input',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-adpcm-qsy-mov-');
  try{
    let compared=0;
    for(const channels of [1,2])for(const rate of [8000,44100,65535])for(const samples of [1,2,64,65,5000]){
      const input=`in-${channels}-${rate}-${samples}.wav`;writeFileSync(join(root,'in.raw'),synth(samples,channels,rate+samples+channels));
      execFileSync(native,['-v','error','-y',...nativeArgs(root,raw(rate,channels,'in.raw')),...(samples%2?['-bitexact']:[]),join(root,input)]);
      for(const bitexact of [[],['-bitexact']] as const){
        await same(root,ffmpeg,['-i',`/${input}`,'-c:a','adpcm_ima_qt',...bitexact],`/m-${channels}-${rate}-${samples}-${bitexact.length}.mov`);compared++;
      }
    }
    // -f mov with another extension, and the stripped-metadata form.
    await same(root,ffmpeg,['-i','/in-2-44100-5000.wav','-c:a','adpcm_ima_qt','-map_metadata','-1','-f','mov'],'/named.bin');compared++;
    expect(compared).toBe(2*3*5*2+1);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);

it('matches native framecrc, framemd5, framehash, hash muxers and null for the three encoders',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-adpcm-qsy-hash-');
  try{
    let compared=0;
    const muxers:readonly (readonly string[])[]=[['framecrc'],['framemd5'],['framehash'],['framehash','-hash','sha160'],['md5'],['hash'],['crc'],['streamhash']];
    for(const [channels,samples] of [[1,1],[2,4097],[1,9000]] as const){
      const input=`in-${channels}-${samples}.raw`;writeFileSync(join(root,input),synth(samples,channels,samples+3));
      for(const [codec,extra] of [['adpcm_yamaha',['-block_size','256']],['adpcm_ima_qt',[]],['adpcm_swf',[]]] as const)for(const muxer of muxers)for(const bitexact of [false,true]){
        const name=`/${codec}-${muxer.join('-')}-${channels}-${samples}-${bitexact?'b':'n'}.txt`;
        await same(root,ffmpeg,[...raw(22050,channels,input),'-c:a',codec,...extra,...(bitexact?['-bitexact']:[]),'-f',...muxer],name);compared++;
      }
      for(const codec of ['adpcm_yamaha','adpcm_ima_qt','adpcm_swf']){
        const result=await ffmpeg.exec([...raw(22050,channels,input),'-c:a',codec,'-f','null','/null-output']);
        expect(result.exitCode).toBe(0);expect(result.outputs).toEqual([]);expect(existsSync(join(root,'null-output'))).toBe(false);
      }
    }
    expect(compared).toBe(3*3*8*2);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);

it('matches native after sample-format conversion, channel conversion, resampling, time selection and filtering',async()=>{
  checkReference();const {root,ffmpeg,decoder}=await setup('edgeffmpeg-adpcm-qsy-convert-');
  try{
    writeFileSync(join(root,'in.raw'),synth(12000,2,11));
    for(const codec of ['pcm_u8','pcm_s24le'])execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a',codec,'-f',codec.slice(4),join(root,`in.${codec}`)]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','1','-i',join(root,'in.raw'),'-bitexact',join(root,'mono.wav')]);
    const input=raw(44100,2,'in.raw');
    const profiles:{readonly label:string;readonly args:readonly string[];readonly wide?:boolean}[]=[
      {label:'u8',args:['-f','u8','-ar','44100','-ac','2','-i','/in.pcm_u8']},
      {label:'s24le',args:['-f','s24le','-ar','44100','-ac','2','-i','/in.pcm_s24le']},
      {label:'mono-wav',args:['-i','/mono.wav']},
      {label:'mono-to-stereo',args:['-i','/mono.wav','-ac','2']},
      {label:'stereo-to-mono',args:['-cpuflags','0',...input,'-ac','1']},
      {label:'resample',args:['-cpuflags','0',...input,'-ar','22050']},
      {label:'input-ss-t',args:['-ss','0.05','-t','0.1',...input]},
      {label:'output-to',args:[...input,'-to','0.2']},
      {label:'volume',args:['-cpuflags','0',...input,'-af','volume=0.5']},
      {label:'apad-len',wide:true,args:[...input,'-af','apad=pad_len=1500']}
    ];
    let compared=0;
    for(const profile of profiles)for(const [codec,format] of [['adpcm_yamaha','wav'],['adpcm_ima_qt','aiff'],['adpcm_swf','flv']] as const){
      await same(root,profile.wide?decoder:ffmpeg,[...profile.args,'-c:a',codec,'-f',format],`/${profile.label}-${codec}.${format}`);compared++;
    }
    expect(compared).toBe(3*profiles.length);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);

it('decodes native adpcm_ima_qt MOV/AIFF-C, adpcm_yamaha WAV and adpcm_swf FLV files like native',async()=>{
  checkReference();const {root,decoder}=await setup('edgeffmpeg-adpcm-qsy-decode-');
  try{
    let compared=0;
    const sources:string[]=[];
    for(const [channels,rate,samples] of [[1,8000,7777],[2,44100,7777],[2,22050,65],[1,11025,20000]] as const){
      writeFileSync(join(root,'src.raw'),synth(samples,channels,channels*31+rate));
      const pcm=nativeArgs(root,raw(rate,channels,'src.raw'));
      const wav=`src-${channels}-${rate}.wav`;execFileSync(native,['-v','error','-y',...pcm,'-bitexact',join(root,wav)]);
      const made=[[`q-${channels}-${rate}.mov`,['-i',join(root,wav),'-c:a','adpcm_ima_qt']],[`q-${channels}-${rate}.aiff`,[...pcm,'-c:a','adpcm_ima_qt']],[`y-${channels}-${rate}.wav`,[...pcm,'-c:a','adpcm_yamaha','-block_size',channels===1?'64':'2048']]] as [string,string[]][];
      if(rate!==8000)made.push([`s-${channels}-${rate}.flv`,[...pcm,'-c:a','adpcm_swf']]);
      for(const [name,args] of made){execFileSync(native,['-v','error','-y',...args,join(root,name)]);sources.push(name);}
    }
    for(const source of sources){
      const flv=source.endsWith('.flv');
      const outputs:readonly (readonly [string,readonly string[]])[]=[
        ['wav',['-f','wav']],['wav-bitexact',['-bitexact','-f','wav']],['s16le',['-f','s16le']],['aiff',['-f','aiff']],['f32le',['-c:a','pcm_f32le','-f','f32le']],
        ...(flv?[]:[['framecrc',['-bitexact','-f','framecrc']],['framemd5',['-f','framemd5']]] as const)
      ];
      for(const [label,args] of outputs){await same(root,decoder,['-i',`/${source}`,...args],`/dec-${source}-${label}.out`);compared++;}
    }
    // Round trip: the port's own files decode exactly like native's decode of native's (identical) files.
    writeFileSync(join(root,'rt.raw'),synth(6000,2,5));
    for(const [codec,name] of [['adpcm_ima_qt','rt.aiff'],['adpcm_yamaha','rt.wav'],['adpcm_swf','rt.flv']] as const){
      await same(root,decoder,[...raw(22050,2,'rt.raw'),'-c:a',codec,'-bitexact'],`/${name}`);
      const ours=await decoder.exec(['-y','-i',`/${name}`,'-f','s16le',`/${name}.decoded`]);expect(ours.exitCode,JSON.stringify(ours.diagnostics)).toBe(0);
      execFileSync(native,['-v','error','-y','-i',join(root,`native.${name}`),'-f','s16le',join(root,`native-${name}.decoded`)]);
      expect(readFileSync(join(root,`${name}.decoded`)).equals(readFileSync(join(root,`native-${name}.decoded`))),name).toBe(true);compared++;
    }
    const movRound=await same(root,decoder,['-i','/src-2-44100.wav','-c:a','adpcm_ima_qt','-bitexact'],'/rt.mov');expect(movRound.exitCode).toBe(0);
    await same(root,decoder,['-i','/rt.mov','-f','s16le'],'/rt-mov.raw');compared++;
    expect(compared).toBe(12*7+3*5+3+1);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);

it('refuses what native refuses with its exit status before creating any output, and the unported paths explicitly',async()=>{
  checkReference();const {root,ffmpeg,decoder}=await setup('edgeffmpeg-adpcm-qsy-refuse-');
  try{
    writeFileSync(join(root,'st.raw'),synth(500,2,3));writeFileSync(join(root,'mo.raw'),synth(500,1,4));
    const stereo=raw(22050,2,'st.raw'),mono=raw(22050,1,'mo.raw');
    // [label, argv, native exit status, native message fragment]
    const rows:(readonly [string,readonly string[],number,string])[]=[];
    for(const codec of ['adpcm_ima_qt','adpcm_swf','adpcm_yamaha']){
      rows.push([`${codec}-s16le`,[...stereo,'-c:a',codec,'-f','s16le'],234,'s16le muxer supports only codec pcm_s16le for type audio']);
      rows.push([`${codec}-au`,[...stereo,'-c:a',codec,'-f','au'],234,'unsupported codec']);
      rows.push([`${codec}-ircam`,[...stereo,'-c:a',codec,'-f','ircam'],234,'unsupported codec']);
      rows.push([`${codec}-sox`,[...stereo,'-c:a',codec,'-f','sox'],234,'invalid codec; use pcm_s32le or pcm_s32be']);
      rows.push([`${codec}-rso`,[...mono,'-c:a',codec,'-f','rso'],183,'Could not write header']);
    }
    rows.push(['swf-aiff',[...stereo,'-c:a','adpcm_swf','-f','aiff'],234,'Could not write header']);
    rows.push(['yamaha-aiff',[...stereo,'-c:a','adpcm_yamaha','-f','aiff'],234,'Could not write header']);
    rows.push(['qt-wav',[...stereo,'-c:a','adpcm_ima_qt','-f','wav'],178,'Codec adpcm_ima_qt not supported in WAVE format']);
    rows.push(['qt-flv',[...stereo,'-c:a','adpcm_ima_qt','-f','flv'],178,"Audio codec 'adpcm_ima_qt' not compatible with FLV"]);
    rows.push(['yamaha-flv',[...stereo,'-c:a','adpcm_yamaha','-f','flv'],178,"Audio codec 'adpcm_yamaha' not compatible with FLV"]);
    rows.push(['qt-w64',[...stereo,'-c:a','adpcm_ima_qt','-f','w64'],255,'Codec adpcm_ima_qt not supported']);
    rows.push(['swf-caf',[...stereo,'-c:a','adpcm_swf','-f','caf'],183,'unsupported codec']);
    rows.push(['yamaha-block-not-pot',[...stereo,'-c:a','adpcm_yamaha','-block_size','48','-f','wav'],234,'block size must be power of 2']);
    rows.push(['yamaha-block-low',[...stereo,'-c:a','adpcm_yamaha','-block_size','16','-f','wav'],222,'out of range [32 - 8192]']);
    rows.push(['yamaha-block-text',[...stereo,'-c:a','adpcm_yamaha','-block_size','abc','-f','wav'],234,'Unable to parse "block_size" option value "abc"']);
    for(const [label,args,status,message] of rows){
      const output=`/${label}.out`,nativeOut=join(root,`native-${label}.out`);
      const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,args),nativeOut],{encoding:'utf8',timeout:30000});
      expect(run.status,`${label} ${run.stderr}`).toBe(status);expect(run.stderr,label).toContain(message);
      const result=await ffmpeg.exec(['-y',...args,output]);
      expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(status);
      expect(existsSync(join(root,output.slice(1))),label).toBe(false);expect(result.outputs).toEqual([]);
    }
    const notPot=await ffmpeg.exec(['-y',...stereo,'-c:a','adpcm_yamaha','-block_size','48','/msg.wav']);
    expect(notPot.diagnostics.at(-1)).toEqual({code:'invalid-arguments',message:'adpcm_yamaha: block size must be power of 2'});
    // mov_init's tag lookup for the MOV family without ima4 (mp4): exit 234 like native.
    execFileSync(native,['-v','error','-y',...nativeArgs(root,stereo),'-bitexact',join(root,'st.wav')]);
    const mp4=spawnSync(native,['-v','error','-nostdin','-y','-i',join(root,'st.wav'),'-c:a','adpcm_ima_qt',join(root,'native-qt.mp4')],{encoding:'utf8'});
    expect(mp4.status).toBe(234);expect(mp4.stderr).toContain('Could not find tag for codec adpcm_ima_qt');
    const qtMp4=await ffmpeg.exec(['-y','-i','/st.wav','-c:a','adpcm_ima_qt','/qt.mp4']);
    expect(qtMp4.exitCode).toBe(234);expect(existsSync(join(root,'qt.mp4'))).toBe(false);
    const swfNative=spawnSync(native,['-v','error','-nostdin','-y','-i',join(root,'st.wav'),'-c:a','adpcm_swf',join(root,'native-swf.m4a')],{encoding:'utf8'});
    expect(swfNative.status).toBe(234);expect(swfNative.stderr).toContain('Could not find tag for codec adpcm_swf');
    const swfMp4=await ffmpeg.exec(['-y','-i','/st.wav','-c:a','adpcm_swf','/swf.m4a']);
    expect(swfMp4.exitCode).toBe(234);expect(swfMp4.diagnostics.at(-1)?.message).toBe('Could not find tag for codec adpcm_swf in stream #0, codec not currently supported in container');
    // Native accepts these; the port refuses them explicitly (unsupported-command, exit 1) before any output.
    for(const [label,args] of [
      ['swf-48k',[...raw(48000,2,'st.raw'),'-c:a','adpcm_swf','-f','flv']],
      ['swf-wav',[...stereo,'-c:a','adpcm_swf','-f','wav']],
      ['yamaha-w64',[...stereo,'-c:a','adpcm_yamaha','-f','w64']],
      ['qt-caf',[...stereo,'-c:a','adpcm_ima_qt','-f','caf']],
      ['frames',[...stereo,'-c:a','adpcm_yamaha','-frames:a','1','-f','wav']],
      ['qt-mov-raw-input',[...stereo,'-c:a','adpcm_ima_qt','-f','mov']],
      ['qt-mov-filter',['-i','/st.wav','-c:a','adpcm_ima_qt','-af','volume=0.5','-f','mov']],
      ['yamaha-mov',['-i','/st.wav','-c:a','adpcm_yamaha','-f','mov']]
    ] as const){
      const result=await ffmpeg.exec(['-y',...args,`/${label}.out`]);
      expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(1);
      expect(['unsupported-command','unsupported-filter'],label).toContain(result.diagnostics.at(-1)?.code);
      expect(existsSync(join(root,`${label}.out`)),label).toBe(false);
    }
    // -trellis: 0 (the default) encodes like native, out-of-range sizes fail like adpcm_encode_init ("invalid trellis size",
    // exit 234), and the trellis search itself (1 to 16) is refused explicitly.
    for(const [codec,format] of [['adpcm_yamaha','wav'],['adpcm_ima_qt','aiff'],['adpcm_swf','flv']] as const){
      await same(root,ffmpeg,[...stereo,'-c:a',codec,'-trellis','0','-f',format],`/trellis0-${codec}.out`);
      for(const value of ['17','-1']){
        const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,stereo),'-c:a',codec,'-trellis',value,'-f',format,join(root,'native-trellis.out')],{encoding:'utf8'});
        expect(run.status).toBe(234);expect(run.stderr).toContain('invalid trellis size');
        const result=await ffmpeg.exec(['-y',...stereo,'-c:a',codec,'-trellis',value,'-f',format,'/trellis.out']);
        expect(result.exitCode).toBe(234);expect(result.diagnostics.at(-1)).toEqual({code:'invalid-arguments',message:'invalid trellis size'});
      }
      const search=await ffmpeg.exec(['-y',...stereo,'-c:a',codec,'-trellis','1','-f',format,'/trellis.out']);
      expect(search.exitCode).toBe(1);expect(search.diagnostics.at(-1)).toEqual({code:'unsupported-command',message:`The ${codec} trellis search (-trellis 1 to 16) is not implemented`});
    }
    const movTrellis=await ffmpeg.exec(['-y','-i','/st.wav','-c:a','adpcm_ima_qt','-trellis','2','/trellis.mov']);
    expect(movTrellis.exitCode).toBe(1);expect(movTrellis.diagnostics.at(-1)?.message).toBe('The adpcm_ima_qt trellis search (-trellis 1 to 16) is not implemented');
    expect(existsSync(join(root,'trellis.out'))||existsSync(join(root,'trellis.mov'))).toBe(false);
    // Decoding: filters, time selection and stream copy are refused; a native 1-sample MOV (one stts entry of duration 1:
    // mov.c chunk packetization) and stream copy of FLV adpcm_swf too.
    execFileSync(native,['-v','error','-y',...nativeArgs(root,stereo),'-c:a','adpcm_ima_qt','-bitexact',join(root,'d.aiff')]);
    execFileSync(native,['-v','error','-y',...nativeArgs(root,stereo),'-c:a','adpcm_swf','-bitexact',join(root,'d.flv')]);
    writeFileSync(join(root,'one.raw'),synth(1,2,9));execFileSync(native,['-v','error','-y',...nativeArgs(root,raw(8000,2,'one.raw')),join(root,'one.wav')]);
    execFileSync(native,['-v','error','-y','-i',join(root,'one.wav'),'-c:a','adpcm_ima_qt',join(root,'one.mov')]);
    for(const [label,args] of [
      ['decode-filter',['-i','/d.aiff','-af','volume=0.5','-f','wav']],
      ['decode-ss',['-ss','0.01','-i','/d.aiff','-f','wav']],
      ['decode-ar',['-i','/d.aiff','-ar','8000','-f','wav']],
      ['flv-copy',['-i','/d.flv','-c','copy','-f','flv']],
      ['flv-framecrc',['-i','/d.flv','-f','framecrc']],
      ['mov-chunked',['-i','/one.mov','-f','wav']]
    ] as const){
      const result=await decoder.exec(['-y',...args,`/${label}.out`]);
      expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(1);
      expect(['unsupported-command','unsupported-filter','unsupported-seek'],label).toContain(result.diagnostics.at(-1)?.code);
      expect(existsSync(join(root,`${label}.out`)),label).toBe(false);
    }
    expect(readdirSync(root).some(name=>name.endsWith('.tmp'))).toBe(false);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);

it('matches native whole files through the Node launcher',()=>{
  checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-adpcm-qsy-launcher-'));
  try{
    writeFileSync(join(root,'in.raw'),synth(5000,2,9));
    execFileSync(native,['-v','error','-y',...nativeArgs(root,raw(22050,2,'in.raw')),'-bitexact',join(root,'in.wav')]);
    for(const [args,name] of [[[...raw(22050,2,'in.raw'),'-c:a','adpcm_yamaha'],'y.wav'],[[...raw(22050,2,'in.raw'),'-c:a','adpcm_ima_qt'],'q.aiff'],[[...raw(22050,2,'in.raw'),'-c:a','adpcm_swf'],'s.flv'],[['-i','/in.wav','-c:a','adpcm_ima_qt'],'q.mov']] as const){
      const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,`/native.${name}`])],{encoding:'utf8',timeout:30000});expect(run.status,run.stderr).toBe(0);
      const actual=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...args,`/${name}`],{encoding:'utf8',timeout:30000});
      expect(actual.status,actual.stderr).toBe(0);
      expect(readFileSync(join(root,name)).equals(readFileSync(join(root,`native.${name}`))),name).toBe(true);
    }
    for(const name of ['q.mov','s.flv']){
      const decode=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y','-i',`/native.${name}`,'-bitexact',`/decoded-${name}.wav`],{encoding:'utf8',timeout:30000});
      expect(decode.status,decode.stderr).toBe(0);
      execFileSync(native,['-v','error','-y','-i',join(root,`native.${name}`),'-bitexact',join(root,`native-decoded-${name}.wav`)]);
      expect(readFileSync(join(root,`decoded-${name}.wav`)).equals(readFileSync(join(root,`native-decoded-${name}.wav`))),name).toBe(true);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
