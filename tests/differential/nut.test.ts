import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {openNut} from '../../packages/containers/src/nut/demux.js';
const native=resolve('.build/reference/ffmpeg');
const budget={maxResidentBytes:1<<20,maxBufferBytes:128,maxPendingPackets:2,maxCpuTimeMs:5000};
async function session(prefix:string){const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:128,maxWriteBytes:128});return {root,filesystem,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget})};}
function nativeRun(args:readonly string[]){const result=spawnSync(native,['-nostdin','-v','error','-y',...args],{maxBuffer:1<<26});return {status:result.status,stdout:result.stdout,stderr:result.stderr.toString()};}
const widths={s16le:2,s32le:4,f32le:4,u8:1} as const;
/** Deterministic PCM, optionally starting with bytes an elision header matches. */
function pcm(format:keyof typeof widths,values:number,prefix:readonly number[]=[]){
  const bytes=new Uint8Array(values*widths[format]),view=new DataView(bytes.buffer);
  for(let i=0;i<values;i++){const value=Math.imul(i+1,2654435761)>>0;if(format==='s16le')view.setInt16(i*2,value>>16,true);else if(format==='s32le')view.setInt32(i*4,value,true);else if(format==='u8')view.setUint8(i,value>>>24);else view.setFloat32(i*4,Math.sin(i/7)*0.9,true);}
  bytes.set(prefix.slice(0,bytes.length));return bytes;
}
const codecs=['pcm_s16le','pcm_s16be','pcm_s24le','pcm_s24be','pcm_s32le','pcm_s32be','pcm_f32le','pcm_f32be','pcm_f64le','pcm_f64be','pcm_u8','pcm_s8','pcm_u16le','pcm_u16be','pcm_u24le','pcm_u24be','pcm_u32le','pcm_u32be','pcm_alaw','pcm_mulaw'];
const same=(left:Buffer,right:Buffer)=>left.equals(right);
async function compare(root:string,ffmpeg:FFmpeg,label:string,before:readonly string[],input:string,after:readonly string[],output:string){
  const expected=nativeRun([...before,'-i',join(root,input),...after,join(root,`native-${output}`)]);
  expect(expected.status,`${label} native ${expected.stderr}`).toBe(0);
  const result=await ffmpeg.exec(['-y',...before,'-i',`/${input}`,...after,`/${output}`]);
  expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(0);
  expect(same(readFileSync(join(root,output)),readFileSync(join(root,`native-${output}`))),label).toBe(true);
  rmSync(join(root,output));rmSync(join(root,`native-${output}`));
}
it('muxes every PCM codec byte-identical to native for channel counts, rates, lengths and bitexact',async()=>{
  const {root,ffmpeg}=await session('edgeffmpeg-nut-mux-');let compared=0;
  try{
    for(const channels of [1,2,6])for(const length of [0,1,67,4097]){
      writeFileSync(join(root,`s16-${channels}-${length}.raw`),pcm('s16le',channels*length));
      for(const [index,codec] of codecs.entries()){
        const rate=[8000,44100,96000,1000][(index+channels+length)%4]!;
        for(const bitexact of [false,true]){
          const label=`${codec}/${channels}/${length}/${rate}/${bitexact}`;
          await compare(root,ffmpeg,label,['-f','s16le','-ar',String(rate),'-ac',String(channels)],`s16-${channels}-${length}.raw`,['-c:a',codec,...(bitexact?['-bitexact']:[]),'-f','nut'],`${codec}.nut`);compared++;
        }
      }
    }
    expect(compared).toBe(3*4*20*2);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('muxes syncpoints, the index, checksummed frames, elision headers, low rates and source conversions like native',async()=>{
  const {root,ffmpeg:small}=await session('edgeffmpeg-nut-layout-');let compared=0;
  // asetpts plans Native frames within the buffer budget.
  const large=new FFmpeg({filesystem:await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536}),backend:createMediaBackend(),budget:{...budget,maxBufferBytes:65536}});
  try{
    // 40000 stereo s16 frames: 160 kB, five syncpoints by max_distance, index with run lengths.
    writeFileSync(join(root,'long.raw'),pcm('s16le',80000));
    // 8 channels of s32 at 96 kHz: 256 kB packets, each past 2*max_distance, so every frame is checksummed and starts a syncpoint.
    writeFileSync(join(root,'wide.raw'),pcm('s32le',8*20000));
    writeFileSync(join(root,'f32.raw'),pcm('f32le',2*9000));
    // Payloads beginning with the MPEG-4 VOP and MP3 elision headers.
    writeFileSync(join(root,'vop.raw'),pcm('s16le',2*3000,[0,0,1,0xb6]));writeFileSync(join(root,'mp3.raw'),pcm('u8',3000,[0xff,0xfb,0x90]));writeFileSync(join(root,'sc.raw'),pcm('u8',3000,[0,0,1,7]));
    const cases:Array<[string,string[],string,string[]]>=[
      ['long',['-f','s16le','-ar','8000','-ac','2'],'long.raw',['-c:a','pcm_s16le']],
      ['long-s24be',['-f','s16le','-ar','44100','-ac','2'],'long.raw',['-c:a','pcm_s24be','-bitexact']],
      ['long-f64',['-f','s16le','-ar','22050','-ac','1'],'long.raw',['-c:a','pcm_f64le']],
      ['wide',['-f','s32le','-ar','96000','-ac','8'],'wide.raw',['-c:a','pcm_s32le']],
      ['wide-copy',['-f','s32le','-ar','96000','-ac','8'],'wide.raw',['-c:a','copy']],
      ['low-rate',['-f','s16le','-ar','100','-ac','1'],'long.raw',['-c:a','pcm_s16le']],
      ['rate-1001',['-f','s16le','-ar','1001','-ac','2'],'long.raw',['-c:a','pcm_u8']],
      ['copy',['-f','s16le','-ar','8000','-ac','2'],'long.raw',['-c','copy']],
      ['f32-to-s16',['-cpuflags','0','-f','f32le','-ar','48000','-ac','2'],'f32.raw',['-c:a','pcm_s16le']],
      ['vop',['-f','s16le','-ar','8000','-ac','2'],'vop.raw',['-c:a','copy']],
      ['vop-s16be',['-f','s16le','-ar','8000','-ac','2'],'vop.raw',['-c:a','pcm_s16le','-bitexact']],
      ['mp3',['-f','u8','-ar','8000','-ac','1'],'mp3.raw',['-c:a','copy']],['startcode',['-f','u8','-ar','16000','-ac','1'],'sc.raw',['-c:a','copy']],
      ['volume',['-cpuflags','0','-f','s16le','-ar','8000','-ac','2'],'long.raw',['-af','volume=0.5','-c:a','pcm_s16le']],
      ['resample',['-cpuflags','0','-f','s16le','-ar','8000','-ac','2'],'long.raw',['-ar','44100','-c:a','pcm_s16le']],
      ['mono',['-f','s16le','-ar','8000','-ac','2'],'long.raw',['-ac','1','-c:a','pcm_s16le']],
      ['trim',['-f','s16le','-ar','8000','-ac','2'],'long.raw',['-ss','0.3','-t','1.7','-c:a','pcm_s16le']],
      ['trim-copy',['-f','s16le','-ar','8000','-ac','2'],'long.raw',['-ss','0.3','-t','1.7','-c:a','copy']],
      ['input-seek',['-ss','0.25','-t','2','-f','s16le','-ar','8000','-ac','2'],'long.raw',['-c:a','pcm_s24le']],
      ['frames',['-f','s16le','-ar','8000','-ac','2'],'long.raw',['-frames:a','7','-c:a','pcm_s16le']],
      ['asetpts',['-f','s16le','-ar','8000','-ac','2'],'long.raw',['-af','asetpts=PTS+800','-c:a','pcm_s16le']],
      ['apad',['-f','s16le','-ar','8000','-ac','2'],'long.raw',['-af','apad=pad_len=1000','-c:a','pcm_s16le']]];
    for(const [label,before,input,after] of cases)for(const format of [['-f','nut'],[]]){await compare(root,label==='asetpts'||label==='apad'?large:small,`${label}/${format.length}`,before,input,[...after,...format],`${label}.nut`);compared++;}
    // Container options: syncpoints none (version 4 under -f_strict/-strict experimental), write_index, explicit defaults and flag arithmetic.
    const options=[['-syncpoints','none','-f_strict','experimental'],['-syncpoints','none','-strict','experimental'],['-syncpoints','none','-write_index','0','-f_strict','-2'],['-write_index','0'],['-write_index','false'],['-write_index','on'],
      ['-syncpoints','default'],['-syncpoints','0'],['-syncpoints','+none','-f_strict','experimental'],['-syncpoints','none-none'],['-syncpoints','4','-f_strict','experimental'],['-syncpoints','none+default','-f_strict','experimental'],['-f_strict','normal'],['-strict','very']];
    for(const [index,option] of options.entries())for(const input of ['long.raw','wide.raw']){
      const before=input==='long.raw'?['-f','s16le','-ar','8000','-ac','2']:['-f','s32le','-ar','96000','-ac','8'];
      await compare(root,small,`option ${option.join(' ')} ${input}`,before,input,['-c:a',input==='long.raw'?'pcm_s16le':'pcm_s32le',...option,'-f','nut'],`option-${index}.nut`);compared++;
    }
    expect(compared).toBe(cases.length*2+options.length*2);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('demuxes native NUT files through copy, decode, seeks through the index, limits, filters and every PCM output',async()=>{
  const {root,filesystem,ffmpeg}=await session('edgeffmpeg-nut-demux-');let compared=0;
  try{
    // 3.2 s sources (the profiles seek up to 2.5 s); the VOP source starts with an elided 00 00 01 B6.
    const sources:Array<[string,number,number,string[]]>=[
      ['s16',8000,2,['-c:a','pcm_s16le']],['s24be',44100,2,['-c:a','pcm_s24be','-bitexact']],['u8-mono',16000,1,['-c:a','pcm_u8']],['f32',8000,2,['-c:a','pcm_f32le']],
      ['alaw',8000,1,['-c:a','pcm_alaw']],['pipe',8000,2,['-c:a','pcm_s16le','-syncpoints','none','-f_strict','experimental']],['noindex',8000,2,['-c:a','pcm_s16le','-write_index','0']],
      ['vop',8000,2,['-c:a','copy']],['six',8000,6,['-c:a','pcm_s32le']]];
    for(const [name,rate,channels,after] of sources){
      const input=`${name}.raw`,before=['-f','s16le','-ar',String(rate),'-ac',String(channels)];
      writeFileSync(join(root,input),pcm('s16le',Math.round(rate*3.2)*channels,name==='vop'?[0,0,1,0xb6]:[]));
      expect(nativeRun([...before,'-i',join(root,input),...after,join(root,`${name}.nut`)]).status,name).toBe(0);
      const opened=await openNut(await filesystem.openRead(`/${name}.nut`),{maxReadBytes:128});
      expect(opened.info.container).toBe('nut');expect(opened.info.packetCount).toBeGreaterThan(0);
      // The muxer records each syncpoint's first keyframe one slot late, so the index names every syncpoint but the last.
      if(name==='noindex'||name==='pipe')expect(opened.info.index,name).toEqual([]);else expect(opened.info.index.length,name).toBe(opened.info.syncpointCount-1);
      if(name==='pipe')expect(opened.info.syncpointCount).toBe(1);
      const profiles:Array<[string[],string[],string]>=[
        [[],['-c:a','copy'],'framecrc'],[[],[],'framecrc'],[[],['-c:a','copy'],'nut'],[[],['-c:a','pcm_s16le'],'nut'],[[],[],'wav'],[[],[],'s16le'],
        [['-ss','0.3'],[],'framecrc'],[['-ss','1.337'],['-t','0.5'],'framecrc'],[['-ss','2.5'],[],'s16le'],[['-ss','0.064'],['-frames:a','3'],'framecrc'],
        [[],['-ss','0.7','-t','0.3','-c:a','copy'],'framecrc'],[[],['-ss','0.7','-t','0.3'],'framecrc'],[[],['-frames:a','5','-c:a','copy'],'framecrc'],
        [[],['-af','volume=0.5','-c:a','pcm_s16le'],'framecrc'],[['-ss','0.9'],['-af','volume=2'],'wav'],[['-guess_layout_max','0'],[],'framecrc'],[[],['-t','1.1'],'aiff']];
      for(const [index,[before2,after2,format]] of profiles.entries())for(const declared of [false,true]){
        if(format==='aiff'&&name==='six')continue;
        if(name==='pipe'&&before2.includes('-ss')){
          // Native cannot seek a syncpoints-none file ("could not seek") and then drops more than the trim: refused before output.
          const refused=await ffmpeg.exec([...before2,...(declared?['-f','nut']:[]),'-i',`/${name}.nut`,...after2,'-f',format,`/refused.${format}`]);
          expect([refused.exitCode,refused.diagnostics.at(-1)?.message]).toEqual([1,'Input seeking in a NUT file without syncpoints (syncpoints none) is not implemented: native cannot seek it']);expect(existsSync(join(root,`refused.${format}`))).toBe(false);continue;
        }
        const label=`${name}/${index}/${declared}`,flags=name==='f32'||after2.includes('-af')?['-cpuflags','0']:[];
        await compare(root,ffmpeg,label,[...flags,...before2,...(declared?['-f','nut']:[])],`${name}.nut`,[...after2,'-bitexact','-f',format],`${name}-${index}-${declared}.${format}`);compared++;
      }
    }
    // Without -bitexact: the global encoder tag is replaced by the output's (WAV ISFT, NUT info), the stream tag is kept on copy.
    for(const [index,after] of [['-c:a','copy','-f','nut'],['-c:a','pcm_s24le','-f','nut'],['-f','wav'],['-c:a','copy','-f','framecrc']].entries()){await compare(root,ffmpeg,`plain ${after.join(' ')}`,[],'s16.nut',after,`plain-${index}.out`);compared++;}
    expect(compared).toBe(9*17*2-2-5*2+4);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('refuses the default mp2 codec, broadcast syncpoints, invalid options and unimplemented inputs like native, before any output',async()=>{
  const {root,ffmpeg}=await session('edgeffmpeg-nut-refuse-');
  try{
    writeFileSync(join(root,'in.raw'),pcm('s16le',2*4000));
    const args=['-f','s16le','-ar','8000','-ac','2','-i'];
    // Native status, Edge status and message for output-side refusals.
    const refusals:Array<[string[],number,number,RegExp]>=[
      [[],0,1,/NUT default audio codec mp2 is not implemented/],
      [['-c:a','pcm_s16le','-syncpoints','none'],88,88,/require version 4/],[['-c:a','pcm_s16le','-syncpoints','timestamped'],88,88,/require version 4/],[['-c:a','pcm_s16le','-syncpoints','1'],88,88,/require version 4/],
      [['-c:a','pcm_s16le','-syncpoints','none','-f_strict','normal'],88,88,/require version 4/],
      [['-c:a','pcm_s16le','-syncpoints','timestamped','-f_strict','experimental'],0,1,/timestamped \(broadcast\) syncpoints are not implemented/],
      [['-c:a','pcm_s16le','-syncpoints','bogus'],234,234,/Unable to parse "syncpoints" option value "bogus"/],
      [['-c:a','pcm_s16le','-write_index','2'],234,234,/Unable to parse "write_index" option value "2" as boolean/],
      [['-c:a','pcm_s16le','-write_index','auto'],234,234,/as boolean/],
      [['-c:a','flac'],0,1,/Unsupported PCM codec/]];
    for(const [index,[after,status,edge,message]] of refusals.entries()){
      const expected=nativeRun([...args,join(root,'in.raw'),...after,'-f','nut',join(root,`native-${index}.nut`)]);expect(expected.status,`${index} ${expected.stderr}`).toBe(status);
      const result=await ffmpeg.exec([...args,'/in.raw',...after,'-f','nut',`/${index}.nut`]);
      expect(result.exitCode,`${index} ${JSON.stringify(result.diagnostics)}`).toBe(edge);expect(result.diagnostics.at(-1)?.message,String(index)).toMatch(message);expect(existsSync(join(root,`${index}.nut`)),String(index)).toBe(false);
    }
    // Native NUT inputs this module does not implement: the default mp2 stream, a rawvideo stream, two streams, an empty file (native: EOF before frames).
    writeFileSync(join(root,'v.yuv'),new Uint8Array(16*16*3/2*3));
    const inputs:Array<[string,string[],number,RegExp]>=[
      ['mp2',[...args,join(root,'in.raw'),'-f','nut'],1,/codec tag 0x[0-9a-f]+ is not implemented/],
      ['video',['-f','rawvideo','-pix_fmt','yuv420p','-s','16x16','-i',join(root,'v.yuv'),'-c:v','rawvideo','-f','nut'],1,/video streams are not implemented/],
      ['two',[...args,join(root,'in.raw'),...args,join(root,'in.raw'),'-map','0','-map','1','-c:a','pcm_s16le','-f','nut'],1,/more than one stream/],
      ['empty',['-f','s16le','-ar','8000','-ac','2','-i',join(root,'in.raw'),'-t','0','-c:a','pcm_s16le','-f','nut'],183,/EOF before video frames/]];
    for(const [name,create,status,message] of inputs){
      expect(nativeRun([...create,join(root,`${name}.nut`)]).status,name).toBe(0);
      const expected=nativeRun(['-i',join(root,`${name}.nut`),'-map','0:a:0?','-c:a','pcm_s16le','-f','s16le',join(root,`native-${name}.raw`)]);
      if(status===183)expect(expected.status,name).toBe(183);
      const result=await ffmpeg.exec(['-i',`/${name}.nut`,'-c:a','pcm_s16le','-f','s16le',`/${name}.raw`]);
      expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(status);expect(result.diagnostics.at(-1)?.message,name).toMatch(message);expect(existsSync(join(root,`${name}.raw`)),name).toBe(false);
    }
    // Stream copy after an input seek keeps native's syncpoint-start packets with negative timestamps: refused.
    expect(nativeRun([...args,join(root,'in.raw'),'-c:a','pcm_s16le',join(root,'ok.nut')]).status).toBe(0);
    const copySeek=await ffmpeg.exec(['-ss','0.3','-i','/ok.nut','-c:a','copy','-f','framecrc','/copy.crc']);
    expect([copySeek.exitCode,copySeek.diagnostics.at(-1)?.message]).toEqual([1,'Input seeking with stream copy from this input format is not implemented']);expect(existsSync(join(root,'copy.crc'))).toBe(false);
    // A damaged info packet before the first syncpoint: native logs it (decode_info_header's result is ignored) and succeeds; refused as unimplemented.
    const okBytes=readFileSync(join(root,'ok.nut')),syncAt=okBytes.indexOf(Buffer.from([0x4e,0x4b,0xe4,0xad,0xee,0xca,0x45,0x69]));
    expect(syncAt).toBeGreaterThan(0);expect(okBytes.indexOf(Buffer.from([0x4e,0x49,0xab,0x68,0xb5,0x96,0xba,0x78]))).toBeLessThan(syncAt);
    const badInfo=Buffer.from(okBytes);badInfo[syncAt-1]=badInfo[syncAt-1]!^1;writeFileSync(join(root,'badinfo.nut'),badInfo);
    const nativeBadInfo=nativeRun(['-i',join(root,'badinfo.nut'),'-f','framecrc',join(root,'native-badinfo.crc')]);
    expect(nativeBadInfo.status,nativeBadInfo.stderr).toBe(0);
    const badInfoRun=await ffmpeg.exec(['-i','/badinfo.nut','-f','framecrc','/badinfo.crc']);
    expect(badInfoRun.exitCode).toBe(1);expect(badInfoRun.diagnostics.at(-1)?.message).toMatch(/Damaged NUT info packet \(info header checksum mismatch; native logs it and continues\) is not implemented/);expect(existsSync(join(root,'badinfo.crc'))).toBe(false);
    const filtered=await ffmpeg.exec(['-ss','0.3','-i','/ok.nut','-af','apad=pad_len=100','-f','framecrc','/apad.crc']);
    expect(filtered.exitCode).toBe(1);expect(filtered.diagnostics.at(-1)?.message).toMatch(/Input seeking from this input format/);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('muxes and demuxes through the CLI launcher byte-identical to native',()=>{
  const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-nut-cli-'));
  try{
    writeFileSync(join(root,'in.raw'),pcm('s16le',2*30000));
    const launcher=(args:readonly string[])=>{const result=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',root,'--',...args],{encoding:'utf8'});expect(result.status,result.stderr+result.stdout).toBe(0);expect(JSON.parse(result.stdout).exitCode).toBe(0);};
    const cases:Array<[string[],string[],string]>=[
      [['-f','s16le','-ar','8000','-ac','2','-i','in.raw'],['-c:a','pcm_s16be'],'mux.nut'],
      [['-f','s16le','-ar','8000','-ac','2','-i','in.raw'],['-c:a','pcm_u8','-write_index','0','-bitexact','-f','nut'],'plain.out'],
      [['-ss','1.1','-i','mux.nut'],['-bitexact','-f','framecrc'],'seek.crc'],[['-i','mux.nut'],['-c:a','copy','-bitexact'],'copy.nut'],[['-i','mux.nut'],['-t','0.7','-bitexact'],'trim.wav']];
    for(const [before,after,output] of cases){
      const at=(args:readonly string[],prefix:string)=>args.map((arg,i)=>args[i-1]==='-i'?`${prefix}${arg}`:arg);
      expect(nativeRun([...at(before,`${root}/`),...after,join(root,`native-${output}`)]).status,output).toBe(0);
      launcher(['-y',...at(before,'/'),...after,`/${output}`]);
      expect(same(readFileSync(join(root,output)),readFileSync(join(root,`native-${output}`))),output).toBe(true);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},120000);
