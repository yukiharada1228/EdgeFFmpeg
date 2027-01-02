import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {dtsFrameSizes,dtsTo14,dtsToLe,synthesizeDts} from '../helpers/dts-synth.js';
import type {DtsSynthOptions} from '../helpers/dts-synth.js';
// Native is the pinned arm64 reference at its default cpuflags: the float path reproduces its NEON synthesis filter,
// 32-point inverse MDCT (NEON FFT16) and LFE interpolation, and the NEON float->s16 conversion; -bitexact selects the
// integer path. No case pins -cpuflags.
const native=resolve('.build/reference/ffmpeg');
const run=(args:string[])=>spawnSync(native,['-v','error','-y',...args],{maxBuffer:1<<28});
async function setup(prefix:string){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
  return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:65536,maxPendingPackets:2,maxCpuTimeMs:120000}})};
}
const channelExprs='0.5*sin(2*PI*(220+110*mod(0,7))*t)*sin(3*t)+0.2*(random(0)-0.5)|0.4*sin(2*PI*330*t)+0.3*(random(1)-0.5)*gt(mod(t,0.5),0.25)|0.3*sin(2*PI*550*t)|0.25*(random(2)-0.5)|0.5*sin(2*PI*90*t)*lt(mod(t,0.3),0.05)|0.6*sin(2*PI*40*t)';
/** Native dca encoder fixtures (core only, 16-bit big-endian, 512-sample frames): every layout it writes, the sample rates
 * from 8 to 48 kHz, low and high bit rates, and its ADPCM mode. */
const encoded:readonly (readonly [string,string,number,string,...string[]])[]=[
  ['mono48','mono',48000,'256k'],['stereo44','stereo',44100,'768k'],['quad48','quad(side)',48000,'1411.2k'],['c50_32','5.0(side)',32000,'1411.2k'],
  ['c51_48','5.1(side)',48000,'1411.2k'],['c51_44','5.1(side)',44100,'768k'],['stereo22','stereo',22050,'192k'],['mono8','mono',8000,'64k'],
  ['stereo_adpcm','stereo',48000,'1411.2k','-dca_adpcm','1'],['c51_adpcm','5.1(side)',48000,'1411.2k','-dca_adpcm','1'],['stereo11','stereo',11025,'128k'],
  ['c51_12','5.1(side)',12000,'256k'],['stereo16_adpcm','stereo',16000,'256k','-dca_adpcm','1'],['quad24','quad(side)',24000,'512k'],
];
function encode(root:string,[name,layout,rate,bitrate,...extra]:readonly [string,string,number,string,...string[]],duration=0.6){
  // The experimental Native encoder occasionally dies from a signal in its ADPCM mode (SIGBUS, no output); a rerun
  // produces the deterministic stream.
  for(let attempt=0;;attempt++){
    const result=run(['-f','lavfi','-i',`aevalsrc=exprs='${channelExprs}':s=${rate}:d=${duration},aformat=channel_layouts=${layout}`,'-c:a','dca','-strict','-2','-b:a',bitrate,...extra,join(root,`${name}.dts`)]);
    if(result.status===0)return;
    if(result.signal===null||attempt>=4)throw new Error(`native dca encode ${name}: ${result.status} ${result.signal} ${result.stderr}`);
  }
}
/** Synthesized core streams for the syntax the Native encoder never writes. */
const synthesized:Readonly<Record<string,DtsSynthOptions>>={
  huff_stereo:{seed:1,frames:10,amode:2,lfe:0,srCode:13,huffman:0.9,transient:0.5,quiet:6},
  huff_c50_lfe64:{seed:2,frames:8,amode:9,lfe:2,srCode:13,huffman:0.7,vq:0.5,joint:0.5,prediction:0.3,maxAbits:14,quiet:6},
  lfe128_30:{seed:3,frames:8,amode:5,lfe:1,srCode:8,huffman:0.5,maxAbits:12,quiet:6},
  mono_blocks:{seed:4,frames:10,amode:0,lfe:0,srCode:3,huffman:0.2,maxAbits:7,crc:true,syncSsf:true,drc:true,ts:true,aux:true},
  dualmono:{seed:5,frames:8,amode:1,lfe:2,srCode:12,huffman:0.5,maxAbits:16,quiet:8,filterPerfect:1},
  sumdiff:{seed:6,frames:8,amode:3,lfe:0,srCode:13,huffman:0.5,maxAbits:12,quiet:6,sumdiffFront:true},
  ltrt:{seed:7,frames:8,amode:4,lfe:0,srCode:7,huffman:0.5,maxAbits:12,quiet:6,filterPerfect:'mixed'},
  c21:{seed:8,frames:8,amode:6,lfe:2,srCode:13,huffman:0.6,joint:0.6,maxAbits:12,quiet:6},
  c31:{seed:9,frames:8,amode:7,lfe:0,srCode:11,huffman:0.6,vq:0.6,maxAbits:12,quiet:6,predictorHistory:false},
  c22_surround:{seed:10,frames:8,amode:8,lfe:2,srCode:13,huffman:0.5,maxAbits:12,quiet:6,sumdiffFront:true,sumdiffSurround:true},
  c50_sumdiff:{seed:11,frames:8,amode:9,lfe:0,srCode:6,huffman:0.5,maxAbits:10,quiet:6,sumdiffSurround:true,crc:true},
  lossless_br:{seed:12,frames:8,amode:2,lfe:0,srCode:13,brCode:31,huffman:0.5,maxAbits:20,quiet:10},
  blocks32:{seed:13,frames:6,amode:2,lfe:2,srCode:13,npcmblocks:32,huffman:0.5,maxAbits:10,quiet:6},
  blocks8:{seed:14,frames:12,amode:5,lfe:2,srCode:2,npcmblocks:8,huffman:0.5,maxAbits:12,quiet:6,syncSsf:true},
  xch_absent:{seed:15,frames:8,amode:9,lfe:2,srCode:13,huffman:0.5,maxAbits:10,quiet:6,extAudio:0},
};
async function compare(ffmpeg:FFmpeg,root:string,input:string,args:{before?:string[];after:string[];ext:string},label:string){
  const before=args.before??[],out=`${label}.${args.ext}`;
  const expected=run([...before,'-i',join(root,input),...args.after,join(root,`native-${out}`)]);expect(expected.status,`${label}: ${expected.stderr}`).toBe(0);
  const result=await ffmpeg.exec([...before,'-i',`/${input}`,...args.after,`/${out}`]);expect(result.exitCode,`${label}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
  expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),label).toBe(true);
}
it('matches Native decoding of encoder-made DTS to f32le, s16le, s32le, WAV and framemd5 on the float and bitexact paths',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-dts-enc-');let compared=0;
  try{
    for(const fixture of encoded){
      encode(root,fixture);const name=fixture[0],input=`${name}.dts`;
      await compare(ffmpeg,root,input,{after:['-f','f32le'],ext:'f32'},`${name}-f32`);
      await compare(ffmpeg,root,input,{after:['-f','s16le'],ext:'s16'},`${name}-s16`);
      await compare(ffmpeg,root,input,{before:['-bitexact'],after:['-f','s32le'],ext:'s32'},`${name}-bitexact-s32`);
      await compare(ffmpeg,root,input,{before:['-f','dts','-flags','+bitexact'],after:['-bitexact'],ext:'wav'},`${name}-bitexact-wav`);
      await compare(ffmpeg,root,input,{after:['-c:a','pcm_f32le','-bitexact'],ext:'wav'},`${name}-fltwav`);
      await compare(ffmpeg,root,input,{after:['-f','framemd5'],ext:'md5'},`${name}-framemd5`);
      compared+=6;
    }
    expect(compared).toBe(encoded.length*6);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native sample format conversions and listings: s32le/s16le/f32le from both paths, s32 WAV, framecrc and framemd5 of every PCM codec',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-dts-fmt-');let compared=0;
  try{
    encode(root,encoded[5]!);writeFileSync(join(root,'loud.dts'),synthesizeDts({...synthesized.huff_stereo!,seed:51,quiet:2}));
    for(const input of ['c51_44.dts','loud.dts']){
      for(const [label,before,after,ext] of [
        ['flt-s32',[],['-f','s32le'],'s32'],['fix-s16',['-bitexact'],['-f','s16le'],'s16'],['fix-f32',['-bitexact'],['-f','f32le'],'f32'],
        ['flt-s32wav',[],['-c:a','pcm_s32le','-bitexact'],'wav'],['fix-f32wav',['-bitexact'],['-c:a','pcm_f32le'],'wav'],
        ['crc',[],['-f','framecrc'],'crc'],['md5-s32',[],['-c:a','pcm_s32le','-f','framemd5'],'md5'],['md5-f32',['-bitexact'],['-c:a','pcm_f32le','-f','framemd5','-bitexact'],'md5'],
        ['crc-fix',['-flags','bitexact'],['-f','framecrc'],'crc'],
      ] as const){await compare(ffmpeg,root,input,{before:['-f','dts',...before],after:[...after],ext},`${input}-${label}`);compared++;}
    }
    expect(compared).toBe(18);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native on synthesized Huffman, VQ, ADPCM, joint intensity, transient, sum/difference, LFE 64x/128x and frame-size streams',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-dts-syn-');let compared=0;
  try{
    for(const [name,options] of Object.entries(synthesized)){
      writeFileSync(join(root,`${name}.dts`),synthesizeDts(options));
      await compare(ffmpeg,root,`${name}.dts`,{before:['-f','dts'],after:['-f','f32le'],ext:'f32'},`${name}-f32`);
      await compare(ffmpeg,root,`${name}.dts`,{before:['-f','dts'],after:['-f','s16le'],ext:'s16'},`${name}-s16`);
      compared+=2;
      // The fixed-point path refuses LFF=1 (128x LFE) frames in Native; those streams are covered by the refusal test.
      if(options.lfe!==1){await compare(ffmpeg,root,`${name}.dts`,{before:['-f','dts','-bitexact'],after:['-f','s32le'],ext:'s32'},`${name}-s32`);compared++;}
    }
    expect(compared).toBeGreaterThan(Object.keys(synthesized).length*2);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native on 16-bit little-endian and 14-bit big/little-endian representations',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-dts-repr-');let compared=0;
  try{
    encode(root,encoded[4]!);encode(root,encoded[1]!);
    const sources:Record<string,Uint8Array>={c51_48:readFileSync(join(root,'c51_48.dts')),stereo44:readFileSync(join(root,'stereo44.dts')),huff:synthesizeDts(synthesized.huff_c50_lfe64!)};
    for(const [name,be] of Object.entries(sources)){
      const sizes=dtsFrameSizes(be);
      const variants:Record<string,Uint8Array>={[`${name}_le`]:dtsToLe(be),[`${name}_14be`]:dtsTo14(be,sizes,false),[`${name}_14le`]:dtsTo14(be,sizes,true)};
      for(const [variant,bytes] of Object.entries(variants)){
        writeFileSync(join(root,`${variant}.dts`),bytes);
        await compare(ffmpeg,root,`${variant}.dts`,{after:['-f','f32le'],ext:'f32'},`${variant}-f32`);
        await compare(ffmpeg,root,`${variant}.dts`,{before:['-bitexact'],after:['-f','s32le'],ext:'s32'},`${variant}-s32`);
        await compare(ffmpeg,root,`${variant}.dts`,{after:['-f','framemd5'],ext:'md5'},`${variant}-md5`);
        await compare(ffmpeg,root,`${variant}.dts`,{after:['-c:a','copy'],ext:'dts'},`${variant}-copy`);
        compared+=4;
      }
    }
    expect(compared).toBe(36);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native raw DTS parser framing: stream copy, leading junk, trailing junk, a truncated final frame and trailing extension substreams',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-dts-frame-');
  try{
    encode(root,encoded[1]!);encode(root,encoded[4]!);
    const stereo=readFileSync(join(root,'stereo44.dts')),c51=readFileSync(join(root,'c51_48.dts')),junk=(n:number,seed:number)=>Uint8Array.from({length:n},(_,i)=>(i*131+seed*17+7)&255);
    const first=dtsFrameSizes(stereo)[0]!;
    const variants:Record<string,Uint8Array>={
      copy_c51:c51,lead:Buffer.concat([junk(300,1),stereo]),tail16:Buffer.concat([stereo,junk(16,2)]),tail40:Buffer.concat([stereo,junk(40,3)]),
      truncated:stereo.subarray(0,stereo.length-300),midjunk:Buffer.concat([stereo.subarray(0,first*3),junk(9,4),stereo.subarray(first*3)]),
      exss:synthesizeDts({...synthesized.huff_stereo!,seed:21,exss:true}),
    };
    for(const [name,bytes] of Object.entries(variants)){
      writeFileSync(join(root,`${name}.dts`),bytes);
      await compare(ffmpeg,root,`${name}.dts`,{before:['-f','dts'],after:['-c:a','copy','-f','dts'],ext:'dts'},`${name}-copy`);
      const decode=name==='exss'?['-f','dts','-core_only','1']:['-f','dts'];
      await compare(ffmpeg,root,`${name}.dts`,{before:decode,after:['-f','s16le'],ext:'s16'},`${name}-s16`);
      await compare(ffmpeg,root,`${name}.dts`,{before:decode,after:['-f','framemd5'],ext:'md5'},`${name}-md5`);
    }
    await compare(ffmpeg,root,'copy_c51.dts',{after:['-c','copy'],ext:'dts'},'autodetect-copy');
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches Native core-only decoding of streams with XCH extension blocks and extension substreams (-core_only 1)',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-dts-core-');
  try{
    const streams:Record<string,Uint8Array>={
      xch:synthesizeDts({seed:31,frames:8,amode:9,lfe:2,srCode:13,huffman:0.5,maxAbits:10,quiet:6,extAudio:0,xchBlock:true}),
      exss51:synthesizeDts({seed:32,frames:8,amode:9,lfe:2,srCode:13,huffman:0.5,maxAbits:10,quiet:6,exss:true}),
    };
    for(const [name,bytes] of Object.entries(streams)){
      writeFileSync(join(root,`${name}.dts`),bytes);
      for(const [label,before,after,ext] of [['f32',[],['-f','f32le'],'f32'],['s32',['-bitexact'],['-f','s32le'],'s32'],['md5',[],['-f','framemd5'],'md5']] as const)
        await compare(ffmpeg,root,`${name}.dts`,{before:['-core_only','1',...before],after:[...after],ext},`${name}-core-${label}`);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches Native input probing of undeclared DTS: dts_probe, the .dts extension bonus at EOF and its tie with the mp3 probe',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-dts-probe-');
  try{
    encode(root,encoded[7]!);encode(root,encoded[4]!);
    const files:Record<string,Uint8Array>={
      'small_ext.dts':readFileSync(join(root,'mono8.dts')),'small_noext.bin':readFileSync(join(root,'mono8.dts')),
      'large_noext.bin':readFileSync(join(root,'c51_48.dts')),'random_small.dts':synthesizeDts(synthesized.lfe128_30!),
      'random_large.raw':synthesizeDts({...synthesized.huff_stereo!,frames:40}),'quiet_small.dts':synthesizeDts({...synthesized.blocks8!,frames:6}),
    };
    let decoded=0,failed=0;
    for(const [name,bytes] of Object.entries(files)){
      writeFileSync(join(root,name),bytes);
      const expected=run(['-i',join(root,name),'-f','s16le',join(root,`native-${name}.s16`)]);
      const result=await ffmpeg.exec(['-i',`/${name}`,'-f','s16le',`/${name}.s16`]);
      if(expected.status===0){
        expect(result.exitCode,`${name}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
        expect(readFileSync(join(root,`${name}.s16`)).equals(readFileSync(join(root,`native-${name}.s16`))),name).toBe(true);decoded++;
      }else{
        expect(result.exitCode,name).not.toBe(0);expect(existsSync(join(root,`${name}.s16`)),name).toBe(false);failed++;
      }
    }
    // Native decodes the probed and extension-claimed files and rejects the small synthesized .dts files (the mp3
    // probe ties with the extension bonus) and the extension-less small file (no format claims it).
    expect([decoded,failed]).toEqual([3,3]);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches Native on Matroska A_DTS input: decoding on both paths, framemd5/framecrc timestamps through av_rescale_delta and copy to .dts',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-dts-mkv-');let compared=0;
  try{
    encode(root,encoded[1]!);encode(root,encoded[5]!);encode(root,encoded[6]!);
    writeFileSync(join(root,'huff.dts'),synthesizeDts(synthesized.huff_c50_lfe64!));
    writeFileSync(join(root,'blocks32.dts'),synthesizeDts(synthesized.blocks32!));
    writeFileSync(join(root,'le.dts'),dtsToLe(readFileSync(join(root,'stereo44.dts'))));
    writeFileSync(join(root,'xch.dts'),synthesizeDts({seed:61,frames:6,amode:9,lfe:2,srCode:13,huffman:0.5,maxAbits:10,quiet:6,extAudio:0,xchBlock:true}));
    for(const name of ['stereo44','c51_44','stereo22','huff','blocks32','le','xch']){
      const made=run(['-f','dts','-i',join(root,`${name}.dts`),'-c:a','copy',join(root,`${name}.mkv`)]);expect(made.status,String(made.stderr)).toBe(0);
      const core=name==='xch'?['-core_only','1']:[];
      for(const [label,before,after,ext] of [
        ['f32',[],['-f','f32le'],'f32'],['s16',[],['-f','s16le'],'s16'],['s32',['-bitexact'],['-f','s32le'],'s32'],
        ['md5',[],['-f','framemd5'],'md5'],['crc',['-bitexact'],['-f','framecrc'],'crc'],
      ] as const){await compare(ffmpeg,root,`${name}.mkv`,{before:[...core,...before],after:[...after],ext},`${name}-mkv-${label}`);compared++;}
      if(name!=='xch'){await compare(ffmpeg,root,`${name}.mkv`,{after:['-c:a','copy'],ext:'dts'},`${name}-mkv-copy`);compared++;}
    }
    expect(compared).toBe(41);
    // Declared -f matroska, and the refusals this route keeps: WAV output (input metadata) and extensions without -core_only.
    await compare(ffmpeg,root,'c51_44.mkv',{before:['-f','matroska'],after:['-f','s16le'],ext:'s16'},'declared-mkv');
    for(const [argv,message] of [[['-i','/c51_44.mkv','/w.wav'],/WAV output of Matroska DTS/],[['-i','/xch.mkv','-f','s16le','/x.raw'],/XCH extension is not implemented/]] as const){
      const result=await ffmpeg.exec([...argv]);expect(result.exitCode).not.toBe(0);expect(JSON.stringify(result.diagnostics)).toMatch(message);expect(existsSync(join(root,argv.at(-1)!.slice(1)))).toBe(false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native output through the CLI launcher',async()=>{
  const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-dts-cli-'));
  try{
    encode(root,encoded[4]!);writeFileSync(join(root,'huff.dts'),synthesizeDts(synthesized.huff_c50_lfe64!));
    for(const [input,head,tail,ext] of [['c51_48.dts',[],['-f','s16le'],'s16'],['huff.dts',['-bitexact'],['-bitexact'],'wav'],['c51_48.dts',[],['-c:a','copy'],'dts']] as const){
      const out=`cli-${input}.${ext}`,expected=run([...head,'-i',join(root,input),...tail,join(root,`native-${out}`)]);expect(expected.status).toBe(0);
      const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...head,'-i',`/${input}`,...tail,`/${out}`],{encoding:'utf8',timeout:120000});
      expect(result.status,result.stderr).toBe(0);expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),out).toBe(true);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses extensions without -core_only, the dca encoder, unsupported options and LFF=1 under -bitexact before any output',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-dts-refuse-');
  try{
    encode(root,encoded[1]!);
    writeFileSync(join(root,'xch.dts'),synthesizeDts({seed:41,frames:4,amode:9,lfe:2,srCode:13,maxAbits:10,quiet:6,extAudio:0,xchBlock:true}));
    writeFileSync(join(root,'exss.dts'),synthesizeDts({seed:42,frames:4,amode:2,lfe:0,srCode:13,maxAbits:10,quiet:6,exss:true}));
    writeFileSync(join(root,'lff.dts'),synthesizeDts({seed:43,frames:4,amode:2,lfe:1,srCode:13,maxAbits:10,quiet:6}));
    const cases:readonly (readonly [string[],RegExp])[]=[
      [['-f','dts','-i','/xch.dts','-f','s16le','/o1.raw'],/XCH extension is not implemented.*core_only/],[['-f','dts','-i','/exss.dts','-f','s16le','/o2.raw'],/extension substreams.*core_only/],
      [['-i','/stereo44.dts','/o3.dts'],/dca \(DTS\) encoder/],[['-i','/stereo44.dts','-c:a','dca','-f','dts','/o4.dts'],/dca \(DTS\) encoder/],
      [['-cpuflags','0','-i','/stereo44.dts','-f','s16le','/o5.raw'],/cpuflags/],[['-i','/stereo44.dts','-ac','1','-f','s16le','/o6.raw'],/downmix/],
      [['-downmix','stereo','-i','/stereo44.dts','-f','s16le','/o7.raw'],/downmix/],[['-channel_order','coded','-i','/stereo44.dts','-f','s16le','/o8.raw'],/channel_order/],
      [['-i','/stereo44.dts','-c:a','copy','-f','wav','/o9.wav'],/stream copy/],      [['-core_only','1','-i','/stereo44.dts','-c:a','copy','/o11.dts'],/no effect on stream copy/],
    ];
    // LFF=1 under -bitexact: every packet fails (EINVAL), Native leaves an empty output and exits with status 69.
    const lff=run(['-bitexact','-f','dts','-i',join(root,'lff.dts'),'-f','s32le',join(root,'native-lff.raw')]);expect(lff.status).toBe(69);
    const lffPort=await ffmpeg.exec(['-bitexact','-f','dts','-i','/lff.dts','-f','s32le','/lff.raw']);expect(lffPort.exitCode).toBe(69);
    expect(JSON.stringify(lffPort.diagnostics)).toMatch(/Decode error rate 1 exceeds/);
    expect(readFileSync(join(root,'lff.raw')).length).toBe(0);expect(readFileSync(join(root,'native-lff.raw')).length).toBe(0);
    for(const [argv,message] of cases){
      const result=await ffmpeg.exec(argv);expect(result.exitCode,argv.join(' ')).not.toBe(0);expect(JSON.stringify(result.diagnostics),argv.join(' ')).toMatch(message);
      expect(existsSync(join(root,argv.at(-1)!.slice(1))),argv.join(' ')).toBe(false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
/** CRC-32/MPEG-2 over a PSI section. */
function crc32Mpeg(bytes:Uint8Array):number{
  let crc=0xffffffff;
  for(const byte of bytes){crc^=byte<<24;for(let bit=0;bit<8;bit++)crc=crc&0x80000000?((crc<<1)^0x04c11db7):crc<<1;}
  return crc>>>0;
}
/** Rewrites the PMT stream_type of one elementary PID (CRC recomputed) and, with `zero`, clears that PID's PES payload
 * bytes after each PES header. Single-packet PAT/PMT sections, as Native's mpegts muxer writes them. */
function patchTsStream(input:Uint8Array,elementary:number,streamType:number,zero:boolean):Uint8Array{
  const out=Uint8Array.from(input);let pmtPid=-1;
  for(let at=0;at+188<=out.length;at+=188){
    const pid=((out[at+1]!&0x1f)<<8)|out[at+2]!,start=(out[at+1]!&0x40)!==0,afc=(out[at+3]!>>4)&3;
    let payload=at+4;if(afc&2)payload+=1+out[at+4]!;if(!(afc&1))continue;
    if(pid===0&&start){const s=payload+1+out[payload]!;pmtPid=((out[s+10]!&0x1f)<<8)|out[s+11]!;continue;}
    if(pid===pmtPid&&start){
      const s=payload+1+out[payload]!,length=((out[s+1]!&0x0f)<<8)|out[s+2]!,end=s+3+length-4;
      for(let e=s+12+(((out[s+10]!&0x0f)<<8)|out[s+11]!);e<end;e+=5+(((out[e+3]!&0x0f)<<8)|out[e+4]!))
        if((((out[e+1]!&0x1f)<<8)|out[e+2]!)===elementary)out[e]=streamType;
      const crc=crc32Mpeg(out.subarray(s,end));out[end]=crc>>>24;out[end+1]=(crc>>>16)&255;out[end+2]=(crc>>>8)&255;out[end+3]=crc&255;
      continue;
    }
    if(pid===elementary&&zero){const from=start?payload+9+out[payload+8]!:payload;out.fill(0,from,at+188);}
  }
  return out;
}
it('matches Native on MPEG-TS private streams: an unidentified private PES stream is left unselected, DTS in stream type 0x82 is refused',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-dts-ts-');
  try{
    // Two MPEG audio streams; the second becomes stream type 0x99 with zeroed payloads: every content probe fails, Native
    // keeps it as codec 'none' data and processes the first stream only.
    const two=run(['-f','lavfi','-i','sine=f=440:d=1','-f','lavfi','-i','sine=f=660:d=1','-map','0','-map','1','-c:a','mp2','-f','mpegts',join(root,'two.ts')]);
    expect(two.status,String(two.stderr)).toBe(0);
    writeFileSync(join(root,'private.ts'),patchTsStream(readFileSync(join(root,'two.ts')),0x101,0x99,true));
    writeFileSync(join(root,'private-data.ts'),patchTsStream(readFileSync(join(root,'two.ts')),0x101,0x99,false));
    for(const input of ['private.ts','private-data.ts']){
      await compare(ffmpeg,root,input,{after:['-c','copy','-f','framecrc'],ext:'crc'},`${input}-copy`);
      await compare(ffmpeg,root,input,{after:['-c:a','copy','-f','framemd5'],ext:'md5'},`${input}-md5`);
    }
    // Stereo DTS muxed by Native as stream type 0x82 next to a mono MPEG audio stream: Native's dts_probe identifies it
    // and the default selection (most channels) picks it alone.
    encode(root,encoded[1]!);
    const mixed=run(['-i',join(root,'stereo44.dts'),'-f','lavfi','-i','sine=f=440:d=0.6:r=44100','-map','1','-map','0','-c:a:0','mp2','-c:a:1','copy','-f','mpegts',join(root,'dts.ts')]);
    expect(mixed.status,String(mixed.stderr)).toBe(0);
    const expected=run(['-i',join(root,'dts.ts'),'-c','copy','-f','framecrc',join(root,'native-dts.crc')]);expect(expected.status).toBe(0);
    expect(readFileSync(join(root,'native-dts.crc'),'latin1')).toMatch(/^#codec_id 0: dts$/m);
    const refused=await ffmpeg.exec(['-i','/dts.ts','-c','copy','-f','framecrc','/dts.crc']);
    expect(refused.exitCode).not.toBe(0);expect(JSON.stringify(refused.diagnostics)).toMatch(/stream type 0x82.*dts_probe or ac3_eac3_probe/);
    expect(existsSync(join(root,'dts.crc'))).toBe(false);
    // With -map the MPEG audio stream alone matches Native.
    await compare(ffmpeg,root,'dts.ts',{after:['-map','0:0','-c','copy','-f','framecrc'],ext:'crc'},'dts-ts-map');
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches Native input probing of undeclared DTS with leading data before the first frame (dts_probe scans from offset 4096)',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-dts-lead-');
  try{
    encode(root,encoded[1]!);encode(root,encoded[4]!);
    const junk=(n:number,seed:number)=>Uint8Array.from({length:n},(_,i)=>(i*131+seed*17+7)&255);
    const files:Record<string,Uint8Array>={
      'junk300.dts':Buffer.concat([junk(300,1),readFileSync(join(root,'stereo44.dts'))]),
      'junk5000.bin':Buffer.concat([junk(5000,2),readFileSync(join(root,'c51_48.dts'))]),
      'junk6_le.bin':Buffer.concat([junk(6,3),dtsToLe(readFileSync(join(root,'stereo44.dts')))]),
    };
    for(const name of Object.keys(files)){
      writeFileSync(join(root,name),files[name]!);
      await compare(ffmpeg,root,name,{after:['-f','s16le'],ext:'s16'},`${name}-s16`);
      await compare(ffmpeg,root,name,{after:['-f','framemd5'],ext:'md5'},`${name}-md5`);
    }
    // dts_probe steps over 16-bit words: a stream at an odd offset is not counted, Native finds no format and the port
    // leaves the input unclaimed as well.
    writeFileSync(join(root,'junk7.bin'),Buffer.concat([junk(7,4),readFileSync(join(root,'stereo44.dts'))]));
    expect(run(['-i',join(root,'junk7.bin'),'-f','s16le',join(root,'native-junk7.s16')]).status).not.toBe(0);
    const odd=await ffmpeg.exec(['-i','/junk7.bin','-f','s16le','/junk7.s16']);expect(odd.exitCode).not.toBe(0);expect(existsSync(join(root,'junk7.s16'))).toBe(false);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
