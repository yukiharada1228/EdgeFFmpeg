import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {synthesizeWavpack} from '../helpers/wavpack-synth.js';
import type {WavpackSynthOptions} from '../helpers/wavpack-synth.js';
// Native is the pinned reference (wavpack decoder, wv demuxer/muxer, matroska muxer). Its wavpack encoder writes the
// lossless fixtures; the hybrid (lossy) and other syntax it never writes comes from tests/helpers/wavpack-synth.ts.
const native=resolve('.build/reference/ffmpeg');
const run=(args:string[])=>spawnSync(native,['-v','error','-y',...args],{maxBuffer:1<<28});
async function setup(prefix:string){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
  return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<23,maxBufferBytes:65536,maxPendingPackets:2,maxCpuTimeMs:120000}})};
}
const multi='0.5*sin(2*PI*440*t)+0.1*(random(0)-0.5)|0.3*sin(2*PI*660*t)|0.2*(random(1)-0.5)|0.4*sin(2*PI*50*t)|0.3*sin(2*PI*330*t)*sin(t)|0.25*(random(2)-0.5)|0.2*sin(2*PI*880*t)|0.1*sin(2*PI*1000*t)';
const stereo='0.5*sin(2*PI*440*t)+0.1*(random(0)-0.5)|0.3*sin(2*PI*660*t)+0.2*(random(1)-0.5)';
const src=(exprs:string,rate:number,duration:number,format:string,layout?:string)=>`aevalsrc=exprs='${exprs}':s=${rate}:d=${duration},aformat=${format}${layout?':channel_layouts='+layout:''}`;
/** Native wavpack encoder fixtures: [name, lavfi source, encoder options]. */
const encoded:readonly (readonly [string,string,...string[]])[]=[
  ['st16',src(stereo,44100,1,'s16p')],
  ['st16c0',src(stereo,44100,0.5,'s16p'),'-compression_level','0'],
  ['st16c1',src(stereo,48000,0.5,'s16p'),'-compression_level','1'],
  ['st16c3',src(stereo,44100,0.5,'s16p'),'-compression_level','3'],
  ['st16c8',src(stereo,44100,0.5,'s16p'),'-compression_level','8'],
  ['joint0',src(stereo,44100,0.5,'s16p'),'-joint_stereo','0'],
  ['joint1',src(stereo,44100,0.5,'s16p'),'-joint_stereo','1','-compression_level','5'],
  ['mono16',src('0.6*sin(2*PI*300*t)+0.1*(random(0)-0.5)',22050,0.5,'s16p')],
  ['falsest',src('0.6*sin(2*PI*300*t)|0.6*sin(2*PI*300*t)',44100,0.5,'s16p'),'-optimize_mono','1'],
  ['u8st',src(stereo,8000,0.5,'u8p')],
  ['u8mono',src('0.6*sin(2*PI*300*t)',11025,0.5,'u8p')],
  ['s24st',src(stereo,96000,0.3,'s32p'),'-bits_per_raw_sample','24'],
  ['s24monoc8',src('0.6*sin(2*PI*300*t)+0.01*(random(0)-0.5)',48000,0.4,'s32p'),'-bits_per_raw_sample','24','-compression_level','8'],
  ['s32st',src('0.99*(random(0)-0.5)|0.9*sin(2*PI*100*t)',44100,0.4,'s32p')],
  ['s32shift',src(stereo,44100,0.4,'s16p')+',aformat=s32p'],
  ['fltst',src(stereo,44100,0.5,'fltp')],
  ['fltbig',src('3*sin(2*PI*440*t)|0.001*(random(0)-0.5)',32000,0.4,'fltp')],
  ['fltspecial',src('if(eq(mod(n,97),0),1/0,if(eq(mod(n,89),0),-1/0,if(eq(mod(n,83),0),0/0,3*sin(2*PI*440*t))))|if(eq(mod(n,10),0),-0,1e-40*n)',44100,0.3,'fltp')],
  ['m30flt',src(multi,44100,0.4,'fltp','3.0')],
  ['quad',src(multi,44100,0.4,'s16p','quad')],
  ['m51',src(multi,48000,0.4,'s16p','5.1')],
  ['m71s24',src(multi,48000,0.3,'s32p','7.1'),'-bits_per_raw_sample','24'],
  ['m50side',src(multi,44100,0.3,'s16p','5.0(side)')],
  ['m61',src(multi,48000,0.3,'s16p','6.1')],
  ['r8000',src('0.6*sin(2*PI*300*t)',8000,0.5,'s16p')],
  ['r192k',src(stereo,192000,0.2,'s32p'),'-bits_per_raw_sample','24'],
  ['r7350',src(stereo,7350,0.5,'s16p')],
  ['r37800',src('0.5*sin(2*PI*440*t)',37800,0.5,'s16p')],
  ['silent',src('0|0',44100,0.5,'s16p')],
  ['short',src(stereo,44100,0.01,'s16p'),'-frame_size','128'],
  ['bigframe',src(stereo,44100,1.2,'s32p'),'-frame_size','22050'],
  // Out-of-range floats: lrintf saturation and the long-to-int narrowing of the u8 conversion.
  ['fltrange',src('if(eq(mod(n,3),0),1e10,if(eq(mod(n,3),1),1/0,-3e9))|if(eq(mod(n,5),0),-1/0,2*sin(n))',8000,0.2,'fltp')],
];
function encode(root:string,[name,source,...extra]:readonly [string,string,...string[]]){
  const result=run(['-f','lavfi','-i',source,'-c:a','wavpack',...extra,join(root,`${name}.wv`)]);
  if(result.status!==0)throw new Error(`native wavpack encode ${name}: ${result.stderr}`);
}
/** Synthesized streams: hybrid (lossy) modes, INT32INFO/FLOATINFO/EXTRABITS combinations and container oddities. */
const synthesized:Readonly<Record<string,WavpackSynthOptions>>={
  hyb16:{seed:1,blocks:6,samples:1000,layout:'stereo',bits:16,hybrid:true},
  hyb16br:{seed:2,blocks:6,samples:1000,layout:'stereo',bits:16,hybrid:true,hybridBitrate:true},
  hyb16bal:{seed:3,blocks:6,samples:1000,layout:'stereo',bits:16,hybrid:true,hybridBitrate:true,hybridBalance:true,joint:true},
  hybmono:{seed:4,blocks:6,samples:1000,layout:'mono',bits:16,hybrid:true,hybridBitrate:true},
  hyb8:{seed:5,blocks:5,samples:700,layout:'stereo',bits:8,hybrid:true},
  hyb24:{seed:6,blocks:5,samples:900,layout:'stereo',bits:24,hybrid:true,hybridBitrate:true},
  hyb32:{seed:7,blocks:5,samples:900,layout:'stereo',bits:32,hybrid:true,int32:[0,12,0,0]},
  hyb32ones:{seed:8,blocks:5,samples:900,layout:'mono',bits:32,hybrid:true,int32:[0,0,10,0]},
  hybfloat:{seed:9,blocks:5,samples:800,layout:'stereo',bits:'float',hybrid:true,float:{flags:0x1,shift:0,maxExp:127}},
  hybfalse:{seed:10,blocks:5,samples:800,layout:'false-stereo',bits:16,hybrid:true},
  hybmulti:{seed:11,blocks:4,samples:600,layout:{blocks:['stereo','mono','stereo'],mask:0x37},bits:16,hybrid:true,hybridBitrate:true},
  float_extra:{seed:12,blocks:5,samples:800,layout:'stereo',bits:'float',float:{flags:0x1f,shift:2,maxExp:130},extraBits:true},
  float_zero:{seed:13,blocks:5,samples:800,layout:'mono',bits:'float',float:{flags:0x0c,shift:0,maxExp:20},extraBits:true},
  float_sent:{seed:21,blocks:4,samples:800,layout:'stereo',bits:'float',float:{flags:0x04,shift:1,maxExp:140},extraBits:true,oneProbability:0.35},
  int32_extra:{seed:14,blocks:5,samples:800,layout:'stereo',bits:32,int32:[6,0,0,0],extraBits:true},
  int32_dups:{seed:15,blocks:5,samples:800,layout:'stereo',bits:32,int32:[0,0,0,4]},
  shift16:{seed:16,blocks:5,samples:800,layout:'stereo',bits:16,shift:3,joint:true},
  oddities:{seed:17,blocks:5,samples:800,layout:'stereo',bits:16,oddities:true,sampleRate:37800},
  zero_blocks:{seed:18,blocks:5,samples:800,layout:'mono',bits:24,zeroBlocks:true},
  dense:{seed:19,blocks:5,samples:800,layout:'stereo',bits:24,oneProbability:0.5},
  v402:{seed:20,blocks:3,samples:500,layout:'stereo',bits:16,version:0x402,sampleRate:11025},
};
async function compare(ffmpeg:FFmpeg,root:string,input:string,args:{before?:string[];after:string[];ext:string},label:string){
  const before=args.before??[],out=`${label}.${args.ext}`;
  const expected=run([...before,'-i',join(root,input),...args.after,join(root,`native-${out}`)]);expect(expected.status,`${label}: ${expected.stderr}`).toBe(0);
  const result=await ffmpeg.exec([...before,'-i',`/${input}`,...args.after,`/${out}`]);expect(result.exitCode,`${label}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
  expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),label).toBe(true);
}
/** The outputs every fixture is compared on: s16 WAV (Native's default), f32 WAV, raw s32, framemd5, wv and Matroska copies. */
async function compareAll(ffmpeg:FFmpeg,root:string,name:string):Promise<number>{
  const input=`${name}.wv`;
  await compare(ffmpeg,root,input,{after:['-bitexact'],ext:'wav'},`${name}-wav`);
  await compare(ffmpeg,root,input,{after:['-c:a','pcm_f32le'],ext:'wav'},`${name}-fltwav`);
  await compare(ffmpeg,root,input,{before:['-f','wv'],after:['-f','s32le'],ext:'s32'},`${name}-s32`);
  await compare(ffmpeg,root,input,{after:['-f','framemd5'],ext:'md5'},`${name}-md5`);
  await compare(ffmpeg,root,input,{after:['-c','copy'],ext:'wv'},`${name}-copy`);
  await compare(ffmpeg,root,input,{after:['-c:a','copy','-bitexact'],ext:'mkv'},`${name}-mkv`);
  return 6;
}
it('matches Native decoding and stream copy of encoder-made lossless 8/16/24/32-bit and float WavPack, mono, stereo and multichannel',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-wavpack-enc-');let compared=0;
  try{
    for(const fixture of encoded){encode(root,fixture);compared+=await compareAll(ffmpeg,root,fixture[0]);}
    expect(compared).toBe(encoded.length*6);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches Native on every PCM output codec and raw format for each decoder sample format',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-wavpack-pcm-');let compared=0;
  try{
    const fixtures=['st16','u8st','s24st','s32st','fltst','fltspecial','m51','fltrange'].map(name=>encoded.find(fixture=>fixture[0]===name)!);
    for(const fixture of fixtures){
      encode(root,fixture);const name=fixture[0],input=`${name}.wv`;
      for(const format of ['u8','s16le','s24le','s32le','f32le']){await compare(ffmpeg,root,input,{after:['-f',format],ext:format},`${name}-${format}`);compared++;}
      for(const codec of ['pcm_u8','pcm_s24le','pcm_s32le']){await compare(ffmpeg,root,input,{after:['-c:a',codec],ext:'wav'},`${name}-${codec}`);compared++;}
      for(const codec of ['pcm_s32le','pcm_f32le']){await compare(ffmpeg,root,input,{after:['-f','framemd5','-c:a',codec],ext:'md5'},`${name}-md5-${codec}`);compared++;}
    }
    expect(compared).toBe(fixtures.length*10);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native on synthesized hybrid (lossy), extra-bits, INT32INFO, FLOATINFO and container-oddity streams',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-wavpack-syn-');let compared=0;
  try{
    for(const [name,options] of Object.entries(synthesized)){writeFileSync(join(root,`${name}.wv`),synthesizeWavpack(options));compared+=await compareAll(ffmpeg,root,name);}
    expect(compared).toBe(Object.keys(synthesized).length*6);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches Native on truncated, padded, corrupted and version-mismatched inputs (demuxer errors end the stream, decode errors drop the packet)',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-wavpack-err-');
  try{
    encode(root,encoded[0]!);
    const whole=readFileSync(join(root,'st16.wv')),firstBlock=whole.readUInt32LE(4)+8,zeros=(n:number)=>new Uint8Array(n);
    const corrupt=Uint8Array.from(whole);for(let i=firstBlock+40;i<firstBlock+140;i++)corrupt[i]=corrupt[i]!^0x5a;
    const badVersion=Uint8Array.from(whole);badVersion[firstBlock+8]=0x01;badVersion[firstBlock+9]=0x04;
    const variants:Record<string,Uint8Array>={
      trunc:whole.subarray(0,whole.length-300),trunc_first:whole.subarray(0,Math.floor(firstBlock/2)+firstBlock),tail100:Buffer.concat([whole,zeros(100)]),tail20:Buffer.concat([whole,zeros(20)]),
      midjunk:Buffer.concat([whole.subarray(0,firstBlock),zeros(64),whole.subarray(firstBlock)]),corrupt,bad_version:badVersion,
      // The first block removed: timestamps start at its block_idx (1024).
      cut_head:whole.subarray(firstBlock),
    };
    let compared=0;
    for(const [name,bytes] of Object.entries(variants)){
      writeFileSync(join(root,`${name}.wv`),bytes);
      await compare(ffmpeg,root,`${name}.wv`,{after:['-bitexact'],ext:'wav'},`${name}-wav`);
      await compare(ffmpeg,root,`${name}.wv`,{after:['-f','framemd5'],ext:'md5'},`${name}-md5`);
      await compare(ffmpeg,root,`${name}.wv`,{after:['-c','copy'],ext:'wv'},`${name}-copy`);
      compared+=3;
    }
    expect(compared).toBe(Object.keys(variants).length*3);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native APE tag handling: copied global metadata, -metadata, -map_metadata -1, -bitexact and Matroska tags',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-wavpack-tags-');
  try{
    expect(run(['-f','lavfi','-i',src(stereo,44100,0.4,'s16p'),'-c:a','wavpack','-metadata','title=Hello World','-metadata','artist=Some One','-metadata','Comment=x=y',join(root,'tags.wv')]).status).toBe(0);
    expect(run(['-f','lavfi','-i',src(stereo,44100,0.4,'s16p'),'-c:a','wavpack','-bitexact',join(root,'plain.wv')]).status).toBe(0);
    const cases:readonly (readonly [string,string[],string])[]=[
      ['tags.wv',['-c','copy'],'wv'],['tags.wv',['-c','copy','-bitexact'],'wv'],['tags.wv',['-c','copy','-map_metadata','-1'],'wv'],
      ['tags.wv',['-c','copy','-metadata','title=','-metadata','album=Foo'],'wv'],['tags.wv',['-c','copy','-bitexact'],'mkv'],
      ['tags.wv',['-c:a','copy','-fflags','+bitexact','-metadata','album=Foo'],'mkv'],['plain.wv',['-c','copy','-bitexact'],'wv'],
      ['plain.wv',['-f','wv','-c:a','copy','-metadata:g','genre=Rock'],'wv'],['plain.wv',[],'wav'],['tags.wv',['-f','framemd5'],'md5'],['tags.wv',['-f','s16le'],'s16'],
    ];
    for(const [index,[input,after,ext]] of cases.entries())await compare(ffmpeg,root,input,{after,ext},`tag${index}`);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('detects WavPack by wv_probe regardless of the file name and matches Native',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-wavpack-probe-');
  try{
    encode(root,encoded[3]!);copyFileSync(join(root,'st16c3.wv'),join(root,'noext'));copyFileSync(join(root,'st16c3.wv'),join(root,'audio.bin'));
    await compare(ffmpeg,root,'noext',{after:['-f','s16le'],ext:'s16'},'probe-noext');
    await compare(ffmpeg,root,'audio.bin',{before:['-f','wv','-c:a','wavpack'],after:['-c:a','copy','-f','wv'],ext:'out'},'probe-declared');
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('matches Native output through the CLI launcher',async()=>{
  const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-wavpack-cli-'));
  try{
    encode(root,encoded[21]!);writeFileSync(join(root,'hyb.wv'),synthesizeWavpack(synthesized.hyb16bal!));
    for(const [input,tail,ext] of [['m71s24.wv',['-f','s32le'],'s32'],['hyb.wv',['-bitexact'],'wav'],['hyb.wv',['-f','framemd5'],'md5'],['m71s24.wv',['-c:a','copy'],'wv'],['m71s24.wv',['-c','copy','-bitexact'],'mkv']] as const){
      const out=`cli-${input}.${ext}`,expected=run(['-i',join(root,input),...tail,join(root,`native-${out}`)]);expect(expected.status).toBe(0);
      const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y','-i',`/${input}`,...tail,`/${out}`],{encoding:'utf8',timeout:120000});
      expect(result.status,result.stderr).toBe(0);expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),out).toBe(true);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses DSD, correction data, ID3v1 and binary APE tags, encoding, unported outputs and options before any output',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-wavpack-refuse-');
  try{
    encode(root,encoded[0]!);
    const whole=readFileSync(join(root,'st16.wv'));
    const dsd=synthesizeWavpack({seed:40,blocks:2,samples:400,layout:"stereo",bits:16});
    const dsdBytes=Uint8Array.from(dsd);dsdBytes[27]=dsdBytes[27]!|0x80;
    // A correction-file block: the ID_WVC_BITSTREAM (0x0b) sub-block in place of ID_WV_BITSTREAM.
    const wvc=Uint8Array.from(synthesizeWavpack({seed:41,blocks:2,samples:400,layout:'stereo',bits:16,hybrid:true}));
    for(let at=0;at+32<=wvc.length;){const size=new DataView(wvc.buffer).getUint32(at+4,true),end=at+8+size;for(let sub=at+32;sub+2<=end;){const id=wvc[sub]!;let words=wvc[sub+1]!,head=2;if(id&0x80){words|=wvc[sub+2]!<<8|wvc[sub+3]!<<16;head=4;}if((id&0x3f)===0x0a)wvc[sub]=(id&0xc0)|0x0b;sub+=head+words*2;}at=end;}
    const id3=Buffer.concat([whole,Buffer.from('TAG'),new Uint8Array(125)]);
    const binaryItem=Buffer.concat([Buffer.from([4,0,0,0,2,0,0,0]),Buffer.from('Cover Art (Front)\0'),Buffer.from('a.jp')]);
    const footer=(flags:number)=>{const b=Buffer.alloc(32);b.write('APETAGEX');b.writeUInt32LE(2000,8);b.writeUInt32LE(binaryItem.length+32,12);b.writeUInt32LE(1,16);b.writeUInt32LE(flags,20);return b;};
    const binary=Buffer.concat([whole,binaryItem,footer(0)]);
    // Every packet fails to decode (no ENTROPY sub-block): Native exits with status 69 after writing an empty file.
    const broken=Uint8Array.from(whole);
    for(let at=0;at+32<=broken.length;){const size=new DataView(broken.buffer).getUint32(at+4,true),end=at+8+size;for(let sub=at+32;sub+2<=end;){const id=broken[sub]!;let words=broken[sub+1]!,head=2;if(id&0x80){words|=broken[sub+2]!<<8|broken[sub+3]!<<16;head=4;}if((id&0x3f)===5)broken[sub]=(id&0xc0)|0x15;sub+=head+words*2;}at=end;}
    for(const [name,bytes] of Object.entries({dsd:dsdBytes,wvc,id3,binary,broken}))writeFileSync(join(root,`${name}.wv`),bytes);
    expect(run(['-i',join(root,'dsd.wv'),'-f','s16le',join(root,'native-dsd.raw')]).status).not.toBe(0);
    expect(run(['-i',join(root,'broken.wv'),join(root,'native-broken.wav')]).status).toBe(69);
    expect(run(['-f','lavfi','-i',src(stereo,44100,0.2,'s16p'),'-c:a','wavpack','-metadata','title=T',join(root,'tagged.wv')]).status).toBe(0);
    const cases:readonly (readonly [string[],RegExp])[]=[
      [['-i','/dsd.wv','-f','s16le','/o1.raw'],/DSD/],[['-i','/wvc.wv','-f','s16le','/o2.raw'],/correction/],[['-i','/id3.wv','-c','copy','/o3.wv'],/ID3v1/],
      [['-i','/binary.wv','-c','copy','/o4.wv'],/Binary APE/],[['-i','/st16.wv','/o5.wv'],/wavpack encoder/],[['-i','/st16.wv','-c:a','wavpack','-f','wv','/o6.wv'],/wavpack encoder/],
      [['-i','/st16.wv','-c:a','copy','/o7.wav'],/stream copy/],[['-i','/st16.wv','-ac','1','/o8.wav'],/conversion/],[['-i','/st16.wv','-ar','8000','/o9.wav'],/conversion/],
      [['-i','/st16.wv','-c','copy','/o10.mkv'],/bitexact/],[['-i','/st16.wv','-c','copy','-bitexact','/o11.mka'],/matroska muxer/],[['-i','/st16.wv','-c','copy','-f','webm','/o12.webm'],/matroska muxer/],
      [['-i','/broken.wv','/o13.wav'],/max_error_rate/],[['-i','/st16.wv','-c','copy','-metadata','creation_time=2020-01-01','/o14.wv'],/creation_time/],
      [['-cpuflags','0','-i','/st16.wv','/o15.wav'],/global option/],[['-i','/tagged.wv','/o16.wav'],/RIFF INFO/],[['-i','/st16.wv','-c:a','pcm_s16be','-f','wav','/o17.wav'],/codec/],
      [['-i','/st16.wv','-f','s16le','-c:a','pcm_s32le','/o18.raw'],/must match/],[['-i','/st16.wv','-af','volume=2','/o19.wav'],/option/],
      [['-f','wv','-i','/st16.wv','-c','copy','-map_chapters','0','/o20.wv'],/chapters/],
    ];
    for(const [args,pattern] of cases){
      const output=args.at(-1)!,result=await ffmpeg.exec(args);
      expect(result.exitCode,`${args.join(' ')}: ${JSON.stringify(result.diagnostics)}`).not.toBe(0);
      expect(result.diagnostics.map(d=>d.message).join('\n'),args.join(' ')).toMatch(pattern);
      expect(existsSync(join(root,output.slice(1))),output).toBe(false);
    }
    expect(statSync(join(root,'st16.wv')).size).toBe(whole.length);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
