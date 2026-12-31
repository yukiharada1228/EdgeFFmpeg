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
  expect(encoders).toMatch(/A\.\.\.\.D adpcm_ms\s/);expect(decoders).toMatch(/A\.\.\.\.D adpcm_ms\s/);
}
/** Sine sweep, white noise, full-scale square bursts and near-silence: exercises idelta growth and decay, clipping and quiet decay. */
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
  // The ADPCM WAV decode path holds whole encoded and decoded blocks.
  const wide=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
  return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget}),decoder:new FFmpeg({filesystem:wide,backend:createMediaBackend(),budget:{...budget,maxResidentBytes:1<<23,maxBufferBytes:65536}})};
}
const nativeArgs=(root:string,args:readonly string[])=>args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value);
/** Runs native (into native.<name>) and the port (into <name>) on the same argv; returns both exit codes. */
async function both(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string){
  const nativeOut=`/native.${output.slice(1)}`;
  const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,nativeOut])],{encoding:'utf8',timeout:30000});
  const result=await ffmpeg.exec(['-y',...args,output]);
  return {native:run,result,nativePath:join(root,nativeOut.slice(1)),actualPath:join(root,output.slice(1))};
}
it('matches native adpcm_ms WAV bytes for mono and stereo at several rates, block sizes, lengths and -bitexact',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-adpcm-ms-wav-');
  try{
    let compared=0;
    // 96 kHz writes WAVEFORMATEXTENSIBLE (cbSize 22 + 32); 2036/1012 samples are exactly one default block.
    for(const channels of [1,2])for(const rate of [8000,11025,44100,48000,96000])for(const samples of [0,1,2,2036,9000]){
      const input=`in-${channels}-${rate}-${samples}.raw`;writeFileSync(join(root,input),synth(samples,channels,rate*3+channels+samples));
      for(const block of [null,'32','512','2048','8192']){
        const bitexact=compared%3===1?['-bitexact']:[],name=`/out-${channels}-${rate}-${samples}-${block??'d'}.wav`;
        const args=['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',`/${input}`,'-c:a','adpcm_ms',...(block?['-block_size',block]:[]),...bitexact];
        const {native:run,result,nativePath,actualPath}=await both(root,ffmpeg,args,name);
        expect(run.status,`${name} ${run.stderr}`).toBe(0);
        expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
        expect(readFileSync(actualPath).equals(readFileSync(nativePath)),name).toBe(true);compared++;
      }
    }
    expect(compared).toBe(250);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native framecrc, framemd5, framehash, hash muxers and null including the extradata line and padded last packet',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-adpcm-ms-hash-');
  try{
    let compared=0;
    const muxers:readonly (readonly string[])[]=[['framecrc'],['framemd5'],['framehash'],['framehash','-hash','sha160'],['md5'],['hash'],['crc'],['streamhash'],['framemd5','-hash','crc32']];
    for(const [channels,samples,block] of [[1,0,null],[1,1,null],[2,3000,'256'],[1,6000,'64'],[2,8180,'8192'],[2,8181,'8192']] as const){
      const input=`in-${channels}-${samples}.raw`;writeFileSync(join(root,input),synth(samples,channels,samples+7));
      for(const muxer of muxers)for(const bitexact of [false,true]){
        const name=`/${muxer.join('-')}-${channels}-${samples}-${bitexact?'b':'n'}.txt`;
        const args=['-f','s16le','-ar','22050','-ac',String(channels),'-i',`/${input}`,'-c:a','adpcm_ms',...(block?['-block_size',block]:[]),...(bitexact?['-bitexact']:[]),'-f',...muxer];
        const {native:run,result,nativePath,actualPath}=await both(root,ffmpeg,args,name);
        expect(run.status,`${name} ${run.stderr}`).toBe(0);
        expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
        expect(readFileSync(actualPath,'utf8'),name).toBe(readFileSync(nativePath,'utf8'));compared++;
      }
      const result=await ffmpeg.exec(['-f','s16le','-ar','22050','-ac',String(channels),'-i',`/${input}`,'-c:a','adpcm_ms','-f','null','/null-output']);
      expect(result.exitCode).toBe(0);expect(result.outputs).toEqual([]);expect(existsSync(join(root,'null-output'))).toBe(false);
    }
    expect(compared).toBe(108);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native after sample-format conversion, channel conversion, resampling, time selection and filtering',async()=>{
  checkReference();const {root,ffmpeg,decoder}=await setup('edgeffmpeg-adpcm-ms-convert-');
  try{
    writeFileSync(join(root,'in.raw'),synth(12000,2,11));
    for(const codec of ['pcm_u8','pcm_s24le','pcm_f32le','pcm_alaw'])execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a',codec,'-f',codec==='pcm_alaw'?'alaw':codec.slice(4),join(root,`in.${codec}`)]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','1','-i',join(root,'in.raw'),'-bitexact',join(root,'mono.wav')]);
    const raw=['-f','s16le','-ar','44100','-ac','2','-i','/in.raw'];
    const profiles:{readonly label:string;readonly args:readonly string[];readonly wide?:boolean}[]=[
      ...(['pcm_u8','pcm_s24le','pcm_alaw'] as const).map(codec=>({label:codec,args:['-f',codec==='pcm_alaw'?'alaw':codec.slice(4),'-ar','44100','-ac','2','-i',`/in.${codec}`]})),
      {label:'pcm_f32le',args:['-cpuflags','0','-f','f32le','-ar','44100','-ac','2','-i','/in.pcm_f32le']},
      {label:'mono-wav',args:['-i','/mono.wav']},
      {label:'mono-to-stereo',args:['-i','/mono.wav','-ac','2']},
      {label:'stereo-to-mono',args:['-cpuflags','0',...raw,'-ac','1']},
      {label:'resample',args:['-cpuflags','0',...raw,'-ar','22050']},
      {label:'resample-up',args:['-cpuflags','0',...raw,'-ar','48000','-block_size','4096']},
      {label:'input-ss-t',args:['-ss','0.05','-t','0.1','-f','s16le','-ar','44100','-ac','2','-i','/in.raw']},
      {label:'output-ss-t',args:[...raw,'-ss','0.01','-t','0.12']},
      {label:'output-to',args:[...raw,'-to','0.2','-block_size','128']},
      {label:'volume',args:['-cpuflags','0',...raw,'-af','volume=0.5']},
      {label:'apad-len',wide:true,args:[...raw,'-af','apad=pad_len=1500']},
      {label:'asetnsamples',wide:true,args:[...raw,'-af','asetnsamples=n=300']}
    ];
    let compared=0;
    for(const profile of profiles)for(const output of ['wav','framecrc']){
      const name=`/${profile.label}.${output}`,args=[...profile.args,'-c:a','adpcm_ms','-f',output];
      const {native:run,result,nativePath,actualPath}=await both(root,profile.wide?decoder:ffmpeg,args,name);
      expect(run.status,`${name} ${run.stderr}`).toBe(0);
      expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
      expect(readFileSync(actualPath).equals(readFileSync(nativePath)),name).toBe(true);compared++;
    }
    expect(compared).toBe(2*profiles.length);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('decodes native adpcm_ms WAV files to the same pcm_s16le bytes and framemd5 listings as native',async()=>{
  checkReference();const {root,decoder}=await setup('edgeffmpeg-adpcm-ms-decode-');
  try{
    let compared=0;
    // Native-encoded files (default and odd block sizes, 96 kHz extensible) decoded by both sides.
    for(const [channels,rate,block,samples] of [[1,8000,null,7777],[2,44100,null,7777],[2,16000,'32',3001],[1,22050,'8192',20000],[2,96000,'256',5000],[1,44100,null,1]] as const){
      const source=`src-${channels}-${rate}-${block??'d'}.wav`;
      writeFileSync(join(root,'in.raw'),synth(samples,channels,channels*31+rate));
      execFileSync(native,['-v','error','-y','-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',join(root,'in.raw'),'-c:a','adpcm_ms',...(block?['-block_size',block]:[]),'-bitexact',join(root,source)]);
      for(const [label,args] of [
        ['wav',['-c:a','pcm_s16le','-f','wav']],
        ['wav-bitexact',['-c:a','pcm_s16le','-bitexact','-f','wav']],
        ['s16le',['-f','s16le']],
        ['framemd5',['-c:a','pcm_s16le','-f','framemd5']],
        ['framemd5-bitexact',['-c:a','pcm_s16le','-bitexact','-f','framemd5']],
        ['framecrc',['-c:a','pcm_s16le','-bitexact','-f','framecrc']],
        ['f32le',['-c:a','pcm_f32le','-f','f32le']]
      ] as const){
        const name=`/dec-${channels}-${rate}-${block??'d'}-${label}.out`;
        const {native:run,result,nativePath,actualPath}=await both(root,decoder,['-i',`/${source}`,...args],name);
        expect(run.status,`${name} ${run.stderr}`).toBe(0);
        expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
        expect(readFileSync(actualPath).equals(readFileSync(nativePath)),name).toBe(true);compared++;
      }
    }
    // Round trip: the port decodes its own encoding exactly as native decodes native's (identical files).
    writeFileSync(join(root,'rt.raw'),synth(6000,2,5));
    const encode=await both(root,decoder,['-f','s16le','-ar','16000','-ac','2','-i','/rt.raw','-c:a','adpcm_ms','-block_size','512','-bitexact'],'/rt.wav');
    expect(encode.result.exitCode).toBe(0);expect(readFileSync(encode.actualPath).equals(readFileSync(encode.nativePath))).toBe(true);
    const ours=await decoder.exec(['-y','-i','/rt.wav','-f','s16le','/rt-decoded.raw']);expect(ours.exitCode,JSON.stringify(ours.diagnostics)).toBe(0);
    execFileSync(native,['-v','error','-y','-i',join(root,'native.rt.wav'),'-f','s16le',join(root,'native-rt-decoded.raw')]);
    const decoded=readFileSync(join(root,'rt-decoded.raw'));
    expect(decoded.equals(readFileSync(join(root,'native-rt-decoded.raw')))).toBe(true);
    // Padding decodes too: ceil(6000 / 500) blocks of frame_size (512 - 14) + 2 = 500 samples.
    expect(decoded.length).toBe(12*500*2*2);compared++;
    // Input seeking and trimming on a native file follow the shared ADPCM WAV source.
    for(const [label,args] of [['ss',['-ss','0.1','-i','/src-2-44100-d.wav','-f','s16le']],['t',['-i','/src-2-44100-d.wav','-t','0.05','-f','s16le']],['volume',['-cpuflags','0','-i','/src-1-8000-d.wav','-af','volume=0.5','-f','s16le']]] as const){
      const name=`/trim-${label}.raw`,{native:run,result,nativePath,actualPath}=await both(root,decoder,args,name);
      expect(run.status,`${name} ${run.stderr}`).toBe(0);expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
      expect(readFileSync(actualPath).equals(readFileSync(nativePath)),name).toBe(true);compared++;
    }
    // A trailing partial block with complete headers decodes (tail - 6 * channels) * 2 / channels samples, like native.
    for(const [channels,tail] of [[2,14],[2,41],[1,7],[1,100]] as const){
      writeFileSync(join(root,'tail.raw'),synth(3000,channels,tail));
      execFileSync(native,['-v','error','-y','-f','s16le','-ar','8000','-ac',String(channels),'-i',join(root,'tail.raw'),'-c:a','adpcm_ms','-block_size','256','-bitexact',join(root,'tail-full.wav')]);
      const full=readFileSync(join(root,'tail-full.wav')),dataAt=full.indexOf('data'),bytes=256+tail+(tail&1);
      const patched=Uint8Array.from(full.subarray(0,dataAt+8+bytes)),patchedView=new DataView(patched.buffer);
      patchedView.setUint32(4,patched.length-8,true);patchedView.setUint32(dataAt+4,256+tail,true);
      const source=`/tail-${channels}-${tail}.wav`;writeFileSync(join(root,source.slice(1)),patched);
      const name=`/tail-${channels}-${tail}.raw`,{native:run,result,nativePath,actualPath}=await both(root,decoder,['-i',source,'-f','s16le'],name);
      expect(run.status,`${name} ${run.stderr}`).toBe(0);expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
      expect(readFileSync(actualPath).equals(readFileSync(nativePath)),name).toBe(true);
      const blockSamples=channels===1?(256-6)*2:256-12,tailSamples=Math.trunc((tail-6*channels)*2/channels);
      expect(readFileSync(actualPath).length,name).toBe((blockSamples+tailSamples)*channels*2);compared++;
    }
    // The shared ADPCM WAV decode path also lists IMA WAV input with framemd5.
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','11025','-ac','2','-i',join(root,'tail.raw'),'-c:a','adpcm_ima_wav','-bitexact',join(root,'ima.wav')]);
    for(const bitexact of [[],['-bitexact']] as const){
      const name=`/ima-framemd5-${bitexact.length}.txt`,{native:run,result,nativePath,actualPath}=await both(root,decoder,['-i','/ima.wav',...bitexact,'-f','framemd5'],name);
      expect(run.status,`${name} ${run.stderr}`).toBe(0);expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
      expect(readFileSync(actualPath,'utf8'),name).toBe(readFileSync(nativePath,'utf8'));compared++;
    }
    expect(compared).toBe(6*7+1+3+4+2);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('refuses what native refuses with its exit status before creating any output, and the unported paths explicitly',async()=>{
  checkReference();const {root,ffmpeg,decoder}=await setup('edgeffmpeg-adpcm-ms-refuse-');
  try{
    writeFileSync(join(root,'st.raw'),synth(500,2,3));writeFileSync(join(root,'mo.raw'),synth(500,1,4));writeFileSync(join(root,'six.raw'),synth(500,6,5));
    const stereo=['-f','s16le','-ar','8000','-ac','2','-i','/st.raw'],mono=['-f','s16le','-ar','8000','-ac','1','-i','/mo.raw'];
    // [label, argv, native exit status, native message fragment]
    const rows:readonly (readonly [string,readonly string[],number,string])[]=[
      ['s16le',[...stereo,'-c:a','adpcm_ms','-f','s16le'],234,'s16le muxer supports only codec pcm_s16le for type audio'],
      ['u8',[...stereo,'-c:a','adpcm_ms','-f','u8'],234,'u8 muxer supports only codec pcm_u8 for type audio'],
      ['aiff',[...stereo,'-c:a','adpcm_ms','-f','aiff'],234,'Could not write header'],
      ['au',[...stereo,'-c:a','adpcm_ms','-f','au'],234,'unsupported codec'],
      ['ircam',[...stereo,'-c:a','adpcm_ms','-f','ircam'],234,'unsupported codec'],
      ['sox',[...stereo,'-c:a','adpcm_ms','-f','sox'],234,'invalid codec; use pcm_s32le or pcm_s32be'],
      ['rso-stereo',[...stereo,'-c:a','adpcm_ms','-f','rso'],183,'Could not write header'],
      ['rso-mono',[...mono,'-c:a','adpcm_ms','-f','rso'],183,'Could not write header'],
      ['block-not-pot',[...stereo,'-c:a','adpcm_ms','-block_size','48','-f','wav'],234,'block size must be power of 2'],
      ['block-not-pot-expr',[...stereo,'-c:a','adpcm_ms','-block_size','1e3','-f','wav'],234,'block size must be power of 2'],
      ['block-not-pot-before-muxer',[...stereo,'-c:a','adpcm_ms','-block_size','33','-f','rso'],234,'block size must be power of 2'],
      ['block-low',[...stereo,'-c:a','adpcm_ms','-block_size','16','-f','wav'],222,"out of range [32 - 8192]"],
      ['block-high',[...mono,'-c:a','adpcm_ms','-block_size','16384','-f','wav'],222,"out of range [32 - 8192]"],
      ['block-max-plus',[...stereo,'-c:a','adpcm_ms','-block_size','max+1','-f','wav'],222,"out of range [32 - 8192]"],
      ['block-text',[...stereo,'-c:a','adpcm_ms','-block_size','abc','-f','wav'],234,'Unable to parse "block_size" option value "abc"'],
      ['block-nan',[...stereo,'-c:a','adpcm_ms','-block_size','nan','-f','wav'],234,'Unable to parse "block_size" option value "nan"']
    ];
    for(const [label,args,status,message] of rows){
      const output=`/${label}.out`,nativeOut=join(root,`native-${label}.out`);
      const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,args),nativeOut],{encoding:'utf8',timeout:30000});
      expect(run.status,`${label} ${run.stderr}`).toBe(status);expect(run.stderr,label).toContain(message);
      const result=await ffmpeg.exec(['-y',...args,output]);
      expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(status);
      expect(existsSync(join(root,output.slice(1))),label).toBe(false);expect(result.outputs).toEqual([]);
    }
    const notPot=await ffmpeg.exec(['-y',...stereo,'-c:a','adpcm_ms','-block_size','48','/msg.wav']);
    expect(notPot.diagnostics.at(-1)).toEqual({code:'invalid-arguments',message:'adpcm_ms: block size must be power of 2'});
    // Native accepts these; the port refuses them explicitly (unsupported-command, exit 1) before any output.
    for(const [label,args] of [
      ['w64',[...stereo,'-c:a','adpcm_ms','-f','w64']],
      ['downmix',['-f','s16le','-ar','8000','-ac','6','-i','/six.raw','-c:a','adpcm_ms','-f','wav']],
      ['frames',[...stereo,'-c:a','adpcm_ms','-frames:a','1','-f','wav']],
      ['asetpts',[...stereo,'-c:a','adpcm_ms','-af','asetpts=N*2','-f','wav']],
      ['block-specifier',[...stereo,'-c:a','adpcm_ms','-block_size:v','512','-f','wav']],
      ['unguessed-layout',['-guess_layout_max','0','-f','s16le','-ar','8000','-ac','2','-i','/st.raw','-c:a','adpcm_ms','-f','wav']]
    ] as const){
      const result=await ffmpeg.exec(['-y',...args,`/${label}.out`]);
      expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(1);
      expect(result.diagnostics.at(-1)?.code,label).toBe('unsupported-command');
      expect(existsSync(join(root,`${label}.out`)),label).toBe(false);
    }
    // -trellis (native's rate-distortion search, and its "invalid trellis size" above 16) is not ported: the CLI parser refuses
    // every -trellis value, including 0, before any output.
    for(const value of ['0','1','16','17']){
      const trellis=await ffmpeg.exec(['-y',...stereo,'-c:a','adpcm_ms','-trellis',value,'/trellis.wav']);
      expect(trellis.exitCode).toBe(1);expect(trellis.diagnostics.at(-1)).toEqual({code:'invalid-arguments',message:'Unsupported option: -trellis'});
    }
    expect(existsSync(join(root,'trellis.wav'))).toBe(false);
    // ADPCM MS input does not re-encode; and an incomplete trailing block is refused before the output opens.
    execFileSync(native,['-v','error','-y',...nativeArgs(root,stereo),'-c:a','adpcm_ms','-block_size','256','-bitexact',join(root,'ms.wav')]);
    const reencode=await decoder.exec(['-y','-i','/ms.wav','-c:a','adpcm_ms','/reencode.wav']);
    expect(reencode.exitCode).toBe(1);expect(reencode.diagnostics.at(-1)).toEqual({code:'unsupported-command',message:'Unsupported ADPCM MS PCM codec: adpcm_ms'});
    const coded=readFileSync(join(root,'ms.wav'));
    execFileSync(native,['-v','error','-y',...nativeArgs(root,stereo),'-c:a','adpcm_ms',join(root,'tagged.wav')]);
    const tagged=await decoder.exec(['-y','-i','/tagged.wav','/tagged-out.wav']);
    expect(tagged.exitCode).toBe(1);expect(tagged.diagnostics.at(-1)?.message).toBe('ADPCM MS ancillary metadata cannot yet be preserved; use -map_metadata -1');
    // Three 256-byte blocks; keep one block plus six bytes, fewer than the 14 header bytes of a stereo block.
    const dataAt=coded.indexOf('data'),patched=Uint8Array.from(coded.subarray(0,dataAt+8+256+6)),patchedView=new DataView(patched.buffer);
    expect(coded.length-dataAt-8).toBe(768);
    patchedView.setUint32(4,patched.length-8,true);patchedView.setUint32(dataAt+4,256+6,true);
    writeFileSync(join(root,'short.wav'),patched);
    const short=await decoder.exec(['-y','-i','/short.wav','/short-out.wav']);
    expect(short.exitCode).toBe(1);expect(short.diagnostics.at(-1)?.message).toBe('Truncated ADPCM MS block header');
    for(const name of ['reencode.wav','tagged-out.wav','short-out.wav'])expect(existsSync(join(root,name)),name).toBe(false);
    // block_size with a PCM encoder: native warns that the option was unused and encodes normally.
    const unused=await both(root,ffmpeg,[...stereo,'-c:a','pcm_s16le','-block_size','512'],'/unused.wav');
    expect(unused.native.status).toBe(0);expect(unused.result.exitCode).toBe(0);
    expect(unused.result.diagnostics.map(entry=>entry.code)).toEqual(['unused-option']);
    expect(readdirSync(root).some(name=>name.endsWith('.tmp'))).toBe(false);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native whole files through the Node launcher',()=>{
  checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-adpcm-ms-launcher-'));
  try{
    writeFileSync(join(root,'in.raw'),synth(5000,2,9));
    for(const extra of [[],['-block_size','256'],['-ac','1','-cpuflags','0']] as const){
      const args=['-f','s16le','-ar','32000','-ac','2','-i','/in.raw',...extra,'-c:a','adpcm_ms'];
      const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,'/native.wav'])],{encoding:'utf8',timeout:30000});expect(run.status,run.stderr).toBe(0);
      const actual=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...args,'/actual.wav'],{encoding:'utf8',timeout:30000});
      expect(actual.status,actual.stderr).toBe(0);
      expect(readFileSync(join(root,'actual.wav')).equals(readFileSync(join(root,'native.wav')))).toBe(true);
    }
    // Decoding a native file back to PCM through the launcher.
    const decode=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y','-i','/native.wav','-map_metadata','-1','-bitexact','/decoded.wav'],{encoding:'utf8',timeout:30000});
    expect(decode.status,decode.stderr).toBe(0);
    execFileSync(native,['-v','error','-y','-i',join(root,'native.wav'),'-map_metadata','-1','-bitexact',join(root,'native-decoded.wav')]);
    expect(readFileSync(join(root,'decoded.wav')).equals(readFileSync(join(root,'native-decoded.wav')))).toBe(true);
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
