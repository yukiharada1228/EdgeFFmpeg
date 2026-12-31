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
  expect(execFileSync(native,['-v','error','-encoders'],{encoding:'utf8'})).toMatch(/A\.\.\.\.D adpcm_ima_wav\s/);
}
/** Sine sweep, white noise, full-scale square bursts and silence: exercises step-index saturation, clipping and quiet decay. */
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
  // The IMA WAV decode path holds whole encoded and decoded blocks.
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
it('matches native WAV bytes for mono and stereo at several rates, block sizes, lengths and -bitexact',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-adpcm-wav-');
  try{
    let compared=0;
    for(const channels of [1,2])for(const rate of [8000,11025,44100,48000,96000])for(const samples of [0,1,2041,9000]){
      const input=`in-${channels}-${rate}-${samples}.raw`;writeFileSync(join(root,input),synth(samples,channels,rate*3+channels+samples));
      for(const block of [null,'32','512','2048','8192']){
        const bitexact=compared%3===1?['-bitexact']:[],name=`/out-${channels}-${rate}-${samples}-${block??'d'}.wav`;
        const args=['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',`/${input}`,'-c:a','adpcm_ima_wav',...(block?['-block_size',block]:[]),...bitexact];
        const {native:run,result,nativePath,actualPath}=await both(root,ffmpeg,args,name);
        expect(run.status,`${name} ${run.stderr}`).toBe(0);
        expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
        expect(readFileSync(actualPath).equals(readFileSync(nativePath)),name).toBe(true);compared++;
      }
    }
    expect(compared).toBe(200);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native framecrc, framemd5, framehash, hash muxers and null including the padded last packet side data',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-adpcm-hash-');
  try{
    let compared=0;
    const muxers:readonly (readonly string[])[]=[['framecrc'],['framemd5'],['framehash'],['framehash','-hash','sha160'],['md5'],['hash'],['crc'],['streamhash'],['framemd5','-hash','crc32']];
    for(const [channels,samples,block] of [[1,0,null],[1,1,null],[2,3000,'256'],[1,6000,'64'],[2,8185,'8192'],[2,8186,'8192']] as const){
      const input=`in-${channels}-${samples}.raw`;writeFileSync(join(root,input),synth(samples,channels,samples+7));
      for(const muxer of muxers)for(const bitexact of [false,true]){
        const name=`/${muxer.join('-')}-${channels}-${samples}-${bitexact?'b':'n'}.txt`;
        const args=['-f','s16le','-ar','22050','-ac',String(channels),'-i',`/${input}`,'-c:a','adpcm_ima_wav',...(block?['-block_size',block]:[]),...(bitexact?['-bitexact']:[]),'-f',...muxer];
        const {native:run,result,nativePath,actualPath}=await both(root,ffmpeg,args,name);
        expect(run.status,`${name} ${run.stderr}`).toBe(0);
        expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
        expect(readFileSync(actualPath,'utf8'),name).toBe(readFileSync(nativePath,'utf8'));compared++;
      }
      const result=await ffmpeg.exec(['-f','s16le','-ar','22050','-ac',String(channels),'-i',`/${input}`,'-c:a','adpcm_ima_wav','-f','null','/null-output']);
      expect(result.exitCode).toBe(0);expect(result.outputs).toEqual([]);expect(existsSync(join(root,'null-output'))).toBe(false);
    }
    expect(compared).toBe(108);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native after sample-format conversion, channel conversion, resampling, time selection and filtering',async()=>{
  checkReference();const {root,ffmpeg,decoder}=await setup('edgeffmpeg-adpcm-convert-');
  try{
    writeFileSync(join(root,'in.raw'),synth(12000,2,11));
    for(const codec of ['pcm_u8','pcm_s24le','pcm_s32be','pcm_f32le','pcm_f64be','pcm_alaw','pcm_mulaw','pcm_s16be'])execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a',codec,'-f',codec==='pcm_alaw'?'alaw':codec==='pcm_mulaw'?'mulaw':codec.slice(4),join(root,`in.${codec}`)]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a','pcm_s24le','-bitexact',join(root,'in24.wav')]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a','pcm_s16be',join(root,'in.aiff')]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','1','-i',join(root,'in.raw'),'-bitexact',join(root,'mono.wav')]);
    const raw=['-f','s16le','-ar','44100','-ac','2','-i','/in.raw'];
    // wide: filters that hold reframed or generated frames need the larger payload budget.
    const profiles:{readonly label:string;readonly args:readonly string[];readonly wide?:boolean}[]=[
      ...(['pcm_u8','pcm_s24le','pcm_s32be','pcm_alaw','pcm_mulaw','pcm_s16be'] as const).map(codec=>({label:codec,args:['-f',codec==='pcm_alaw'?'alaw':codec==='pcm_mulaw'?'mulaw':codec.slice(4),'-ar','44100','-ac','2','-i',`/in.${codec}`]})),
      ...(['pcm_f32le','pcm_f64be'] as const).map(codec=>({label:codec,args:['-cpuflags','0','-f',codec.slice(4),'-ar','44100','-ac','2','-i',`/in.${codec}`]})),
      {label:'wav-s24',args:['-i','/in24.wav']},
      {label:'aiff',args:['-i','/in.aiff']},
      {label:'mono-wav',args:['-i','/mono.wav']},
      {label:'mono-to-stereo',args:['-i','/mono.wav','-ac','2']},
      {label:'stereo-to-mono',args:['-cpuflags','0',...raw,'-ac','1']},
      {label:'resample',args:['-cpuflags','0',...raw,'-ar','22050']},
      {label:'resample-up',args:['-cpuflags','0',...raw,'-ar','48000','-block_size','4096']},
      {label:'input-ss-t',args:['-ss','0.05','-t','0.1','-f','s16le','-ar','44100','-ac','2','-i','/in.raw']},
      {label:'output-ss-t',args:[...raw,'-ss','0.01','-t','0.12']},
      {label:'output-to',args:[...raw,'-to','0.2','-block_size','128']},
      {label:'volume',args:['-cpuflags','0',...raw,'-af','volume=0.5']},
      {label:'volume-fixed',args:[...raw,'-af','volume=0.25:precision=fixed']},
      {label:'aformat-chain',args:['-cpuflags','0',...raw,'-af','anull,volume=2']},
      {label:'apad-len',wide:true,args:[...raw,'-af','apad=pad_len=1500']},
      {label:'apad-whole',wide:true,args:[...raw,'-af','apad=whole_len=20000','-block_size','64']},
      {label:'asetnsamples',wide:true,args:[...raw,'-af','asetnsamples=n=300']}
    ];
    let compared=0;
    for(const profile of profiles)for(const output of ['wav','framecrc']){
      const name=`/${profile.label}.${output}`,args=[...profile.args,'-c:a','adpcm_ima_wav','-f',output];
      const {native:run,result,nativePath,actualPath}=await both(root,profile.wide?decoder:ffmpeg,args,name);
      expect(run.status,`${name} ${run.stderr}`).toBe(0);
      expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
      expect(readFileSync(actualPath).equals(readFileSync(nativePath)),name).toBe(true);compared++;
    }
    expect(compared).toBe(2*profiles.length);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('round-trips through the adpcm_ima_wav decoder exactly like native decodes the native file',async()=>{
  checkReference();const {root,ffmpeg,decoder}=await setup('edgeffmpeg-adpcm-roundtrip-');
  try{
    let compared=0;
    for(const [channels,block] of [[1,'1024'],[2,'1024'],[2,'32'],[1,'8192']] as const){
      writeFileSync(join(root,'in.raw'),synth(7777,channels,channels*31));
      const encode=await both(root,ffmpeg,['-f','s16le','-ar','16000','-ac',String(channels),'-i','/in.raw','-c:a','adpcm_ima_wav','-block_size',block],'/coded.wav');
      expect(encode.native.status,encode.native.stderr).toBe(0);expect(encode.result.exitCode,JSON.stringify(encode.result.diagnostics)).toBe(0);
      // The port decodes its own file; native decodes its own file: identical PCM, including the encoder's padding.
      const decoded=await decoder.exec(['-y','-i','/coded.wav','-map_metadata','-1','-c:a','pcm_s16le','-f','s16le','/decoded.raw']);
      expect(decoded.exitCode,JSON.stringify(decoded.diagnostics)).toBe(0);
      execFileSync(native,['-v','error','-y','-i',join(root,'native.coded.wav'),'-c:a','pcm_s16le','-f','s16le',join(root,'native-decoded.raw')]);
      const ours=readFileSync(join(root,'decoded.raw')),theirs=readFileSync(join(root,'native-decoded.raw'));
      expect(ours.equals(theirs)).toBe(true);
      const frameSize=channels===1?(Number(block)-4)*2+1:Number(block)-8+1;
      expect(ours.length).toBe(Math.ceil(7777/frameSize)*frameSize*channels*2);compared++;
    }
    expect(compared).toBe(4);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses what native refuses with its exit status before creating any output, and the unported paths explicitly',async()=>{
  checkReference();const {root,ffmpeg}=await setup('edgeffmpeg-adpcm-refuse-');
  try{
    writeFileSync(join(root,'st.raw'),synth(500,2,3));writeFileSync(join(root,'mo.raw'),synth(500,1,4));writeFileSync(join(root,'six.raw'),synth(500,6,5));
    const stereo=['-f','s16le','-ar','8000','-ac','2','-i','/st.raw'],mono=['-f','s16le','-ar','8000','-ac','1','-i','/mo.raw'];
    // [label, argv, native exit status, native message fragment]
    const rows:readonly (readonly [string,readonly string[],number,string])[]=[
      ['s16le',[...stereo,'-c:a','adpcm_ima_wav','-f','s16le'],234,'s16le muxer supports only codec pcm_s16le for type audio'],
      ['u8',[...stereo,'-c:a','adpcm_ima_wav','-f','u8'],234,'u8 muxer supports only codec pcm_u8 for type audio'],
      ['alaw',[...stereo,'-c:a','adpcm_ima_wav','-f','alaw'],234,'alaw muxer supports only codec pcm_alaw for type audio'],
      ['aiff',[...stereo,'-c:a','adpcm_ima_wav','-f','aiff'],234,'Could not write header'],
      ['au',[...stereo,'-c:a','adpcm_ima_wav','-f','au'],234,'unsupported codec'],
      ['ircam',[...stereo,'-c:a','adpcm_ima_wav','-f','ircam'],234,'unsupported codec'],
      ['sox',[...stereo,'-c:a','adpcm_ima_wav','-f','sox'],234,'invalid codec; use pcm_s32le or pcm_s32be'],
      ['rso-stereo',[...stereo,'-c:a','adpcm_ima_wav','-f','rso'],183,'RSO only supports mono'],
      ['rso-mono',[...mono,'-c:a','adpcm_ima_wav','-f','rso'],176,'Not yet implemented in FFmpeg, patches welcome'],
      ['block-not-pot',[...stereo,'-c:a','adpcm_ima_wav','-block_size','48','-f','wav'],234,'block size must be power of 2'],
      ['block-not-pot-expr',[...stereo,'-c:a','adpcm_ima_wav','-block_size','1e3','-f','wav'],234,'block size must be power of 2'],
      ['block-not-pot-before-muxer',[...stereo,'-c:a','adpcm_ima_wav','-block_size','33','-f','rso'],234,'block size must be power of 2'],
      ['block-low',[...stereo,'-c:a','adpcm_ima_wav','-block_size','16','-f','wav'],222,"out of range [32 - 8192]"],
      ['block-high',[...stereo,'-c:a','adpcm_ima_wav','-block_size','16384','-f','wav'],222,"out of range [32 - 8192]"],
      ['block-max-plus',[...stereo,'-c:a','adpcm_ima_wav','-block_size','max+1','-f','wav'],222,"out of range [32 - 8192]"],
      ['block-text',[...stereo,'-c:a','adpcm_ima_wav','-block_size','abc','-f','wav'],234,'Unable to parse "block_size" option value "abc"'],
      ['block-nan',[...stereo,'-c:a','adpcm_ima_wav','-block_size','nan','-f','wav'],234,'Unable to parse "block_size" option value "nan"'],
      ['block-zero-over-zero',[...stereo,'-c:a','adpcm_ima_wav','-block_size','0/0','-f','wav'],234,'Unable to parse "block_size" option value "0/0"'],
      ['block-sqrt-negative',[...stereo,'-c:a','adpcm_ima_wav','-block_size','sqrt(-1)','-f','wav'],234,'Unable to parse "block_size" option value "sqrt(-1)"']
    ];
    for(const [label,args,status,message] of rows){
      const output=`/${label}.out`,nativeOut=join(root,`native-${label}.out`);
      const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,args),nativeOut],{encoding:'utf8',timeout:30000});
      expect(run.status,`${label} ${run.stderr}`).toBe(status);expect(run.stderr,label).toContain(message);
      const result=await ffmpeg.exec(['-y',...args,output]);
      expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(status);
      expect(existsSync(join(root,output.slice(1))),label).toBe(false);expect(result.outputs).toEqual([]);
    }
    // Native accepts these; the port refuses them explicitly (unsupported-command, exit 1) before any output.
    for(const [label,args] of [
      ['w64',[...stereo,'-c:a','adpcm_ima_wav','-f','w64']],
      ['downmix',['-f','s16le','-ar','8000','-ac','6','-i','/six.raw','-c:a','adpcm_ima_wav','-f','wav']],
      ['frames',[...stereo,'-c:a','adpcm_ima_wav','-frames:a','1','-f','wav']],
      ['asetpts',[...stereo,'-c:a','adpcm_ima_wav','-af','asetpts=N*2','-f','wav']],
      ['block-specifier',[...stereo,'-c:a','adpcm_ima_wav','-block_size:v','512','-f','wav']],
      ['unguessed-layout',['-guess_layout_max','0','-f','s16le','-ar','8000','-ac','2','-i','/st.raw','-c:a','adpcm_ima_wav','-f','wav']]
    ] as const){
      const result=await ffmpeg.exec(['-y',...args,`/${label}.out`]);
      expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(1);
      expect(result.diagnostics.at(-1)?.code,label).toBe('unsupported-command');
      expect(existsSync(join(root,`${label}.out`)),label).toBe(false);
    }
    // Compressed inputs keep their own backends' refusals: IMA WAV input does not re-encode.
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','8000','-ac','2','-i',join(root,'st.raw'),'-c:a','adpcm_ima_wav',join(root,'ima.wav')]);
    const reencode=await ffmpeg.exec(['-y','-i','/ima.wav','-map_metadata','-1','-c:a','adpcm_ima_wav','/reencode.wav']);
    expect(reencode.exitCode).toBe(1);expect(reencode.diagnostics.at(-1)).toEqual({code:'unsupported-command',message:'Unsupported IMA WAV PCM codec: adpcm_ima_wav'});
    expect(existsSync(join(root,'reencode.wav'))).toBe(false);
    // -trellis is not an implemented option: the CLI parser refuses it.
    const trellis=await ffmpeg.exec(['-y',...stereo,'-c:a','adpcm_ima_wav','-trellis','1','/trellis.wav']);
    expect(trellis.exitCode).toBe(1);expect(trellis.diagnostics.at(-1)).toEqual({code:'invalid-arguments',message:'Unsupported option: -trellis'});
    // block_size with a PCM encoder: native warns that the option was unused and encodes normally.
    const unused=await both(root,ffmpeg,[...stereo,'-c:a','pcm_s16le','-block_size','512'],'/unused.wav');
    expect(unused.native.status).toBe(0);expect(unused.result.exitCode).toBe(0);
    expect(unused.result.diagnostics.map(entry=>entry.code)).toEqual(['unused-option']);
    expect(readFileSync(unused.actualPath).equals(readFileSync(unused.nativePath))).toBe(true);
    expect(readdirSync(root).some(name=>name.endsWith('.tmp'))).toBe(false);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native whole files through the Node launcher',()=>{
  checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-adpcm-launcher-'));
  try{
    writeFileSync(join(root,'in.raw'),synth(5000,2,9));
    for(const extra of [[],['-block_size','256'],['-ac','1','-cpuflags','0']] as const){
      const args=['-f','s16le','-ar','32000','-ac','2','-i','/in.raw',...extra,'-c:a','adpcm_ima_wav'];
      const run=spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,[...args,'/native.wav'])],{encoding:'utf8',timeout:30000});expect(run.status,run.stderr).toBe(0);
      const actual=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...args,'/actual.wav'],{encoding:'utf8',timeout:30000});
      expect(actual.status,actual.stderr).toBe(0);
      expect(readFileSync(join(root,'actual.wav')).equals(readFileSync(join(root,'native.wav')))).toBe(true);
    }
    // FLAC input keeps the FLAC backend's codec refusal (the decoded-FLAC path has no adpcm_ima_wav encoder).
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','32000','-ac','2','-i',join(root,'in.raw'),join(root,'in.flac')]);
    const flac=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--flac-wasm',resolve('.build/codecs/flac/edge-flac.wasm'),'--','-y','-i','/in.flac','-c:a','adpcm_ima_wav','/flac.wav'],{encoding:'utf8',timeout:30000});
    expect(flac.status).toBe(1);expect(JSON.parse(flac.stderr.trim().split('\n').at(-1)!).diagnostics).toEqual([{code:'unsupported-command',message:'Unsupported FLAC PCM codec: adpcm_ima_wav'}]);
    expect(existsSync(join(root,'flac.wav'))).toBe(false);
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
