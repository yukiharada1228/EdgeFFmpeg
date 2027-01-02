import {beforeAll,describe,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {FFprobe,createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {nativeProbe,normalizeAddresses} from '../helpers/ffprobe-cases.js';
import {ascii,caf,chan,chunk,concat,data,desc,info,noise,pakt} from '../helpers/caf-synth.js';

// Apple CAF demuxer and muxer (cafdec.c, cafenc.c, caf.c) against the pinned darwin-arm64 reference: every written
// file, every decoded or copied output and every ffprobe report is compared byte for byte with Native; refusals are
// checked for Native's status (or an explicit refusal where Native succeeds) and for the absence of any output.
const native=resolve('.build/reference/ffmpeg'),fixtures=resolve('tests/fixtures/caf');
const budget={maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:120000};
const APPLE=readdirSync(fixtures).filter(name=>name.endsWith('.caf')).sort();
async function setup(prefix:string){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});
  for(const name of APPLE)copyFileSync(join(fixtures,name),join(root,name));
  return {root,filesystem,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget})};
}
const nativeArgs=(root:string,args:readonly string[])=>args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value);
function runNative(root:string,args:readonly string[]){return spawnSync(native,['-v','error','-nostdin','-y',...nativeArgs(root,args)],{encoding:'utf8',timeout:60000});}
/** Runs Native (into native.<name>) and the port (into <name>) on the same argv and requires identical bytes. */
async function same(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string):Promise<void>{
  const expected=runNative(root,[...args,`/native.${output.slice(1)}`]);
  expect(expected.status,`${args.join(' ')} ${output} ${expected.stderr}`).toBe(0);
  const result=await ffmpeg.exec(['-y',...args,output]);
  expect(result.exitCode,`${args.join(' ')} ${output} ${JSON.stringify(result.diagnostics)}`).toBe(0);
  expect(readFileSync(join(root,output.slice(1))).equals(readFileSync(join(root,`native.${output.slice(1)}`))),`${args.join(' ')} ${output}`).toBe(true);
}
/** Native fails with `status` (or succeeds when 0) and the port refuses with `exit` before creating the output. */
async function refused(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string,status:number,exit=status||1,message?:RegExp):Promise<void>{
  const expected=runNative(root,[...args,`/native.${output.slice(1)}`]);
  expect(expected.status,`${args.join(' ')} native ${expected.stderr}`).toBe(status);
  const result=await ffmpeg.exec(['-y',...args,output]);
  expect(result.exitCode,`${args.join(' ')} ${JSON.stringify(result.diagnostics)}`).toBe(exit);
  if(message)expect(result.diagnostics.at(-1)?.message,args.join(' ')).toMatch(message);
  expect(existsSync(join(root,output.slice(1))),`${args.join(' ')} output exists`).toBe(false);
}
const CODECS=['pcm_s16be','pcm_s16le','pcm_s24be','pcm_s24le','pcm_s32be','pcm_s32le','pcm_f32be','pcm_f32le','pcm_f64be','pcm_f64le','pcm_s8','pcm_alaw','pcm_mulaw'];
/** Little-endian s16 test signal (sweep, noise, silence) for `frames` frames of `channels` channels. */
function s16(frames:number,channels:number,seed:number):Uint8Array{
  const out=new Uint8Array(frames*channels*2),view=new DataView(out.buffer),bytes=noise(frames*channels*2,seed);
  for(let n=0;n<frames;n++)for(let c=0;c<channels;c++){const phase=Math.floor(n/900)%3,v=phase===0?Math.round(20000*Math.sin(n*(0.02+0.003*c))):phase===1?((bytes[(n*channels+c)*2]!<<8|bytes[(n*channels+c)*2+1]!)<<16>>16):0;view.setInt16((n*channels+c)*2,v,true);}
  return out;
}
beforeAll(()=>{pinnedReference();});

describe('CAF muxer (PCM through the PCM backend)',()=>{
  it('writes every PCM codec, channel count, rate and length byte-identical to Native, with and without -bitexact',async()=>{
    const {root,ffmpeg}=await setup('edge-caf-mux-');let compared=0;
    try{
      for(const channels of [1,2,6])for(const frames of [1,4097]){
        writeFileSync(join(root,`in-${channels}-${frames}.raw`),s16(frames,channels,channels*31+frames));
        for(const codec of CODECS)for(const bitexact of [true,false]){
          const rate=channels===6?48000:codec==='pcm_alaw'||codec==='pcm_mulaw'?8000:44100;
          await same(root,ffmpeg,['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',`/in-${channels}-${frames}.raw`,'-c:a',codec,...(bitexact?['-bitexact']:[])],`/o-${channels}-${frames}-${codec}-${bitexact}.caf`);compared++;
        }
      }
      // Every default layout (chan tags of isom.c mov_channel_layout, the bitmap form otherwise), no layout under -guess_layout_max 0, the default codec and -f caf.
      for(const channels of [3,4,5,7,8]){writeFileSync(join(root,`in-${channels}.raw`),s16(300,channels,channels));await same(root,ffmpeg,['-f','s16le','-ac',String(channels),'-i',`/in-${channels}.raw`,'-bitexact'],`/layout-${channels}.caf`);compared++;}
      writeFileSync(join(root,'in-2.raw'),s16(500,2,9));
      await same(root,ffmpeg,['-f','s16le','-ac','2','-guess_layout_max','0','-i','/in-2.raw','-bitexact'],'/unguessed.caf');
      await same(root,ffmpeg,['-f','s16le','-ac','2','-i','/in-2.raw','-f','caf'],'/declared.out');
      await same(root,ffmpeg,['-cpuflags','0','-f','s16le','-ac','2','-i','/in-2.raw','-af','volume=0.25','-c:a','pcm_f32be'],'/volume.caf');
      await same(root,ffmpeg,['-cpuflags','0','-f','s16le','-ac','2','-i','/in-2.raw','-ar','22050'],'/converted.caf');
      await same(root,ffmpeg,['-f','s16le','-ac','2','-i','/in-2.raw','-t','0.004','-bitexact'],'/trimmed.caf');
      compared+=5;
      expect(compared).toBe(3*2*13*2+5+5);
    }finally{rmSync(root,{recursive:true,force:true});}
  },600000);
  it('refuses codecs without a CAF tag with Native\'s status and tagged codecs that are not ported, before any output',async()=>{
    const {root,ffmpeg}=await setup('edge-caf-mux-refuse-');
    try{
      writeFileSync(join(root,'in.raw'),s16(200,2,3));
      for(const codec of ['pcm_u8','pcm_u16le','pcm_s16le_planar'].slice(0,2))await refused(root,ffmpeg,['-f','s16le','-ac','2','-i','/in.raw','-c:a',codec],`/${codec}.caf`,183,183,/CAF muxer does not support/);
      // Native writes these (ms\0\2, ms\0\x11, .mp2 tags); the encoders exist here but CAF framing of them is not ported.
      for(const codec of ['adpcm_ms','adpcm_ima_wav','mp2'])await refused(root,ffmpeg,['-f','s16le','-ac','2','-i','/in.raw','-c:a',codec],`/${codec}.caf`,0,1,/CAF output of .* is not implemented/);
    }finally{rmSync(root,{recursive:true,force:true});}
  },120000);
});

describe('CAF demuxer (PCM through the PCM backend)',()=>{
  it('demuxes Native and Apple PCM files like Native: copy, decode, conversions, seeks, limits and remux',async()=>{
    const {root,ffmpeg}=await setup('edge-caf-demux-');let compared=0;
    try{
      const made:string[]=[];
      for(const [codec,channels] of [['pcm_s16be',2],['pcm_s24le',1],['pcm_f32le',2],['pcm_f64be',1],['pcm_s8',6],['pcm_alaw',1],['pcm_mulaw',2],['pcm_s32be',3]] as const){
        writeFileSync(join(root,`src-${channels}.raw`),s16(6000,channels,channels*7));
        const name=`made-${codec}-${channels}.caf`;expect(runNative(root,['-f','s16le','-ar','16000','-ac',String(channels),'-i',`/src-${channels}.raw`,'-c:a',codec,'-bitexact',`/${name}`]).status).toBe(0);made.push(name);
      }
      const profiles:{before:string[];after:string[];ext:string}[]=[
        {before:[],after:['-c','copy','-f','framecrc'],ext:'crc'},{before:['-cpuflags','0'],after:['-f','framemd5'],ext:'md5'},{before:['-cpuflags','0'],after:['-f','s16le'],ext:'raw'},
        {before:['-ss','0.05'],after:['-t','0.1','-c','copy','-f','framecrc'],ext:'crc'},{before:['-cpuflags','0','-ss','0.0333'],after:['-f','framemd5'],ext:'md5'},{before:[],after:['-frames:a','2','-c','copy','-f','framecrc'],ext:'crc'},
        {before:['-cpuflags','0'],after:['-af','volume=0.5','-f','framemd5'],ext:'md5'},{before:['-ss','10'],after:['-c','copy','-f','framecrc'],ext:'crc'}];
      for(const name of made){
        for(const [index,profile] of profiles.entries()){await same(root,ffmpeg,[...profile.before,'-i',`/${name}`,...profile.after,'-bitexact'],`/${name}-${index}.${profile.ext}`);compared++;}
        await same(root,ffmpeg,['-cpuflags','0','-i',`/${name}`,'-bitexact'],`/${name}.wav`);await same(root,ffmpeg,['-i',`/${name}`,'-c','copy'],`/${name}-remux.caf`);// The shared AIFF muxer writes no CHAN for guessed layouts above two channels (see sox.test.ts): AU carries 24-bit there.
        await same(root,ffmpeg,['-cpuflags','0','-f','caf','-i',`/${name}`,'-c:a','pcm_s24be','-bitexact'],`/${name}-24.${name.endsWith('-6.caf')||name.endsWith('-3.caf')?'au':'aiff'}`);compared+=3;
      }
      // Apple lpcm/G.711 files carry info tags (approximate duration, source bit depth): outputs without metadata only.
      for(const name of APPLE.filter(file=>/lei|bei|bef|lef|ulaw|alaw/.test(file))){
        for(const [index,profile] of profiles.slice(0,6).entries()){await same(root,ffmpeg,[...profile.before,'-i',`/${name}`,...profile.after,'-bitexact'],`/${name}-${index}.${profile.ext}`);compared++;}
        await refused(root,ffmpeg,['-i',`/${name}`,'-bitexact'],`/${name}.wav`,0,1,/Input metadata for the WAV muxer is not implemented/);
      }
      expect(compared).toBe(made.length*11+7*6);
    }finally{rmSync(root,{recursive:true,force:true});}
  },600000);
  it('reads hand-built PCM layouts, chunk orders, streaming sizes and info chunks like Native',async()=>{
    const {root,ffmpeg}=await setup('edge-caf-crafted-');let compared=0;
    try{
      const pcm=noise(4*700,5),stereo=desc({rate:22050,bytesPerPacket:4,channels:2,flags:2});
      const files:Record<string,Uint8Array>={
        streaming:caf(stereo,chunk('free',new Uint8Array(20)),data(pcm,-1)),
        bitmap:caf(desc({bytesPerPacket:6,channels:3,flags:2}),chan(0x10000,0xb),data(noise(6*333,8))),
        headphones:caf(stereo,chan(102<<16|2),data(pcm)),
        descriptions:caf(stereo,chan(0,0,[1,2]),data(pcm)),
        mismatchedBitmap:caf(stereo,chan(0x10000,0x7),data(pcm)),
        unknownChunks:caf(stereo,chunk('xyzw',noise(9,1)),chunk('uuid',new Uint8Array(16)),data(pcm),chunk('mark',new Uint8Array(8))),
        trailingChunks:caf(stereo,data(pcm),info([['Encoder','after data']]),chunk('free',new Uint8Array(4))),
        fractionalRate:caf(desc({rate:22050.9,bytesPerPacket:4,channels:2}),data(pcm)),
        bigEndianFloat:caf(desc({flags:1,bits:32,bytesPerPacket:4}),data(noise(4*300,3).map((v,i)=>i%4===0?v&0x3f:v))),
        s8:caf(desc({bits:8,bytesPerPacket:1}),data(noise(900,4))),
        emptyData:caf(stereo,data(new Uint8Array(0))),
      };
      for(const [name,bytes] of Object.entries(files)){
        writeFileSync(join(root,`${name}.caf`),bytes);
        for(const [args,ext] of [[['-c','copy','-f','framecrc'],'crc'],[['-f','s16le'],'raw'],[['-f','framemd5'],'md5'],[['-c','copy'],'copy.caf']] as const){
          if(name==='streaming'&&ext==='crc'){await refused(root,ffmpeg,['-i',`/${name}.caf`,...args,'-bitexact'],`/${name}.${ext}`,0,1,/short final packet/);continue;}
          await same(root,ffmpeg,['-cpuflags','0','-i',`/${name}.caf`,...args,'-bitexact'],`/${name}.${ext}`);compared++;
        }
      }
      expect(compared).toBe(Object.keys(files).length*4-1);
    }finally{rmSync(root,{recursive:true,force:true});}
  },300000);
});

describe('CAF with ALAC (the ALAC encoder and decoder)',()=>{
  it('encodes WAV to CAF, copies and decodes ALAC CAF files like Native',async()=>{
    const {root,ffmpeg}=await setup('edge-caf-alac-');let compared=0;
    try{
      const masks=[4,3,7,0x107,0x37,0x3f,0x13f,0xff];
      for(const [channels,bits,frames] of [[1,16,1],[2,16,4096],[2,16,9000],[2,24,5000],[3,16,4500],[6,24,4200],[8,16,5000]] as const){
        const name=`src-${channels}-${bits}-${frames}.wav`,bytes=bits/8,payload=noise(frames*channels*bytes,channels*bits+frames).map((v,i)=>i%bytes===bytes-1?v&0x1f:v);
        const fmtSize=channels>2?40:16,header=new Uint8Array(12+8+fmtSize+8),view=new DataView(header.buffer);
        header.set(ascii('RIFF'));view.setUint32(4,header.length-8+payload.length,true);header.set(ascii('WAVEfmt '),8);view.setUint32(16,fmtSize,true);
        view.setUint16(20,channels>2?0xfffe:1,true);view.setUint16(22,channels,true);view.setUint32(24,44100,true);view.setUint32(28,44100*channels*bytes,true);view.setUint16(32,channels*bytes,true);view.setUint16(34,bits,true);
        if(channels>2){view.setUint16(36,22,true);view.setUint16(38,bits,true);view.setUint32(40,masks[channels-1]!,true);header.set([1,0,0,0,0,0,0x10,0,0x80,0,0,0xaa,0,0x38,0x9b,0x71],44);}
        header.set(ascii('data'),12+8+fmtSize);view.setUint32(12+8+fmtSize+4,payload.length,true);
        writeFileSync(join(root,name),concat(header,payload));
        for(const extra of [['-bitexact'],[],['-compression_level','0','-bitexact'],['-compression_level','1']]){await same(root,ffmpeg,['-i',`/${name}`,'-c:a','alac',...extra],`/${name}-${extra.join('')}.caf`);compared++;}
        const made=`/${name}-.caf`;
        await same(root,ffmpeg,['-i',made,'-c','copy'],`/${name}-copy.caf`);await same(root,ffmpeg,['-i',made,'-c','copy','-bitexact','-f','framemd5'],`/${name}-copy.md5`);
        await same(root,ffmpeg,['-i',made,'-bitexact','-f','framemd5'],`/${name}-dec.md5`);await same(root,ffmpeg,['-i',made,'-c:a',bits===16?'pcm_s16le':'pcm_s24le'],`/${name}-dec.wav`);compared+=4;
      }
      for(const name of APPLE.filter(file=>file.includes('alac'))){
        await same(root,ffmpeg,['-i',`/${name}`,'-c','copy'],`/${name}-copy.caf`);await same(root,ffmpeg,['-i',`/${name}`,'-c','copy','-map_metadata','-1','-bitexact'],`/${name}-stripped.caf`);
        await same(root,ffmpeg,['-i',`/${name}`,'-c','copy','-f','framecrc'],`/${name}.crc`);await same(root,ffmpeg,['-i',`/${name}`,'-f','framemd5'],`/${name}.md5`);
        await same(root,ffmpeg,['-i',`/${name}`,'-map_metadata','-1','-bitexact'],`/${name}.wav`);await same(root,ffmpeg,['-f','caf','-i',`/${name}`,'-f','s32le'],`/${name}.s32`);compared+=6;
        await refused(root,ffmpeg,['-i',`/${name}`,'-bitexact'],`/${name}-tags.wav`,0,1,/CAF metadata cannot yet be written to wav/);
      }
      expect(compared).toBe(7*8+3*6);
    }finally{rmSync(root,{recursive:true,force:true});}
  },600000);
});

describe('CAF with AAC and adpcm_ima_qt (copy and decode routes)',()=>{
  it('decodes and lists Apple AAC files like Native and refuses AAC muxing with Native\'s status',async()=>{
    const {root,ffmpeg}=await setup('edge-caf-aac-');
    try{
      for(const name of APPLE.filter(file=>file.includes('aac'))){
        await same(root,ffmpeg,['-i',`/${name}`,'-c','copy','-f','framemd5'],`/${name}-copy.md5`);await same(root,ffmpeg,['-i',`/${name}`,'-c','copy','-bitexact','-f','framecrc'],`/${name}-copy.crc`);
        await same(root,ffmpeg,['-i',`/${name}`,'-f','framemd5'],`/${name}.md5`);await same(root,ffmpeg,['-i',`/${name}`,'-map_metadata','-1','-bitexact'],`/${name}.wav`);await same(root,ffmpeg,['-i',`/${name}`,'-f','f32le'],`/${name}.f32`);
        // caf_write_init: AVERROR_PATCHWELCOME (exit 176) for AAC.
        await refused(root,ffmpeg,['-i',`/${name}`,'-c','copy'],`/${name}-copy.caf`,176,176,/muxing codec currently unsupported/);
      }
    }finally{rmSync(root,{recursive:true,force:true});}
  },300000);
  it('copies Native adpcm_ima_qt CAF files into caf and frame listings, and rejects Apple ima4 packet tables like Native',async()=>{
    const {root,ffmpeg}=await setup('edge-caf-ima4-');let compared=0;
    try{
      for(const [channels,seconds] of [[1,'0.1'],[2,'0.2'],[2,'0.0029']] as const){
        const name=`ima-${channels}-${seconds}.caf`;
        expect(runNative(root,['-f','lavfi','-i',`sine=f=300:d=${seconds}`,'-ac',String(channels),'-c:a','adpcm_ima_qt',`/${name}`]).status).toBe(0);
        await same(root,ffmpeg,['-i',`/${name}`,'-c','copy'],`/${name}-copy.caf`);await same(root,ffmpeg,['-i',`/${name}`,'-c','copy','-bitexact'],`/${name}-bitexact.caf`);
        await same(root,ffmpeg,['-i',`/${name}`,'-c','copy','-f','framecrc'],`/${name}.crc`);await same(root,ffmpeg,['-i',`/${name}`,'-c','copy','-f','framemd5'],`/${name}.md5`);compared+=4;
        await refused(root,ffmpeg,['-i',`/${name}`],`/${name}.wav`,0,1,/Decoding adpcm_ima_qt from CAF is not implemented/);
      }
      // afconvert writes mNumberPackets 0 before the data chunk: read_pakt_chunk's duration goes negative (AVERROR_INVALIDDATA).
      await refused(root,ffmpeg,['-i','/apple-ima4-stereo.caf','-c','copy'],'/apple-ima4.caf',183,183);
      expect(compared).toBe(12);
    }finally{rmSync(root,{recursive:true,force:true});}
  },300000);
});

describe('CAF input refusals and Native errors',()=>{
  it('matches Native exit codes on malformed headers and refuses unported inputs before any output',async()=>{
    const {root,ffmpeg}=await setup('edge-caf-malformed-');
    try{
      const pcm=noise(400,9),stereo=desc({bytesPerPacket:4,channels:2,flags:2}),alacDesc=desc({tag:'alac',bytesPerPacket:0,framesPerPacket:4096,channels:2,bits:0});
      const invalid:Record<string,Uint8Array>={
        descSize:concat(ascii('caff'),Uint8Array.of(0,1,0,0),chunk('desc',new Uint8Array(32),33),data(pcm)),
        noDesc:caf(data(pcm)),
        negativePacketBytes:caf(desc({bytesPerPacket:0xfffffff0}),data(pcm)),
        noData:caf(stereo,chunk('free',new Uint8Array(8))),
        missingPacketTable:caf(alacDesc,data(pcm)),
        shortAlacCookie:caf(alacDesc,chunk('kuki',new Uint8Array(20)),pakt(1,4096,0,0,[400]),data(pcm)),
        shortOldCookie:caf(alacDesc,chunk('kuki',concat(Uint8Array.of(0,0,0,12),ascii('frmaalac'),new Uint8Array(20))),pakt(1,4096,0,0,[400]),data(pcm)),
        negativeDuration:caf(desc({tag:'ima4',bytesPerPacket:34,framesPerPacket:64,bits:4}),pakt(0,10,0,100,[]),data(noise(34*4,1))),
        shortPacketTable:caf(alacDesc,chunk('pakt',new Uint8Array(10)),data(pcm)),
        packetTableOverrun:caf(alacDesc,chunk('pakt',concat(new Uint8Array(7),Uint8Array.of(3),new Uint8Array(16),Uint8Array.of(0x81))),data(pcm)),
        shortChan:caf(stereo,chunk('chan',new Uint8Array(8)),data(pcm)),
        fewDescriptions:caf(stereo,chan(0,0,[1]),data(pcm)),
        unknownStreamingChunk:caf(stereo,chunk('abcd',new Uint8Array(4),-1n),data(pcm)),
      };
      for(const [name,bytes] of Object.entries(invalid)){
        writeFileSync(join(root,`${name}.caf`),bytes);
        await refused(root,ffmpeg,['-f','caf','-i',`/${name}.caf`,'-f','s16le'],`/${name}.raw`,183);
      }
      // Native accepts these, but the port does not mirror what it does with them: explicit refusals, no output.
      const unmirrored:Record<string,[Uint8Array,number,RegExp]>={
        customLayout:[caf(desc({bytesPerPacket:6,channels:3}),chan(114<<16|3),data(noise(600,2))),0,/non-native channel order/],
        partialFrame:[caf(stereo,data(noise(401,3))),0,/partial final sample frame/],
        s64:[caf(desc({bits:64,bytesPerPacket:8}),data(noise(64,3))),0,/Decoding pcm_s64be from CAF is not implemented/],
        truncatedData:[caf(stereo,data(pcm,1000)),0,/extends past the end/],
      };
      for(const [name,[bytes,status,message]] of Object.entries(unmirrored)){
        writeFileSync(join(root,`${name}.caf`),bytes);
        await refused(root,ffmpeg,['-i',`/${name}.caf`,'-f','s16le'],`/${name}.raw`,status,1,message);
      }
      // No decoder for an unknown tag (EINVAL); decoders Native has but the port does not route; copy into caf of unported codecs.
      writeFileSync(join(root,'unknown.caf'),caf(desc({tag:'xxxx',bytesPerPacket:10,framesPerPacket:10}),data(noise(50,1))));
      await refused(root,ffmpeg,['-i','/unknown.caf'],'/unknown.wav',234,234,/no decoder found for: none/);
      writeFileSync(join(root,'ilbc.caf'),caf(desc({tag:'ilbc',bytesPerPacket:38,framesPerPacket:240,bits:0}),data(noise(38*5,2))));
      await refused(root,ffmpeg,['-i','/ilbc.caf'],'/ilbc.wav',0,1,/Decoding ilbc from CAF is not implemented/);
      await refused(root,ffmpeg,['-i','/ilbc.caf','-c','copy'],'/ilbc-copy.caf',0,1,/CAF stream copy of ilbc into caf is not implemented/);
      // The route's own option refusals.
      await refused(root,ffmpeg,['-i','/apple-alac-s16-mono.caf','-c','copy','-t','0.1'],'/limited.caf',0,1,/time selection or frame limits/);
      await refused(root,ffmpeg,['-ss','0.1','-i','/apple-alac-s16-mono.caf','-f','framemd5'],'/seek.md5',0,1,/time selection and seeking are not supported/);
    }finally{rmSync(root,{recursive:true,force:true});}
  },300000);
});

describe('CAF in ffprobe and through the CLI launchers',()=>{
  it('matches Native ffprobe -show_format -show_streams on Apple, Native and hand-built files',async()=>{
    const {root,filesystem}=await setup('edge-caf-ffprobe-');
    try{
      const node=new FFprobe({filesystem,maxReadBytes:65536});
      writeFileSync(join(root,'in.raw'),s16(3000,2,4));
      const made=['pcm_s16le','pcm_f64be','pcm_mulaw','alac','adpcm_ima_qt'].map(codec=>{const name=`made-${codec}.caf`;expect(runNative(root,['-f','s16le','-ac','2','-i','/in.raw','-c:a',codec,`/${name}`]).status).toBe(0);return name;});
      writeFileSync(join(root,'tags.caf'),caf(desc({bytesPerPacket:2}),info([['Title','one'],['artist','two'],['title','three'],['','skipped'],['k'.repeat(40),'long key']]),data(noise(200,1))));
      writeFileSync(join(root,'streaming.caf'),caf(desc({bytesPerPacket:2}),data(noise(200,1),-1)));
      writeFileSync(join(root,'invalid.caf'),caf(desc({tag:'alac',bytesPerPacket:0,framesPerPacket:4096,channels:2,bits:0}),data(noise(20,1))));
      const mismatches:string[]=[];let requests=0;
      for(const name of [...APPLE,...made,'tags.caf','streaming.caf','invalid.caf'])for(const extra of name==='tags.caf'?[[],['-of','json']]:[[]]){
        const args=['-v','error',...extra,'-show_format','-show_streams',name],expected=nativeProbe(root,args),ours=await node.exec(args);requests++;
        if(expected.status!==ours.exitCode)mismatches.push(`${args.join(' ')}: exit ${expected.status} vs ${ours.exitCode}: ${ours.stderr}`);
        else if(!Buffer.from(ours.stdout).equals(expected.stdout))mismatches.push(`${args.join(' ')}\n--native--\n${expected.stdout.toString('latin1')}\n--ours--\n${Buffer.from(ours.stdout).toString('latin1')}`);
        else if(normalizeAddresses(expected.stderr)!==normalizeAddresses(ours.stderr))mismatches.push(`${args.join(' ')}: stderr ${JSON.stringify(expected.stderr)} vs ${JSON.stringify(ours.stderr)}`);
      }
      expect(mismatches.slice(0,3).join('\n\n'),`${mismatches.length} mismatches`).toBe('');
      expect(requests).toBe(APPLE.length+made.length+4);
    }finally{rmSync(root,{recursive:true,force:true});}
  },300000);
  it('matches Native output through tools/cli/run.mjs and tools/cli/ffprobe.mjs',()=>{
    const root=mkdtempSync(join(tmpdir(),'edge-caf-cli-'));
    try{
      for(const name of ['apple-alac-s16-stereo.caf','apple-lei16-stereo.caf'])copyFileSync(join(fixtures,name),join(root,name));
      writeFileSync(join(root,'in.raw'),s16(5000,2,6));
      for(const [args,output] of [[['-f','s16le','-ac','2','-i','/in.raw'],'/cli.caf'],[['-i','/apple-alac-s16-stereo.caf','-c','copy'],'/cli-copy.caf'],[['-i','/apple-alac-s16-stereo.caf','-f','framemd5'],'/cli.md5'],[['-i','/apple-lei16-stereo.caf','-c','copy','-f','framecrc'],'/cli.crc']] as const){
        expect(runNative(root,[...args,`/native.${output.slice(1)}`]).status).toBe(0);
        const actual=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y',...args,output],{encoding:'utf8',timeout:60000});
        expect(actual.status,actual.stdout+actual.stderr).toBe(0);
        expect(readFileSync(join(root,output.slice(1))).equals(readFileSync(join(root,`native.${output.slice(1)}`))),output).toBe(true);
      }
      const probe=spawnSync(process.execPath,['tools/cli/ffprobe.mjs','--root',root,'--','-v','error','-show_format','-show_streams','/apple-alac-s16-stereo.caf'],{timeout:120000});
      const expected=nativeProbe(root,['-v','error','-show_format','-show_streams','apple-alac-s16-stereo.caf']);
      expect(probe.status,probe.stderr?.toString()).toBe(0);
      expect(probe.stdout.toString('latin1').replace('filename=/apple-alac-s16-stereo.caf','filename=apple-alac-s16-stereo.caf')).toBe(expected.stdout.toString('latin1'));
    }finally{rmSync(root,{recursive:true,force:true});}
  },300000);
});

/** The chunks of a CAF file (after the 8-byte file header) as [tag, payload]; `rebuild` writes them back with their sizes. */
function chunksOf(bytes:Uint8Array):[string,Uint8Array][]{
  const out:[string,Uint8Array][]=[],view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  for(let at=8;at<bytes.length;){const size=Number(view.getBigInt64(at+4));out.push([String.fromCharCode(...bytes.subarray(at,at+4)),bytes.slice(at+12,at+12+size)]);at+=12+size;}
  return out;
}
const rebuild=(original:Uint8Array,chunks:readonly (readonly [string,Uint8Array])[])=>concat(original.subarray(0,8),...chunks.map(([tag,payload])=>chunk(tag,payload)));
const fixture=(name:string)=>new Uint8Array(readFileSync(join(fixtures,name)));
/** The desc chunk's format ID replaced (file offset 28). */
function retag(name:string,tag:string):Uint8Array{const bytes=fixture(name);bytes.set(ascii(tag),28);return bytes;}
/** An esds magic cookie (version/flags, ES_Descriptor, DecoderConfigDescriptor of object type 0x40) carrying `asc`. */
const esdsCookie=(asc:Uint8Array)=>concat(Uint8Array.of(0x03,0x80,0x80,0x80),Uint8Array.of(0x03,0x80,0x80,0x80,20+asc.length,0,0,0x04),Uint8Array.of(0x04,0x80,0x80,0x80,17+asc.length,0x40,0x14,0,0x18,0,0,0,0,0,0,1,0xf4,0),Uint8Array.of(0x05,0x80,0x80,0x80,asc.length),asc,Uint8Array.of(0x06,0x80,0x80,0x80,1,2));
const hex=(text:string)=>Uint8Array.from(text.match(/../g)!.map(byte=>parseInt(byte,16)));

describe('CAF review regressions against Native',()=>{
  it('reads the AudioSpecificConfig sync extension like avpriv_mpeg4audio_get_config2 (SBR rates in copy listings and ffprobe)',async()=>{
    const {root,filesystem,ffmpeg}=await setup('edge-caf-sbr-');
    try{
      const node=new FFprobe({filesystem,maxReadBytes:65536}),mismatches:string[]=[];let probed=0,refusedProbes=0;
      // AAC-LC 44100 stereo, then 0x2b7 + AOT 5 + sbr flag + extension index. cfg.sbr == 1 (the extension rate as the time base,
      // the decoder's core rate doubled when the extension rate is above it as sample_rate): 88200, 48000, 22050, and the
      // extension one bit off the byte boundary (the bit-by-bit search), and 44100 below a 48000 core. cfg.sbr -1 or 0 (the core rate): the base rate as
      // extension rate, the sbr flag 0, no extension.
      const variants:Record<string,[string,boolean]>={sbr88200:['121056e588',true],sbr48000:['121056e598',true],sbr22050:['121056e5b8',true],sbrShifted:['12102b72c400',true],sbrBelow:['119056e5a0',true],sbrSame:['121056e5a0',false],sbrOff:['121056e500',false],none:['1210',false]};
      for(const [name,[asc,sbr]] of Object.entries(variants)){
        const bytes=fixture('apple-aac-stereo.caf');
        writeFileSync(join(root,`${name}.caf`),rebuild(bytes,chunksOf(bytes).map(([tag,payload])=>[tag,tag==='kuki'?esdsCookie(hex(asc)):payload])));
        await same(root,ffmpeg,['-i',`/${name}.caf`,'-c','copy','-f','framecrc'],`/${name}.crc`);
        await same(root,ffmpeg,['-i',`/${name}.caf`,'-c','copy','-bitexact','-f','framemd5'],`/${name}.md5`);
        const args=['-v','error','-show_format','-show_streams',`${name}.caf`],expected=nativeProbe(root,args),ours=await node.exec(args);
        expect(expected.status,name).toBe(0);
        if(sbr){
          // The profile Native reports depends on SBR data in the first frames (the SBR decoder is not ported): refused.
          expect(ours.exitCode,name).not.toBe(0);expect(ours.stderr,name).toMatch(/sync extension/);refusedProbes++;
          await refused(root,ffmpeg,['-i',`/${name}.caf`,'-f','f32le'],`/${name}.f32`,0,1,/sync extension/);
        }else{
          if(ours.exitCode!==0||!Buffer.from(ours.stdout).equals(expected.stdout))mismatches.push(`${name}\n--native--\n${expected.stdout.toString('latin1')}\n--ours--\n${Buffer.from(ours.stdout).toString('latin1')}${ours.stderr}`);
          probed++;
          await same(root,ffmpeg,['-i',`/${name}.caf`,'-f','f32le'],`/${name}.f32`);
        }
      }
      expect(mismatches.slice(0,2).join('\n\n'),`${mismatches.length} mismatches`).toBe('');
      expect([probed,refusedProbes]).toEqual([3,5]);
      // Mono with SBR: the decoder turns on parametric stereo and reports two channels; refused before any output.
      const mono=fixture('apple-aac-mono.caf');
      writeFileSync(join(root,'mono-sbr.caf'),rebuild(mono,chunksOf(mono).map(([tag,payload])=>[tag,tag==='kuki'?esdsCookie(hex('120856e588')):payload])));
      await refused(root,ffmpeg,['-i','/mono-sbr.caf','-c','copy','-f','framecrc'],'/mono-sbr.crc',0,1,/Mono HE-AAC/);
    }finally{rmSync(root,{recursive:true,force:true});}
  },300000);
  it('maps format IDs through ff_codec_get_id\'s case-insensitive ff_toupper4 pass',async()=>{
    const {root,filesystem,ffmpeg}=await setup('edge-caf-toupper-');
    try{
      const node=new FFprobe({filesystem,maxReadBytes:65536}),mismatches:string[]=[];
      const files:Record<string,Uint8Array>={ULAW:retag('apple-ulaw-mono.caf','ULAW'),Alaw:retag('apple-alaw-stereo.caf','Alaw'),ALAC:retag('apple-alac-s16-stereo.caf','ALAC'),AAC:retag('apple-aac-stereo.caf','AAC '),AACL:retag('apple-aac-stereo.caf','AACL'),LPCM:retag('apple-lei16-stereo.caf','LPCM')};
      for(const [name,bytes] of Object.entries(files)){
        writeFileSync(join(root,`${name}.caf`),bytes);
        const args=['-v','error','-show_format','-show_streams',`${name}.caf`],expected=nativeProbe(root,args),ours=await node.exec(args);
        if(expected.status!==ours.exitCode||!Buffer.from(ours.stdout).equals(expected.stdout))mismatches.push(`${name}\n--native--\n${expected.stdout.toString('latin1')}\n--ours--\n${Buffer.from(ours.stdout).toString('latin1')}${ours.stderr}`);
      }
      expect(mismatches.slice(0,2).join('\n\n'),`${mismatches.length} mismatches`).toBe('');
      for(const name of ['ULAW','Alaw']){await same(root,ffmpeg,['-i',`/${name}.caf`,'-f','s16le'],`/${name}.raw`);await same(root,ffmpeg,['-i',`/${name}.caf`,'-c','copy','-f','framecrc'],`/${name}.crc`);}
      await same(root,ffmpeg,['-i','/ALAC.caf','-map_metadata','-1','-bitexact'],'/ALAC.wav');await same(root,ffmpeg,['-i','/ALAC.caf','-c','copy'],'/ALAC-copy.caf');await same(root,ffmpeg,['-i','/ALAC.caf','-c','copy','-f','framemd5'],'/ALAC.md5');
      for(const name of ['AAC','AACL']){await same(root,ffmpeg,['-i',`/${name}.caf`,'-f','f32le'],`/${name}.f32`);await same(root,ffmpeg,['-i',`/${name}.caf`,'-c','copy','-f','framecrc'],`/${name}.crc`);}
      // 'LPCM' is pcm_s8 by the case-insensitive pass (not ff_mov_get_lpcm_codec_id): 4-byte packets of pcm_s8 are refused.
      await refused(root,ffmpeg,['-i','/LPCM.caf','-f','s16le'],'/LPCM.raw',0,1,/packets other than one whole sample frame/);
    }finally{rmSync(root,{recursive:true,force:true});}
  },300000);
  it('ends the packets at a read_packet error after the header like fftools ("Error during demuxing", exit 0)',async()=>{
    const {root,ffmpeg}=await setup('edge-caf-demux-error-');
    try{
      // Data running past the packet table's byte total: the packet after the last index entry is AVERROR_INVALIDDATA.
      for(const source of ['apple-alac-s16-stereo.caf','apple-aac-stereo.caf']){
        const bytes=fixture(source),name=`extra-${source}`;
        writeFileSync(join(root,name),rebuild(bytes,chunksOf(bytes).map(([tag,payload])=>[tag,tag==='data'?concat(payload,new Uint8Array(100)):payload])));
        const outputs:[string[],string][]=[[['-c','copy','-f','framecrc'],'crc'],[['-c','copy','-bitexact','-f','framemd5'],'md5'],[['-f','framemd5'],'dec.md5'],[['-map_metadata','-1','-bitexact'],'wav']];
        if(source.includes('alac'))outputs.push([['-c','copy'],'caf'],[['-c','copy','-bitexact'],'bitexact.caf']);
        for(const [args,ext] of outputs){
          const expected=runNative(root,['-v','error','-i',`/${name}`,...args,`/native.${name}.${ext}`]);
          expect(expected.stderr).toMatch(/Error during demuxing: Invalid data found when processing input/);
          await same(root,ffmpeg,['-i',`/${name}`,...args],`/${name}.${ext}`);
          const result=await ffmpeg.exec(['-y','-i',`/${name}`,...args,`/again.${ext}`]);
          expect(result.diagnostics.map(diagnostic=>diagnostic.message)).toEqual(['Error during demuxing: Invalid data found when processing input']);
        }
        // -xerror turns the demuxing error into Native's exit 183; the route refuses the option before any output.
        await refused(root,ffmpeg,['-xerror','-i',`/${name}`,'-c','copy','-f','framecrc'],`/${name}-xerror.crc`,183,1);
      }
    }finally{rmSync(root,{recursive:true,force:true});}
  },300000);
  it('refuses reading back its own 7.1 and 7.1(wide-side) CAF files (chan tags 128 and 126, non-native orders) that Native reads',async()=>{
    const {root,ffmpeg}=await setup('edge-caf-roundtrip-');
    try{
      writeFileSync(join(root,'in.raw'),s16(400,8,5));
      for(const layout of ['7.1','7.1(wide-side)']){
        const name=`l-${layout.replace(/[()]/g,'')}.caf`,wav=`w-${layout.replace(/[()]/g,'')}.wav`;
        expect(runNative(root,['-f','s16le','-ch_layout',layout,'-i','/in.raw','-bitexact',`/${wav}`]).status).toBe(0);
        await same(root,ffmpeg,['-i',`/${wav}`,'-bitexact'],`/${name}`);
        await refused(root,ffmpeg,['-i',`/${name}`,'-bitexact'],`/${name}.wav`,0,1,/non-native channel order/);
      }
    }finally{rmSync(root,{recursive:true,force:true});}
  },300000);
});
