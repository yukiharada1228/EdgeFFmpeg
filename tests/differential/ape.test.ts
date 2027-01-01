import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {FFprobe,createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {nativeProbe,normalizeAddresses} from '../helpers/ffprobe-cases.js';
// Native is the pinned reference (ape demuxer and decoder, flac encoder and muxer, PCM muxers). The Monkey's Audio
// fixtures come from the Monkey's Audio SDK encoder (tests/fixtures/ape/generate.mjs, file version 3990) and from the
// FFmpeg FATE suite (tests/fixtures/ape/fate/extract.mjs: versions 3.80-3.94, 24-bit interim-mode files).
const native=resolve('.build/reference/ffmpeg');
const fixtureDir=resolve('tests/fixtures/ape'),fateDir=join(fixtureDir,'fate');
const encoded=readdirSync(fixtureDir).filter(name=>name.endsWith('.ape')).sort();
const fate=readdirSync(fateDir).filter(name=>name.endsWith('.ape')).sort();
const run=(args:string[])=>spawnSync(native,['-v','error','-y',...args],{maxBuffer:1<<28});
async function setup(prefix:string,maxBufferBytes=65536){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:maxBufferBytes});
  for(const name of encoded)copyFileSync(join(fixtureDir,name),join(root,name));
  for(const name of fate)copyFileSync(join(fateDir,name),join(root,name));
  return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:Math.max(1<<23,maxBufferBytes*16),maxBufferBytes,maxPendingPackets:2,maxCpuTimeMs:120000}})};
}
async function compare(ffmpeg:FFmpeg,root:string,input:string,args:{before?:readonly string[];after:readonly string[];ext:string},label:string){
  const before=args.before??[],out=`${label}.${args.ext}`;
  const expected=run([...before,'-i',join(root,input),...args.after,join(root,`native-${out}`)]);expect(expected.status,`${label}: ${expected.stderr}`).toBe(0);
  const result=await ffmpeg.exec([...before,'-i',`/${input}`,...args.after,`/${out}`]);expect(result.exitCode,`${label}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
  expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),label).toBe(true);
}
/** Like compare, where Native may also fail: flac_encode_init refuses the 73728-sample first frames of extra high (and
 * pre-3930 normal) files with EINVAL; the port must fail with the same status and leave no output. */
async function compareStatus(ffmpeg:FFmpeg,root:string,input:string,after:readonly string[],ext:string,label:string):Promise<boolean>{
  const out=`${label}.${ext}`,expected=run(['-i',join(root,input),...after,join(root,`native-${out}`)]);
  if(expected.status===0){await compare(ffmpeg,root,input,{after,ext},label);return true;}
  const result=await ffmpeg.exec(['-i',`/${input}`,...after,`/${out}`]);
  expect(result.exitCode,`${label}: ${JSON.stringify(result.diagnostics)}`).toBe(expected.status);
  expect(expected.stderr.toString(),label).toMatch(/invalid block size: 73728/);
  expect(result.diagnostics.map(d=>d.message).join('\n'),label).toMatch(/invalid block size: 73728/);
  expect(existsSync(join(root,out)),label).toBe(false);
  return false;
}
const tagged=(name:string)=>name.includes('tagged');
/** The outputs every fixture is compared on: s16 WAV (Native's default codec), raw s32, framemd5 and FLAC with and without -bitexact. */
const failedFlac:string[]=[];
async function compareAll(ffmpeg:FFmpeg,root:string,input:string):Promise<number>{
  const name=input.replace(/\.ape$/,'');
  await compare(ffmpeg,root,input,{after:['-bitexact',...(tagged(input)?['-map_metadata','-1']:[])],ext:'wav'},`${name}-wav`);
  await compare(ffmpeg,root,input,{after:['-f','s32le'],ext:'s32'},`${name}-s32`);
  await compare(ffmpeg,root,input,{after:['-f','framemd5'],ext:'md5'},`${name}-md5`);
  const encoded=await compareStatus(ffmpeg,root,input,[],'flac',`${name}-flac`);
  expect(await compareStatus(ffmpeg,root,input,['-c:a','flac','-bitexact'],'flac',`${name}-flacbe`)).toBe(encoded);
  if(!encoded)failedFlac.push(input);
  return 5;
}
it('matches Native on encoder-made version 3990 files at every compression level, 8/16/24-bit, mono, stereo, pseudo-stereo, silence and interim mode',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-ape-enc-');let compared=0;
  try{
    failedFlac.length=0;
    for(const input of encoded)compared+=await compareAll(ffmpeg,root,input);
    expect(encoded.length).toBe(25);expect(compared).toBe(encoded.length*5);expect(failedFlac).toEqual([]);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches Native on FATE samples: file versions 3800-3940 (bit table, 0000/3860/3900/3930 entropy coders, 3800/3930 predictors), truncated frames and 24-bit interim mode',async()=>{
  // Files before 3930 decode a whole frame (up to 73728 samples) per call: framemd5 needs it as one buffer.
  const {root,ffmpeg}=await setup('edgeffmpeg-ape-fate-',1<<20);let compared=0;
  try{
    failedFlac.length=0;
    for(const input of fate)compared+=await compareAll(ffmpeg,root,input);
    expect(fate.length).toBe(13);expect(compared).toBe(fate.length*5);
    expect(failedFlac).toEqual(['mac380-c4000.ape','mac388-c4000.ape','mac391b1-c2000.ape']);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches Native on every PCM output codec and raw format for u8p, s16p and s32p decoder output',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-ape-pcm-');let compared=0;
  try{
    const inputs=['u8-stereo-c2000.ape','u8-mono-c4000.ape','s16-stereo-c3000.ape','s24-stereo-c2000.ape','s24-extreme-c4000.ape'];
    for(const input of inputs){
      const name=input.replace(/\.ape$/,'');
      for(const format of ['u8','s16le','s24le','s32le','f32le','f64le','s16be']){await compare(ffmpeg,root,input,{after:['-f',format],ext:format},`${name}-${format}`);compared++;}
      for(const codec of ['pcm_u8','pcm_s24le','pcm_s32le','pcm_f32le','pcm_alaw','pcm_mulaw']){await compare(ffmpeg,root,input,{after:['-c:a',codec],ext:'wav'},`${name}-${codec}`);compared++;}
      await compare(ffmpeg,root,input,{after:[],ext:'aiff'},`${name}-aiff`);await compare(ffmpeg,root,input,{after:[],ext:'au'},`${name}-au`);compared+=2;
      for(const codec of ['pcm_s32le','pcm_f32le','pcm_u8']){await compare(ffmpeg,root,input,{after:['-f','framemd5','-c:a',codec],ext:'md5'},`${name}-md5-${codec}`);compared++;}
    }
    expect(compared).toBe(inputs.length*18);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native input seeking (ape_read_seek to the preceding frame, then the accurate-seek trim) and recording limits on WAV, framemd5 and FLAC',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-ape-seek-');let compared=0;
  try{
    // [input, input -ss values]: several Monkey's Audio frames (73728 blocks), the 4608-sample decode split, whole-frame
    // decoding before 3930 (9216-block frames) and seeks exactly on frame and split boundaries or past the end.
    const cases:readonly (readonly [string,readonly string[]])[]=[
      ['s16-frames-c2000.ape',['0','0.05','0.104490','1.671837','1.7','2.5','3.62','10']],
      ['s16-frames-mono-c1000.ape',['0.3','9.216','9.5','18.7']],
      ['s24-frames-c3000.ape',['0.0001','1.536','1.6']],
      ['s16-stereo-c5000.ape',['0.1','0.279']],
      ['mac380-c2000.ape',['0.2','0.209','0.5']],
      ['mac394b1-c2000.ape',['0.15']],
      ['u8-mono-c4000.ape',['0.3']],
    ];
    for(const [input,seeks] of cases){
      const name=input.replace(/\.ape$/,'');
      for(const seek of seeks){
        await compare(ffmpeg,root,input,{before:['-ss',seek],after:['-bitexact'],ext:'wav'},`${name}-ss${seek}-wav`);
        await compare(ffmpeg,root,input,{before:['-ss',seek],after:['-f','framemd5'],ext:'md5'},`${name}-ss${seek}-md5`);
        await compare(ffmpeg,root,input,{before:['-ss',seek],after:['-bitexact'],ext:'flac'},`${name}-ss${seek}-flac`);
        compared+=3;
      }
    }
    // Recording limits: input -t/-to, with a seek, output -t and frame limits.
    const limits:readonly (readonly [string,readonly string[],readonly string[]])[]=[
      ['s16-frames-c2000.ape',['-t','0.5'],[]],['s16-frames-c2000.ape',['-ss','1','-t','0.9'],[]],['s16-frames-c2000.ape',['-to','1.2'],[]],
      ['s16-frames-c2000.ape',['-ss','0.7','-to','2'],[]],['s16-frames-c2000.ape',[],['-t','0.25']],['s24-frames-c3000.ape',['-ss','0.4'],['-t','0.6']],
      ['s16-frames-mono-c1000.ape',['-t','3.3333'],[]],
    ];
    for(const [index,[input,before,after]] of limits.entries()){
      await compare(ffmpeg,root,input,{before,after:[...after,'-bitexact'],ext:'wav'},`limit${index}-wav`);
      await compare(ffmpeg,root,input,{before,after:[...after,'-f','framemd5'],ext:'md5'},`limit${index}-md5`);
      await compare(ffmpeg,root,input,{before,after:[...after,'-bitexact'],ext:'flac'},`limit${index}-flac`);
      compared+=3;
    }
    for(const frames of ['1','3','40']){await compare(ffmpeg,root,'s16-frames-c2000.ape',{after:['-frames:a',frames,'-f','framemd5'],ext:'md5'},`frames${frames}`);compared++;}
    await compare(ffmpeg,root,'s16-frames-c2000.ape',{before:['-ss','0.5'],after:['-frames:a','2','-bitexact'],ext:'wav'},'frames-ss');compared++;
    expect(compared).toBe(cases.reduce((sum,[,seeks])=>sum+seeks.length*3,0)+limits.length*3+4);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
/** An APEv2 tag (footer only, or with a header) of text items, appended as Monkey's Audio writes it. */
function apeTag(items:readonly (readonly [string,Uint8Array|string,number?])[],withHeader=false):Uint8Array{
  const body=Buffer.concat(items.map(([key,value,flags])=>{const bytes=typeof value==='string'?Buffer.from(value,'utf8'):Buffer.from(value),head=Buffer.alloc(8);head.writeUInt32LE(bytes.length,0);head.writeUInt32LE(flags??0,4);return Buffer.concat([head,Buffer.from(key+'\0','latin1'),bytes]);}));
  const block=(flags:number)=>{const b=Buffer.alloc(32);b.write('APETAGEX');b.writeUInt32LE(2000,8);b.writeUInt32LE(body.length+32,12);b.writeUInt32LE(items.length,16);b.writeUInt32LE(flags,20);return b;};
  return Buffer.concat([...(withHeader?[block(0xa0000000)]:[]),body,block(withHeader?0x80000000:0)]);
}
it('matches Native APEv2 tag handling: FLAC VORBIS_COMMENT (ff_metadata_conv, av_dict_set replacement, encoder), -metadata, -map_metadata -1 and -bitexact',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-ape-tags-');let compared=0;
  try{
    const plain=readFileSync(join(root,'s16-stereo-c2000.ape'));
    writeFileSync(join(root,'dict.ape'),Buffer.concat([plain,apeTag([['Artist','First'],['Title','Tïtle ✓'],['artist','Second'],['Comment','note'],['encoder','Monkey'],['Empty',''],['Nul','a\0b'],['ALBUMARTIST','x'],['Track','3/9']],true)]));
    writeFileSync(join(root,'footer.ape'),Buffer.concat([plain,apeTag([['Year','2027'],['Genre','Noise']])]));
    const cases:readonly (readonly [string,string[],string])[]=[
      ['s16-tagged-c2000.ape',[],'flac'],['s16-tagged-c2000.ape',['-bitexact'],'flac'],['s16-tagged-c2000.ape',['-map_metadata','-1'],'flac'],
      ['s16-tagged-c2000.ape',['-metadata','album=Other','-metadata','Title='],'flac'],['s16-tagged-c2000.ape',['-map_metadata','-1','-bitexact'],'wav'],
      ['s16-tagged-c2000.ape',['-f','framemd5'],'md5'],['s16-tagged-c2000.ape',['-metadata:g','genre=Rock','-f','s16le'],'s16'],
      ['dict.ape',[],'flac'],['dict.ape',['-fflags','+bitexact'],'flac'],['dict.ape',['-f','s32le'],'s32'],['footer.ape',['-compression_level','8'],'flac'],
      ['footer.ape',['-compression_level','0','-metadata','encoder=mine'],'flac'],['footer.ape',['-lpc_type','fixed'],'flac'],
    ];
    for(const [index,[input,after,ext]] of cases.entries()){await compare(ffmpeg,root,input,{after,ext},`tag${index}`);compared++;}
    expect(compared).toBe(cases.length);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches Native on truncated, padded and corrupted inputs (short frames and decode errors drop the packet, demuxer errors end the stream)',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-ape-err-');let compared=0;
  try{
    const frames=readFileSync(join(root,'s16-frames-c2000.ape')),single=readFileSync(join(root,'s16-stereo-c4000.ape')),s24=readFileSync(join(root,'s24-stereo-c5000.ape'));
    const corrupt=(bytes:Uint8Array,from:number,to:number)=>{const copy=Uint8Array.from(bytes);for(let i=from;i<to;i++)copy[i]=copy[i]!^0x5a;return copy;};
    const variants:Record<string,Uint8Array>={
      trunc_mid:frames.subarray(0,Math.floor(frames.length*0.6)),trunc_last:frames.subarray(0,frames.length-999),trunc_single:single.subarray(0,Math.floor(single.length/2)),
      tail13:Buffer.concat([frames,new Uint8Array(13)]),tail4096:Buffer.concat([single,new Uint8Array(4096)]),
      corrupt_end:corrupt(single,single.length-3000,single.length-2900),corrupt_s24:corrupt(s24,s24.length-6000,s24.length-5990),
      odd_size:Buffer.concat([single.subarray(0,single.length-1)]),
    };
    for(const [name,bytes] of Object.entries(variants)){
      writeFileSync(join(root,`${name}.ape`),bytes);
      await compare(ffmpeg,root,`${name}.ape`,{after:['-bitexact'],ext:'wav'},`${name}-wav`);
      await compare(ffmpeg,root,`${name}.ape`,{after:['-f','framemd5'],ext:'md5'},`${name}-md5`);
      await compare(ffmpeg,root,`${name}.ape`,{after:['-bitexact'],ext:'flac'},`${name}-flac`);
      compared+=3;
    }
    expect(compared).toBe(Object.keys(variants).length*3);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('detects Monkey\'s Audio by ape_probe regardless of the file name and accepts -f ape and -c:a ape',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-ape-probe-');
  try{
    copyFileSync(join(root,'s16-stereo-c1000.ape'),join(root,'noext'));copyFileSync(join(root,'s16-stereo-c1000.ape'),join(root,'audio.wav.bin'));
    await compare(ffmpeg,root,'noext',{after:['-f','s16le'],ext:'s16'},'probe-noext');
    await compare(ffmpeg,root,'audio.wav.bin',{before:['-f','ape','-c:a','ape'],after:['-c:a','pcm_s24le','-f','wav'],ext:'out'},'probe-declared');
    await compare(ffmpeg,root,'noext',{after:['-map','0:a:0','-vn','-sn'],ext:'flac'},'probe-map');
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('matches Native ffprobe -show_format -show_streams (APE tags, duration, frame count, decoder sample format) on every fixture',async()=>{
  const {root}=await setup('edgeffmpeg-ape-ffprobe-');
  try{
    const node=new FFprobe({filesystem:await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:4096}),maxReadBytes:65536});
    const requests:string[][]=[];
    for(const name of [...encoded,...fate])requests.push(['-v','error','-show_format','-show_streams',name]);
    for(const name of ['s16-tagged-c2000.ape','mac380-c2000.ape','u8-mono-c4000.ape','24bit-interim-stereo.ape'])requests.push(['-v','error','-of','json','-show_format','-show_streams',name],['-v','error','-f','ape','-of','flat','-show_streams',name]);
    const mismatches:string[]=[];
    for(const args of requests){
      const expected=nativeProbe(root,args),ours=await node.exec(args);
      if(expected.status!==ours.exitCode)mismatches.push(`${args.join(' ')}: exit ${expected.status} vs ${ours.exitCode}: ${ours.stderr}`);
      else if(!Buffer.from(ours.stdout).equals(expected.stdout))mismatches.push(`${args.join(' ')}\n--native--\n${expected.stdout.toString('latin1')}\n--ours--\n${Buffer.from(ours.stdout).toString('latin1')}`);
      else if(normalizeAddresses(expected.stderr)!==normalizeAddresses(ours.stderr))mismatches.push(`${args.join(' ')}: stderr ${JSON.stringify(expected.stderr)} vs ${JSON.stringify(ours.stderr)}`);
    }
    expect(mismatches.slice(0,4).join('\n\n'),`${mismatches.length} mismatches`).toBe('');
    expect(requests.length).toBe(encoded.length+fate.length+8);
    // Refusals: a cover art item (Native adds an attached picture stream) and a leading ID3v2 tag (Native fails on it
    // too): exit 1, no stdout, a reason.
    const plain=readFileSync(join(root,'s16-stereo-c2000.ape'));
    writeFileSync(join(root,'id3.ape'),Buffer.concat([Buffer.from('ID3'),Buffer.from([4,0,0,0,0,0,0]),plain]));
    writeFileSync(join(root,'cover.ape'),Buffer.concat([plain,apeTag([['Cover Art (Front)',Buffer.concat([Buffer.from('a.jpg\0'),Buffer.from([0xff,0xd8,0xff,0xd9])]),2]])]));
    for(const [name,status] of [['id3.ape',1],['cover.ape',0]] as const){
      expect(nativeProbe(root,['-v','error','-show_streams',name]).status,name).toBe(status);
      const result=await node.exec(['-v','error','-show_streams','-show_format',name]);
      expect(result.exitCode,name).toBe(1);expect(result.stdout.length,name).toBe(0);expect(result.error?.code,name).toBe('unsupported-command');expect(result.stderr,name).toMatch(/not (supported|implemented)/);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches Native output through the CLI launchers',async()=>{
  const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-ape-cli-'));
  try{
    for(const name of ['s16-frames-c2000.ape','s24-extreme-c2000.ape','s16-tagged-c2000.ape'])copyFileSync(join(fixtureDir,name),join(root,name));
    copyFileSync(join(fateDir,'mac388-c2000.ape'),join(root,'mac388-c2000.ape'));
    for(const [input,head,tail,ext] of [['s16-frames-c2000.ape',['-ss','1.2'],['-f','framemd5'],'md5'],['s24-extreme-c2000.ape',[],['-f','s32le'],'s32'],['s16-tagged-c2000.ape',[],['-bitexact'],'flac'],['mac388-c2000.ape',[],['-bitexact'],'wav']] as const){
      const out=`cli-${input}.${ext}`,expected=run([...head,'-i',join(root,input),...tail,join(root,`native-${out}`)]);expect(expected.status).toBe(0);
      const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...head,'-i',`/${input}`,...tail,`/${out}`],{encoding:'utf8',timeout:120000});
      expect(result.status,result.stderr).toBe(0);expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),out).toBe(true);
    }
    const probe=spawnSync(process.execPath,['tools/cli/ffprobe.mjs','--root',root,'--','-v','error','-show_format','-show_streams','/s16-tagged-c2000.ape'],{timeout:120000});
    const expected=nativeProbe(root,['-v','error','-show_format','-show_streams','/s16-tagged-c2000.ape'.slice(1)]);
    expect(probe.status,probe.stderr?.toString()).toBe(0);
    expect(probe.stdout.toString('latin1').replace('filename=/s16-tagged-c2000.ape','filename=s16-tagged-c2000.ape')).toBe(expected.stdout.toString('latin1'));
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses unported inputs, outputs and options before any output',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-ape-refuse-');
  try{
    const plain=readFileSync(join(root,'s16-stereo-c2000.ape')),old=readFileSync(join(root,'mac380-c2000.ape'));
    const binary=Buffer.concat([plain,apeTag([['Cover Art (Front)',Buffer.concat([Buffer.from('a.jpg\0'),Buffer.from([0xff,0xd8,0xff,0xd9])]),2]])]);
    const id3=Buffer.concat([Buffer.from('ID3'),Buffer.from([4,0,0,0,0,0,0]),plain]);
    // Version 3800 at compression level 1000 (filter_fast_3320): no Native-verified sample exists.
    const fast=Uint8Array.from(old);fast[6]=0xe8;fast[7]=0x03;
    // Three channels: ape_decode_init fails ("Only mono and stereo is supported").
    const three=Uint8Array.from(plain);new DataView(three.buffer).setUint16(70,3,true);
    // The single frame fully corrupted: every packet fails to decode and Native exits with status 69.
    const broken=Uint8Array.from(plain);for(let i=200;i<broken.length;i++)broken[i]=broken[i]!^0xa5;
    for(const [name,bytes] of Object.entries({binary,id3,fast,three,broken}))writeFileSync(join(root,`${name}.ape`),bytes);
    expect(run(['-i',join(root,'broken.ape'),join(root,'native-broken.wav')]).status).toBe(69);
    expect(run(['-i',join(root,'three.ape'),join(root,'native-three.wav')]).status).not.toBe(0);
    const cases:readonly (readonly [string[],RegExp])[]=[
      [['-i','/binary.ape','-f','s16le','/o1.raw'],/Binary APE/],[['-i','/id3.ape','/o2.wav'],/ID3v2/],[['-i','/fast.ape','/o3.wav'],/compression level 1000/],
      [['-i','/three.ape','/o4.wav'],/mono and stereo/],[['-i','/broken.ape','/o5.wav'],/max_error_rate/],[['-i','/s16-tagged-c2000.ape','/o6.wav'],/metadata for the wav muxer/],
      [['-i','/s16-stereo-c2000.ape','-c:a','copy','/o7.wav'],/stream copy/],[['-i','/s16-stereo-c2000.ape','-c:a','flac','/o8.wav'],/flac muxer only/],
      [['-i','/s16-stereo-c2000.ape','-ac','1','/o9.wav'],/conversion/],[['-i','/s16-stereo-c2000.ape','-ar','8000','/o10.flac'],/conversion/],
      [['-i','/s16-stereo-c2000.ape','-af','volume=2','/o11.wav'],/filters/],[['-i','/s16-stereo-c2000.ape','-ss','0.1','/o12.wav'],/output -ss/],
      [['-max_samples','all','-i','/s16-stereo-c2000.ape','/o13.wav'],/max_samples/],[['-i','/s16-stereo-c2000.ape','-c:a','pcm_s16le','/o14.flac'],/flac encoder/],
      [['-i','/s16-stereo-c2000.ape','-compression_level','3','/o15.wav'],/requires FLAC output/],[['-i','/s16-stereo-c2000.ape','-lpc_type','cholesky','/o16.flac'],/Cholesky/],
      [['-i','/s16-stereo-c2000.ape','-metadata','creation_time=2020-01-01','/o17.flac'],/creation_time/],[['-cpuflags','0','-i','/s16-stereo-c2000.ape','/o18.wav'],/global option/],
      [['-i','/s16-stereo-c2000.ape','-frames:a','1','/o19.flac'],/Frame limits/],[['-i','/s16-stereo-c2000.ape','-an','/o20.wav'],/without its audio/],
      [['-ss','-1','-i','/s16-stereo-c2000.ape','/o21.wav'],/Negative/],[['-i','/s16-stereo-c2000.ape','-t','0','/o22.flac'],/selects no samples/],
    ];
    // A first frame of one sample after the seek: flac_encode_init fails with EINVAL (status 234) in both.
    expect(run(['-ss','0.2799','-i',join(root,'s16-stereo-c5000.ape'),join(root,'native-one.flac')]).status).toBe(234);
    const one=await ffmpeg.exec(['-ss','0.2799','-i','/s16-stereo-c5000.ape','/one.flac']);
    expect(one.exitCode).toBe(234);expect(one.diagnostics.map(d=>d.message).join('\n')).toMatch(/invalid block size: 1/);expect(existsSync(join(root,'one.flac'))).toBe(false);
    for(const [args,pattern] of cases){
      const output=args.at(-1)!,result=await ffmpeg.exec(args);
      expect(result.exitCode,`${args.join(' ')}: ${JSON.stringify(result.diagnostics)}`).not.toBe(0);
      expect(result.diagnostics.map(d=>d.message).join('\n'),args.join(' ')).toMatch(pattern);
      expect(existsSync(join(root,output.slice(1))),output).toBe(false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
