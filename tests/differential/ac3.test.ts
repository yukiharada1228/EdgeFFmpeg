import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {ac3HeaderFrame} from '@edge-ffmpeg/avcodec';
import {synthesizeAc3} from '../helpers/ac3-synth.js';
import type {SynthOptions} from '../helpers/ac3-synth.js';
// Native is the pinned arm64 reference at its default cpuflags: the port reproduces its NEON
// FFT/windowing and the NEON float->s16 conversion, so no case pins -cpuflags.
const native=resolve('.build/reference/ffmpeg');
const run=(args:string[])=>spawnSync(native,['-v','error','-y',...args],{maxBuffer:1<<28});
async function setup(prefix:string){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
  return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:65536,maxPendingPackets:2,maxCpuTimeMs:120000}})};
}
const channelExprs='0.5*sin(2*PI*(220+110*mod(0,7))*t)*sin(3*t)+0.2*(random(0)-0.5)|0.4*sin(2*PI*330*t)+0.3*(random(1)-0.5)*gt(mod(t,0.5),0.25)|0.3*sin(2*PI*550*t)|0.25*(random(2)-0.5)|0.5*sin(2*PI*90*t)*lt(mod(t,0.3),0.05)|0.6*sin(2*PI*40*t)';
/** Native ac3 encoder fixtures: acmod/lfeon 1.0 to 5.1, coupling, rematrixing on/off, alternate syntax (bsid 6), 32/44.1/48 kHz. */
const encoded:readonly (readonly [string,string,number,string,...string[]])[]=[
  ['mono','mono',48000,'96k'],['stereo','stereo',48000,'192k'],['stereo32','stereo',32000,'64k'],['stereo44lo','stereo',44100,'48k'],
  ['c30','3.0',48000,'256k'],['c21','2.1',48000,'224k'],['c40','4.0',48000,'256k'],['quad','quad',48000,'256k'],['c50','5.0',48000,'384k'],
  ['c51','5.1',48000,'448k'],['c51lo','5.1',48000,'192k'],['c51hi','5.1',48000,'640k'],['c31','3.1',44100,'320k'],['c41','4.1',48000,'320k'],['c21lfe32','2.1',32000,'128k'],
  ['stcpl','stereo',48000,'96k','-channel_coupling','1','-cpl_start_band','3'],['c51cpl','5.1',48000,'256k','-channel_coupling','1','-cpl_start_band','1'],
  ['stnoremat','stereo',48000,'160k','-stereo_rematrixing','0'],['xbsi','5.1',48000,'384k','-dmix_mode','ltrt','-ltrt_cmixlev','0.5','-loro_surmixlev','0.5','-dsurex_mode','on'],
  ['dialnorm','stereo',48000,'128k','-dialnorm','-17','-room_type','large','-mixing_level','100'],
];
function encode(root:string,[name,layout,rate,bitrate,...extra]:readonly [string,string,number,string,...string[]]){
  const result=run(['-f','lavfi','-i',`aevalsrc=exprs='${channelExprs}':s=${rate}:d=0.75,aformat=channel_layouts=${layout}`,'-c:a','ac3','-b:a',bitrate,...extra,join(root,`${name}.ac3`)]);
  if(result.status!==0)throw new Error(`native ac3 encode ${name}: ${result.stderr}`);
}
/** Synthesized streams for the syntax the Native encoder never writes. */
const synthesized:Readonly<Record<string,SynthOptions>>={
  blksw_mixed_stereo:{seed:1,frames:12,acmod:2,lfeon:0,blockSwitch:'mixed',dynrng:true,coupling:true,dba:true,skip:true,reuse:true,dither:'mixed'},
  blksw_all_21:{seed:5,frames:8,acmod:2,lfeon:1,blockSwitch:'all',dynrng:true,coupling:true},
  dba_51:{seed:2,frames:12,acmod:7,lfeon:1,blockSwitch:'mixed',dynrng:true,coupling:true,dba:true,skip:true,reuse:true,dither:'mixed'},
  mono_dba:{seed:3,frames:12,acmod:1,lfeon:0,blockSwitch:'mixed',dynrng:true,dba:true,skip:true,reuse:true},
  dualmono:{seed:4,frames:12,acmod:0,lfeon:0,blockSwitch:'mixed',dynrng:true,dba:true,skip:true,reuse:true,dither:'mixed'},
  bsid6_40:{seed:6,frames:8,acmod:5,lfeon:0,bsid:6,blockSwitch:'mixed',coupling:true,dba:true},
  bsid9_31:{seed:7,frames:8,acmod:3,lfeon:1,bsid:9,fscod:1,blockSwitch:'mixed',coupling:true,dba:true,dynrng:true},
  bsid10_quad:{seed:8,frames:8,acmod:6,lfeon:0,bsid:10,fscod:2,blockSwitch:'mixed',coupling:true,dba:true},
  c21lfe:{seed:9,frames:8,acmod:4,lfeon:1,blockSwitch:'mixed',coupling:true,dba:true,dynrng:true,reuse:true},
  c50_nodither:{seed:10,frames:8,acmod:7,lfeon:0,blockSwitch:'none',coupling:true,dynrng:true,dither:'off',rematrix:false},
};
async function compare(ffmpeg:FFmpeg,root:string,input:string,args:{before?:string[];after:string[];ext:string},label:string){
  const before=args.before??[],out=`${label}.${args.ext}`;
  const expected=run([...before,'-i',join(root,input),...args.after,join(root,`native-${out}`)]);expect(expected.status,`${label}: ${expected.stderr}`).toBe(0);
  const result=await ffmpeg.exec([...before,'-i',`/${input}`,...args.after,`/${out}`]);expect(result.exitCode,`${label}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
  expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),label).toBe(true);
}
it('matches Native decoding of encoder-made AC-3 to f32le, s16le and WAV for every layout, with and without -f ac3',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-ac3-enc-');let compared=0;
  try{
    for(const fixture of encoded){
      encode(root,fixture);const name=fixture[0],input=`${name}.ac3`;
      await compare(ffmpeg,root,input,{after:['-f','f32le'],ext:'f32'},`${name}-f32`);
      await compare(ffmpeg,root,input,{after:['-f','s16le'],ext:'s16'},`${name}-s16`);
      await compare(ffmpeg,root,input,{before:['-f','ac3'],after:['-bitexact'],ext:'wav'},`${name}-wav`);
      await compare(ffmpeg,root,input,{after:['-c:a','pcm_f32le'],ext:'wav'},`${name}-fltwav`);
      compared+=4;
    }
    expect(compared).toBe(encoded.length*4);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native on synthesized block switching, delta bit allocation, dynamic range, dual mono, skip and bsid 6/9/10 streams, with drc_scale 1 and 0',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-ac3-syn-');
  try{
    for(const [name,options] of Object.entries(synthesized)){
      writeFileSync(join(root,`${name}.ac3`),synthesizeAc3(options));
      await compare(ffmpeg,root,`${name}.ac3`,{after:['-f','f32le'],ext:'f32'},`${name}-f32`);
      await compare(ffmpeg,root,`${name}.ac3`,{after:['-f','s16le'],ext:'s16'},`${name}-s16`);
      await compare(ffmpeg,root,`${name}.ac3`,{before:['-drc_scale','0'],after:['-f','f32le'],ext:'f32'},`${name}-drc0`);
      await compare(ffmpeg,root,`${name}.ac3`,{before:['-drc_scale','1.0','-f','ac3'],after:['-f','s16le'],ext:'s16'},`${name}-drc1`);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native raw AC-3 parser framing: stream copy, leading junk, short and long trailing junk and a truncated final frame',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-ac3-frame-');
  try{
    for(const fixture of [encoded[1]!,encoded[9]!])encode(root,fixture);
    const stereo=readFileSync(join(root,'stereo.ac3')),c51=readFileSync(join(root,'c51.ac3')),junk=(n:number,seed:number)=>Uint8Array.from({length:n},(_,i)=>(i*131+seed*17+7)&255);
    const variants:Record<string,Uint8Array>={
      copy_c51:c51,lead:Buffer.concat([junk(300,1),stereo]),tail16:Buffer.concat([stereo,junk(16,2)]),tail40:Buffer.concat([stereo,junk(40,3)]),
      truncated:stereo.subarray(0,stereo.length-300),midjunk:Buffer.concat([stereo.subarray(0,1536),junk(9,4),stereo.subarray(1536)]),
    };
    for(const [name,bytes] of Object.entries(variants)){
      writeFileSync(join(root,`${name}.ac3`),bytes);
      await compare(ffmpeg,root,`${name}.ac3`,{before:['-f','ac3'],after:['-c:a','copy','-f','ac3'],ext:'ac3'},`${name}-copy`);
      await compare(ffmpeg,root,`${name}.ac3`,{before:['-f','ac3'],after:['-f','s16le'],ext:'s16'},`${name}-s16`);
    }
    // Autodetected copy by extension-less name and by the .ac3 output extension.
    await compare(ffmpeg,root,'copy_c51.ac3',{after:['-c','copy'],ext:'ac3'},'autodetect-copy');
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches Native timestamps of byte-swapped (77 0B) and partly untimed streams in the pcm_f32le WAV fact count at 44.1 kHz and the reduced bsid 9/10 rates',async()=>{
  // The AC-3 parser times only normal-order frames whose CRC checks; other packets advance by av_add_stable's
  // exact 1536/rate, so the fact count differs from the fixed floor(1536*90000/rate) tick at non-divisor rates.
  const {root,ffmpeg}=await setup('edgeffmpeg-ac3-swap-');
  const swap=(bytes:Uint8Array)=>{const out=Uint8Array.from(bytes);for(let i=0;i+1<out.length;i+=2){out[i]=bytes[i+1]!;out[i+1]=bytes[i]!;}return out;};
  try{
    const fixtures:readonly (readonly [string,string,number,string,...string[]])[]=[['st44','stereo',44100,'192k'],['mono44','mono',44100,'64k'],['st44mid','stereo',44100,'96k'],['c51hi44','5.1',44100,'640k'],['st32','stereo',32000,'96k']];
    const sources:Record<string,Uint8Array>={};
    for(const fixture of fixtures){encode(root,fixture);sources[fixture[0]]=readFileSync(join(root,`${fixture[0]}.ac3`));}
    const bsid9=synthesizeAc3({seed:11,frames:24,acmod:2,lfeon:0,bsid:9,fscod:1,blockSwitch:'mixed',dynrng:true});
    const bsid10=synthesizeAc3({seed:12,frames:24,acmod:1,lfeon:0,bsid:10,fscod:1,blockSwitch:'mixed',coupling:false});
    const st44=sources.st44!;let half=0;
    while(half<st44.length/2)half+=ac3HeaderFrame(st44.subarray(half,half+32))!.frameSize;
    const variants:Record<string,Uint8Array>={
      sw_st44:swap(st44),sw_mono44:swap(sources.mono44!),sw_st44mid:swap(sources.st44mid!),sw_c51hi44:swap(sources.c51hi44!),sw_st32:swap(sources.st32!),
      sw_bsid9:swap(bsid9),sw_bsid10:swap(bsid10),plain_bsid9:bsid9,plain_bsid10:bsid10,
      // Normal frames first (parser-timed), then swapped frames (fractional durations) and the reverse.
      mixed_tail:Buffer.concat([st44.subarray(0,half),swap(st44.subarray(half))]),mixed_head:Buffer.concat([swap(st44.subarray(0,half)),st44.subarray(half)]),
      sw_lead:Buffer.concat([Uint8Array.from({length:300},(_,i)=>(i*37+5)&255),swap(sources.mono44!)]),
    };
    let compared=0;
    for(const [name,bytes] of Object.entries(variants)){
      writeFileSync(join(root,`${name}.ac3`),bytes);
      // Leading junk defeats probing, so that input is forced with -f ac3.
      const forced=name==='sw_lead'?['-f','ac3']:[];
      await compare(ffmpeg,root,`${name}.ac3`,{before:forced,after:['-c:a','pcm_f32le'],ext:'wav'},`${name}-fltwav`);
      await compare(ffmpeg,root,`${name}.ac3`,{before:['-f','ac3','-drc_scale','0'],after:['-c:a','pcm_f32le','-bitexact'],ext:'wav'},`${name}-fltwav-bitexact`);
      await compare(ffmpeg,root,`${name}.ac3`,{before:forced,after:['-f','s16le'],ext:'s16'},`${name}-s16`);
      compared+=3;
    }
    expect(compared).toBe(Object.keys(variants).length*3);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native framemd5 listings of decoded AC-3, including the fractional timestamps of byte-swapped 44.1 kHz streams',async()=>{
  // framemd5 (pcm_s16le) rows carry each frame's packet pts rescaled to 1/rate, the same model as the pcm_f32le WAV fact count.
  const {root,ffmpeg}=await setup('edgeffmpeg-ac3-md5-');
  const swap=(bytes:Uint8Array)=>{const out=Uint8Array.from(bytes);for(let i=0;i+1<out.length;i+=2){out[i]=bytes[i+1]!;out[i+1]=bytes[i]!;}return out;};
  try{
    for(const fixture of [encoded[3]!,encoded[9]!,encoded[14]!])encode(root,fixture);
    writeFileSync(join(root,'sw_st44.ac3'),swap(readFileSync(join(root,'stereo44lo.ac3'))));
    writeFileSync(join(root,'dba.ac3'),synthesizeAc3(synthesized.dba_51!));
    let compared=0;
    for(const name of ['stereo44lo','c51','c21lfe32','sw_st44','dba']){
      await compare(ffmpeg,root,`${name}.ac3`,{after:['-f','framemd5'],ext:'md5'},`${name}-framemd5`);
      await compare(ffmpeg,root,`${name}.ac3`,{before:['-f','ac3'],after:['-f','framemd5','-bitexact'],ext:'md5'},`${name}-framemd5-bitexact`);
      compared+=2;
    }
    expect(compared).toBe(10);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches Native output through the CLI launcher',async()=>{
  const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-ac3-cli-'));
  try{
    encode(root,encoded[9]!);writeFileSync(join(root,'dba.ac3'),synthesizeAc3(synthesized.dba_51!));
    for(const [input,tail,ext] of [['c51.ac3',['-f','s16le'],'s16'],['dba.ac3',['-bitexact'],'wav'],['c51.ac3',['-c:a','copy'],'ac3']] as const){
      const out=`cli-${input}.${ext}`,expected=run(['-i',join(root,input),...tail,join(root,`native-${out}`)]);expect(expected.status).toBe(0);
      const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y','-i',`/${input}`,...tail,`/${out}`],{encoding:'utf8',timeout:120000});
      expect(result.status,result.stderr).toBe(0);expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),out).toBe(true);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses E-AC-3 under the ac3 demuxer or muxer, the ac3_fixed decoder, AC-3 encoders, cpuflags, downmix and unported drc_scale values before any output',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-ac3-refuse-');
  try{
    encode(root,encoded[1]!);
    const eac3=run(['-f','lavfi','-i','sine=d=0.3','-c:a','eac3',join(root,'in.eac3')]);expect(eac3.status).toBe(0);
    spawnSync('cp',[join(root,'in.eac3'),join(root,'eac3-as.ac3')]);
    const cases:readonly (readonly [string[],RegExp])[]=[
      // E-AC-3 itself is decoded through the eac3 demuxer/decoder now (tests/differential/eac3.test.ts); the ac3 demuxer
      // still refuses E-AC-3 frames, and the ac3 muxer takes only ac3 streams (FF_OFMT_FLAG_ONLY_DEFAULT_CODECS).
      [['-i','/in.eac3','-c:a','copy','-f','ac3','/o1.ac3'],/ac3 muxer supports only codec ac3/],[['-f','ac3','-i','/eac3-as.ac3','-f','s16le','/o2.raw'],/E-AC-3/],[['-f','eac3','-i','/stereo.ac3','-c:a','copy','/o3.ac3'],/ac3 muxer supports only codec ac3/],
      [['-c:a','ac3_fixed','-i','/stereo.ac3','-f','s16le','/o4.raw'],/ac3_fixed/],[['-i','/stereo.ac3','/o5.ac3'],/ac3 encoder/],[['-i','/stereo.ac3','-c:a','eac3','-f','ac3','/o6.ac3'],/eac3 encoder/],
      [['-cpuflags','0','-i','/stereo.ac3','-f','s16le','/o7.raw'],/cpuflags/],[['-i','/stereo.ac3','-ac','1','-f','s16le','/o8.raw'],/downmix/],
      [['-drc_scale','0.5','-i','/stereo.ac3','-f','s16le','/o9.raw'],/drc_scale/],[['-i','/stereo.ac3','-c:a','copy','-f','wav','/o10.wav'],/stream copy/],
    ];
    for(const [argv,message] of cases){
      const result=await ffmpeg.exec(argv);expect(result.exitCode,argv.join(' ')).not.toBe(0);expect(JSON.stringify(result.diagnostics),argv.join(' ')).toMatch(message);
      expect(existsSync(join(root,argv.at(-1)!.slice(1))),argv.join(' ')).toBe(false);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
