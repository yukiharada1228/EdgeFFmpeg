import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {ac3HeaderFrame} from '@edge-ffmpeg/avcodec';
import {synthesizeEac3} from '../helpers/eac3-synth.js';
import type {Eac3SynthOptions} from '../helpers/eac3-synth.js';
import {crc16,synthesizeAc3} from '../helpers/ac3-synth.js';
// Native is the pinned arm64 reference at its default cpuflags (the eac3 decoder shares the AC-3 NEON
// transform, windowing and s16 conversion profile), so no case pins -cpuflags. The pinned build has the
// eac3 encoder, so encoder-made fixtures are generated at test time; the encoder writes independent
// 6-block frames without AHT or spectral extension, and the synthesizer covers the rest of Annex E.
const native=resolve('.build/reference/ffmpeg');
const run=(args:string[])=>spawnSync(native,['-v','error','-y',...args],{maxBuffer:1<<28});
async function setup(prefix:string){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
  return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:65536,maxPendingPackets:2,maxCpuTimeMs:120000}})};
}
const channelExprs='0.5*sin(2*PI*(220+110*mod(0,7))*t)*sin(3*t)+0.2*(random(0)-0.5)|0.4*sin(2*PI*330*t)+0.3*(random(1)-0.5)*gt(mod(t,0.5),0.25)|0.3*sin(2*PI*550*t)|0.25*(random(2)-0.5)|0.5*sin(2*PI*90*t)*lt(mod(t,0.3),0.05)|0.6*sin(2*PI*40*t)';
type Fixture=readonly [string,string,number,string,...string[]];
/** Native eac3 encoder fixtures: acmod/lfeon 1.0 to 5.1, 32/44.1/48 kHz, coupling forced, rematrixing off, mixing metadata. */
const encoded:readonly Fixture[]=[
  ['mono','mono',48000,'96k'],['stereo','stereo',48000,'192k'],['stereo44','stereo',44100,'96k'],['stereo32','stereo',32000,'64k'],
  ['c30','3.0',48000,'256k'],['c21','2.1',48000,'224k'],['quad','quad',48000,'256k'],['c50','5.0',48000,'384k'],['c51','5.1',48000,'448k'],
  ['c51lo','5.1',48000,'192k'],['c51hi','5.1',48000,'1024k'],['c51_44','5.1',44100,'384k'],['c31','3.1',32000,'256k'],['c41','4.1',48000,'320k'],
  ['stcpl','stereo',48000,'96k','-channel_coupling','1','-cpl_start_band','3'],['c51cpl','5.1',48000,'256k','-channel_coupling','1','-cpl_start_band','1'],
  ['stnoremat','stereo',48000,'160k','-stereo_rematrixing','0'],
  ['mixmeta','5.1',48000,'384k','-dmix_mode','ltrt','-ltrt_cmixlev','0.5','-loro_surmixlev','0.5','-dsurex_mode','on','-dialnorm','-17','-room_type','large','-mixing_level','100'],
];
function encode(root:string,[name,layout,rate,bitrate,...extra]:Fixture){
  const result=run(['-f','lavfi','-i',`aevalsrc=exprs='${channelExprs}':s=${rate}:d=0.75,aformat=channel_layouts=${layout}`,'-c:a','eac3','-b:a',bitrate,...extra,join(root,`${name}.eac3`)]);
  if(result.status!==0)throw new Error(`native eac3 encode ${name}: ${result.stderr}`);
}
/** Synthesized streams for the E-AC-3 syntax the Native encoder never writes. */
const synthesized:Readonly<Record<string,Eac3SynthOptions>>={
  aht_mono:{seed:1,frames:10,acmod:1,lfeon:0,aht:true,gaq:'random',dynrng:true},
  aht_51:{seed:2,frames:10,acmod:7,lfeon:1,aht:true,coupling:true,gaq:'random',reuse:true,dba:true},
  aht_st_cpl_gaq124:{seed:3,frames:10,acmod:2,lfeon:0,aht:true,coupling:true,gaq:3,blockSwitch:'mixed'},
  aht_dual_gaq12:{seed:4,frames:10,acmod:0,lfeon:0,aht:true,gaq:1,dynrng:true},
  aht_quad_gaq14:{seed:5,frames:10,acmod:6,lfeon:1,aht:true,coupling:true,gaq:2,expLut:true},
  spx_stereo:{seed:6,frames:10,acmod:2,lfeon:0,spx:true,spxAtten:true,blockSwitch:'mixed'},
  spx_51_cpl:{seed:7,frames:10,acmod:7,lfeon:1,spx:true,spxAtten:true,coupling:true,cplPerBlock:true,dba:true},
  spx_mono:{seed:8,frames:10,acmod:1,lfeon:0,spx:true,dynrng:true},
  spx_aht_31:{seed:9,frames:10,acmod:5,lfeon:1,spx:true,spxAtten:true,aht:true,coupling:true,gaq:'random'},
  blocks1_stereo:{seed:10,frames:24,acmod:2,lfeon:0,numblkscod:0,coupling:true,cplPerBlock:true,spx:true,dynrng:true},
  blocks2_30:{seed:11,frames:16,acmod:3,lfeon:1,numblkscod:1,coupling:true,cplPerBlock:true,converter:true,blockStart:true,metadata:true},
  blocks3_quad:{seed:12,frames:12,acmod:6,lfeon:0,numblkscod:2,coupling:true,cplPerBlock:true,blockStart:true,spx:true,spxAtten:true},
  syntax_51:{seed:13,frames:10,acmod:7,lfeon:1,coupling:true,cplPerBlock:true,blockSwitch:'mixed',dither:'mixed',dynrng:true,dba:true,skip:true,fastGain:true,snrStrategy:2,transient:true,blockStart:true,converter:true,metadata:true,reuse:true},
  lut_snr0_atmos:{seed:14,frames:10,acmod:7,lfeon:1,coupling:true,expLut:true,snrStrategy:0,metadata:true,atmos:true},
  nobitalloc_dual:{seed:15,frames:10,acmod:0,lfeon:0,bitAlloc:false,dynrng:true,blockSwitch:'all',dither:'off'},
  rate44_aht_spx:{seed:16,frames:10,acmod:2,lfeon:1,fscod:1,spx:true,aht:true,gaq:'random'},
  rate32_blocks1:{seed:17,frames:24,acmod:7,lfeon:1,fscod:2,numblkscod:0,spx:true,coupling:true},
  // Native conceals the rest of a frame whose block signals enhanced coupling.
  ecpl_conceal:{seed:18,frames:8,acmod:2,lfeon:0,coupling:true,enhancedCoupling:[2,5]},
  // Dependent frames with a different block count are ignored, then skipped when the rest of the packet is resubmitted.
  dep_incompatible:{seed:19,frames:8,acmod:2,lfeon:0,dependent:'incompatible'},
};
async function compare(ffmpeg:FFmpeg,root:string,input:string,args:{before?:string[];after:string[];ext:string},label:string){
  const before=args.before??[],out=`${label}.${args.ext}`;
  const expected=run([...before,'-i',join(root,input),...args.after,join(root,`native-${out}`)]);expect(expected.status,`${label}: ${expected.stderr}`).toBe(0);
  const result=await ffmpeg.exec([...before,'-i',`/${input}`,...args.after,`/${out}`]);expect(result.exitCode,`${label}: ${JSON.stringify(result.diagnostics)}`).toBe(0);
  expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),label).toBe(true);
}
it('matches Native decoding of encoder-made E-AC-3 to f32le, s16le, WAV and framemd5 for every layout, with and without -f eac3',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-eac3-enc-');let compared=0;
  try{
    for(const fixture of encoded){
      encode(root,fixture);const name=fixture[0],input=`${name}.eac3`;
      await compare(ffmpeg,root,input,{after:['-f','f32le'],ext:'f32'},`${name}-f32`);
      await compare(ffmpeg,root,input,{after:['-f','s16le'],ext:'s16'},`${name}-s16`);
      await compare(ffmpeg,root,input,{before:['-f','eac3'],after:['-bitexact'],ext:'wav'},`${name}-wav`);
      await compare(ffmpeg,root,input,{after:['-c:a','pcm_f32le'],ext:'wav'},`${name}-fltwav`);
      await compare(ffmpeg,root,input,{after:['-f','framemd5'],ext:'md5'},`${name}-framemd5`);
      compared+=5;
    }
    expect(compared).toBe(encoded.length*5);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native on synthesized AHT, spectral extension, 1/2/3-block frames and the other Annex E syntax, with drc_scale 1 and 0',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-eac3-syn-');let compared=0;
  try{
    for(const [name,options] of Object.entries(synthesized)){
      writeFileSync(join(root,`${name}.eac3`),synthesizeEac3(options));
      await compare(ffmpeg,root,`${name}.eac3`,{after:['-f','f32le'],ext:'f32'},`${name}-f32`);
      await compare(ffmpeg,root,`${name}.eac3`,{after:['-f','s16le'],ext:'s16'},`${name}-s16`);
      await compare(ffmpeg,root,`${name}.eac3`,{before:['-drc_scale','0'],after:['-f','f32le'],ext:'f32'},`${name}-drc0`);
      await compare(ffmpeg,root,`${name}.eac3`,{before:['-f','eac3','-drc_scale','1.0'],after:['-f','framemd5','-bitexact'],ext:'md5'},`${name}-framemd5`);
      compared+=4;
    }
    expect(compared).toBe(Object.keys(synthesized).length*4);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native raw E-AC-3 framing: stream copy to .eac3/.ec3/-f eac3, junk, truncation, byte-swapped and mixed AC-3/E-AC-3 streams',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-eac3-frame-');
  const swap=(bytes:Uint8Array)=>{const out=Uint8Array.from(bytes);for(let i=0;i+1<out.length;i+=2){out[i]=bytes[i+1]!;out[i+1]=bytes[i]!;}return out;};
  try{
    for(const fixture of [encoded[1]!,encoded[2]!,encoded[8]!])encode(root,fixture);
    const stereo=readFileSync(join(root,'stereo.eac3')),st44=readFileSync(join(root,'stereo44.eac3')),c51=readFileSync(join(root,'c51.eac3'));
    const junk=(n:number,seed:number)=>Uint8Array.from({length:n},(_,i)=>(i*131+seed*17+7)&255);
    const first=ac3HeaderFrame(stereo.subarray(0,32))!.frameSize;
    const ac3=run(['-f','lavfi','-i',`aevalsrc=exprs='${channelExprs.split('|').slice(0,2).join('|')}':s=48000:d=0.5`,'-c:a','ac3','-b:a','192k',join(root,'plain.ac3')]);expect(ac3.status).toBe(0);
    const plainAc3=readFileSync(join(root,'plain.ac3'));
    // Leading junk defeats probing (forced -f eac3), and its untimed first packet is outside the timestamp model
    // (as for raw AC-3), so that input is compared on copy and s16le only.
    const variants:Record<string,{bytes:Uint8Array;forced:boolean;untimed?:boolean}>={
      copy_c51:{bytes:c51,forced:false},lead:{bytes:Buffer.concat([junk(300,1),stereo]),forced:true,untimed:true},tail16:{bytes:Buffer.concat([stereo,junk(16,2)]),forced:false},
      tail40:{bytes:Buffer.concat([stereo,junk(40,3)]),forced:false},truncated:{bytes:stereo.subarray(0,stereo.length-300),forced:false},
      midjunk:{bytes:Buffer.concat([stereo.subarray(0,first*3),junk(9,4),stereo.subarray(first*3)]),forced:false},
      swapped44:{bytes:swap(st44),forced:false},swapped_syn:{bytes:swap(synthesizeEac3({seed:21,frames:12,acmod:7,lfeon:1,aht:true,spx:true,coupling:true})),forced:false},
      // AC-3 frames first (same layout), then E-AC-3 under -f eac3, whose decoder takes both. (Undeclared, the probe
      // window holds only AC-3 frames and picks the ac3 demuxer, which refuses the later E-AC-3 frames here.)
      mixed:{bytes:Buffer.concat([plainAc3,stereo]),forced:true},
      // AC-3 content under -f eac3: the eac3 decoder and muxer.
      ac3_as_eac3:{bytes:plainAc3,forced:true},
    };
    let compared=0;
    for(const [name,{bytes,forced,untimed}] of Object.entries(variants)){
      writeFileSync(join(root,`${name}.eac3`),bytes);const before=forced?['-f','eac3']:[];
      await compare(ffmpeg,root,`${name}.eac3`,{before,after:['-c:a','copy','-f','eac3'],ext:'eac3'},`${name}-copy`);
      await compare(ffmpeg,root,`${name}.eac3`,{before,after:['-f','s16le'],ext:'s16'},`${name}-s16`);
      compared+=2;
      if(untimed)continue;
      await compare(ffmpeg,root,`${name}.eac3`,{before,after:['-c:a','pcm_f32le'],ext:'wav'},`${name}-fltwav`);
      await compare(ffmpeg,root,`${name}.eac3`,{before,after:['-f','framemd5'],ext:'md5'},`${name}-framemd5`);
      compared+=2;
    }
    expect(compared).toBe(Object.keys(variants).length*4-2);
    // Copy selected by the output extension (.eac3 and .ec3) from an autodetected input.
    await compare(ffmpeg,root,'copy_c51.eac3',{after:['-c','copy'],ext:'eac3'},'autodetect-copy');
    await compare(ffmpeg,root,'copy_c51.eac3',{after:['-c:a','copy'],ext:'ec3'},'autodetect-copy-ec3');
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches Native output through the CLI launcher',async()=>{
  const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-eac3-cli-'));
  try{
    encode(root,encoded[8]!);writeFileSync(join(root,'aht.eac3'),synthesizeEac3(synthesized.spx_aht_31!));
    for(const [input,tail,ext] of [['c51.eac3',['-f','s16le'],'s16'],['aht.eac3',['-bitexact'],'wav'],['aht.eac3',['-f','framemd5'],'md5'],['c51.eac3',['-c:a','copy'],'eac3']] as const){
      const out=`cli-${input}.${ext}`,expected=run(['-i',join(root,input),...tail,join(root,`native-${out}`)]);expect(expected.status).toBe(0);
      const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y','-i',`/${input}`,...tail,`/${out}`],{encoding:'utf8',timeout:120000});
      expect(result.status,result.stderr).toBe(0);expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),out).toBe(true);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses dependent substreams, reduced sample rates, encoders, mismatched muxers, containers without E-AC-3 plumbing and unported options before any output',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-eac3-refuse-');
  try{
    encode(root,encoded[1]!);
    writeFileSync(join(root,'dep71.eac3'),synthesizeEac3({seed:31,frames:6,acmod:7,lfeon:1,dependent:'compatible'}));
    writeFileSync(join(root,'reduced.eac3'),synthesizeEac3({seed:32,frames:6,acmod:2,lfeon:0,fscod:3}));
    writeFileSync(join(root,'plain.ac3'),synthesizeAc3({seed:33,frames:4,acmod:2,lfeon:0}));
    writeFileSync(join(root,'mixed.ac3'),Buffer.concat([synthesizeAc3({seed:34,frames:12,acmod:2,lfeon:0,frmsizecod:18}),readFileSync(join(root,'stereo.eac3'))]));
    for(const container of ['mp4','mkv','ts'])expect(run(['-i',join(root,'stereo.eac3'),'-c','copy',join(root,`in.${container}`)]).status).toBe(0);
    // Native decodes the 7.1 extension of compatible dependent frames; reduced sample rates fail with AVERROR_PATCHWELCOME.
    expect(run(['-i',join(root,'dep71.eac3'),'-f','s16le',join(root,'native-dep.raw')]).status).toBe(0);
    const cases:readonly (readonly [string[],RegExp])[]=[
      [['-i','/dep71.eac3','-f','s16le','/o1.raw'],/dependent substreams/],[['-i','/reduced.eac3','-f','s16le','/o2.raw'],/reduced sample rates/],
      [['-i','/stereo.eac3','/o3.eac3'],/eac3 encoder/],[['-i','/stereo.eac3','-c:a','copy','/o4.ac3'],/ac3 muxer supports only codec ac3/],
      [['-i','/plain.ac3','-c:a','copy','/o5.eac3'],/eac3 muxer supports only codec eac3/],[['-f','ac3','-i','/stereo.eac3','-f','s16le','/o6.raw'],/E-AC-3/],
      [['-c:a','ac3','-i','/stereo.eac3','-f','s16le','/o7.raw'],/ac3 decoder on an E-AC-3 stream/],[['-cpuflags','0','-i','/stereo.eac3','-f','s16le','/o8.raw'],/cpuflags/],
      [['-i','/stereo.eac3','-ac','1','-f','s16le','/o9.raw'],/downmix/],[['-drc_scale','0.5','-i','/stereo.eac3','-f','s16le','/o10.raw'],/drc_scale/],
      [['-i','/stereo.eac3','-c:a','copy','-f','wav','/o11.wav'],/stream copy/],[['-i','/stereo.eac3','-f','framemd5','-c:a','pcm_f32le','/o12.md5'],/framemd5/],
      [['-i','/in.mkv','-f','s16le','/o13.raw'],/A_EAC3/],[['-i','/in.ts','-f','s16le','/o14.raw'],/MPEG-TS/],[['-i','/in.mp4','-f','s16le','/o15.raw'],/./],
      [['-i','/mixed.ac3','-f','s16le','/o16.raw'],/E-AC-3/],
      // Leading junk leaves the first packet untimed before timed ones: outside the timestamp model, refused
      // before the output group (and its temporary file) exists, although Native writes these outputs.
      [['-f','eac3','-i','/lead.eac3','-f','framemd5','/o17.md5'],/untimed packets before timed ones/],
      [['-f','eac3','-i','/lead.eac3','-c:a','pcm_f32le','/o18.wav'],/untimed packets before timed ones/],
    ];
    const junk=Uint8Array.from({length:300},(_,i)=>(i*131+17+7)&255);
    writeFileSync(join(root,'lead.eac3'),Buffer.concat([junk,readFileSync(join(root,'stereo.eac3'))]));
    for(const [tail,ext] of [[['-f','framemd5'],'md5'],[['-c:a','pcm_f32le'],'wav']] as const)expect(run(['-f','eac3','-i',join(root,'lead.eac3'),...tail,join(root,`native-lead.${ext}`)]).status).toBe(0);
    for(const [argv,message] of cases){
      const result=await ffmpeg.exec(argv);expect(result.exitCode,argv.join(' ')).not.toBe(0);expect(JSON.stringify(result.diagnostics),argv.join(' ')).toMatch(message);
      expect(existsSync(join(root,argv.at(-1)!.slice(1))),argv.join(' ')).toBe(false);
    }
    expect(readdirSync(root).filter(name=>name.endsWith('.tmp'))).toEqual([]);
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('fails stream copy like Native when no packet yields a sample rate (frames of independent substream 1 end every packet)',async()=>{
  const {root,ffmpeg}=await setup('edgeffmpeg-eac3-sub1-');
  try{
    encode(root,encoded[1]!);
    // After each frame, a copy relabelled as independent substream 1 (CRC recomputed): the parser folds it into
    // the preceding packet, fails the last frame's header, and never sets the sample rate; decoding fails too.
    const stereo=readFileSync(join(root,'stereo.eac3')),parts:Uint8Array[]=[];
    for(let at=0;at<stereo.length;){
      const size=ac3HeaderFrame(stereo.subarray(at,at+32))!.frameSize,frame=stereo.subarray(at,at+size),copy=Uint8Array.from(frame);
      copy[2]=(copy[2]!&~0x38)|(1<<3);const crc=crc16(copy,2,size-2);copy[size-2]=crc>>8;copy[size-1]=crc&255;
      parts.push(frame,copy);at+=size;
    }
    writeFileSync(join(root,'sub1.eac3'),Buffer.concat(parts));
    for(const [tail,out] of [[['-c','copy'],'s.ec3'],[['-c:a','copy','-f','eac3'],'s.raw']] as const){
      const expected=run(['-i',join(root,'sub1.eac3'),...tail,join(root,`native-${out}`)]);
      expect(expected.status,out).toBe(234);expect(String(expected.stderr)).toMatch(/sample rate not set/);
      const result=await ffmpeg.exec(['-i','/sub1.eac3',...tail,`/${out}`]);
      expect(result.exitCode,out).toBe(234);expect(JSON.stringify(result.diagnostics)).toMatch(/sample rate not set/);
      // Native leaves the empty file its failed header write opened; this port fails before opening it.
      expect(existsSync(join(root,out)),out).toBe(false);
    }
    const decoded=run(['-i',join(root,'sub1.eac3'),'-f','s16le',join(root,'native-sub1.raw')]);expect(decoded.status).not.toBe(0);
    const result=await ffmpeg.exec(['-i','/sub1.eac3','-f','s16le','/sub1.raw']);expect(result.exitCode).not.toBe(0);
    expect(readdirSync(root).filter(name=>name.endsWith('.tmp'))).toEqual([]);
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
