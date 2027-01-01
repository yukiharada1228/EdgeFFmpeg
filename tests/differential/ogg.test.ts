import {it,expect,beforeAll,afterAll} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg,InputNotFoundError} from '@edge-ffmpeg/core';
import {FFprobe,createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {concat,readPackets,readPages,repage,writePage} from '../helpers/ogg-pages.js';

// Ogg demuxer and the ogg/oga/opus muxers against the pinned Native reference, run at test time: byte-exact Ogg files
// for FLAC/Vorbis/Opus stream copy and FLAC encoding, framemd5/framecrc listings (packet timestamps, durations and side
// data), Matroska FLAC copy, FLAC decoding, ffprobe -show_format/-show_streams/-show_packets, crafted page layouts
// (re-paged, resync garbage, corrupt and truncated pages, cut streams, a skeleton), non-bitexact files with the random
// serial normalised, Native failures and refusals; on the backend API, the Node CLI launchers and an in-memory
// filesystem for ffprobe.
const native=resolve('.build/reference/ffmpeg'),nativeProbe=resolve('.build/reference/ffprobe');
const flacModule=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm'));
let root='';
beforeAll(()=>{pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-ogg-'));mkdirSync(join(root,'cr'));});
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});
const budget={maxResidentBytes:64*1024*1024,maxBufferBytes:4*1024*1024,maxPendingPackets:64,maxCpuTimeMs:60000};
function run(args:readonly string[]){const result=spawnSync(native,['-hide_banner','-v','error',...args],{cwd:root,encoding:'utf8',timeout:60000,maxBuffer:64*1024*1024});return result;}
function gen(name:string,args:readonly string[]):string{if(!existsSync(join(root,name))){const result=run([...args,'-y',name]);if(result.status!==0)throw new Error(`Native failed: ${args.join(' ')}\n${result.stderr}`);}return name;}
async function edge(args:readonly string[]){const filesystem=await createNodeFileSystem({root,maxReadBytes:4*1024*1024,maxWriteBytes:4*1024*1024});return new FFmpeg({filesystem,backend:createMediaBackend({flac:{module:flacModule}}),budget}).exec(args);}
const abs=(args:readonly string[])=>args.map((arg,i)=>args[i-1]==='-i'?'/'+arg:arg);
/** Native writes <name>.native.<ext>; Edge writes /<name>.edge.<ext> from the same argv. Files must be identical. */
async function compare(name:string,args:readonly string[],extension:string,normalize=false):Promise<void>{
  const result=run([...args,'-y',`${name}.native.${extension}`]);
  expect(result.status,`${name}: ${result.stderr}`).toBe(0);
  const edged=await edge(['-y',...abs(args),`/${name}.edge.${extension}`]);
  expect(edged.exitCode,name+' '+JSON.stringify(edged.diagnostics)).toBe(0);
  let expected=readFileSync(join(root,`${name}.native.${extension}`)),actual=readFileSync(join(root,`${name}.edge.${extension}`));
  if(normalize){expected=Buffer.from(normalizeSerial(expected));actual=Buffer.from(normalizeSerial(actual));}
  expect(actual.length,name).toBe(expected.length);
  expect(Buffer.compare(actual,expected),name).toBe(0);
}
/** The serial number (random without bitexact) and the CRC it enters, zeroed on every page. */
function normalizeSerial(bytes:Uint8Array):Uint8Array{
  const out=Uint8Array.from(bytes),pages=readPages(out);
  expect(new Set(pages.map(page=>page.serial)).size).toBe(1);
  for(const page of pages){out.fill(0,page.offset+14,page.offset+18);out.fill(0,page.offset+22,page.offset+26);}
  return out;
}
function launcher(args:readonly string[],expectedStatus=0){
  const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--flac-wasm','.build/codecs/flac/edge-flac.wasm','--',...args],{encoding:'utf8',timeout:180000});
  expect(result.status,result.stderr+result.stdout).toBe(expectedStatus);
  return result;
}
async function refuse(args:readonly string[],message:RegExp,output:string){
  const result=await edge(['-y',...abs(args),'/'+output]);
  expect(result.exitCode,output).not.toBe(0);
  expect(result.diagnostics.at(-1)?.message,output).toMatch(message);
  expect(existsSync(join(root,output)),output).toBe(false);
}

/** Native-generated inputs: every codec, rate and layout shape the scope covers. */
function fixtures(){
  const sine=(rate:number,seconds:number,frequency=440)=>['-f','lavfi','-i',`sine=frequency=${frequency}:sample_rate=${rate}:duration=${seconds}`];
  const noise=(rate:number,seconds:number,amplitude=0.3)=>['-f','lavfi','-i',`anoisesrc=d=${seconds}:r=${rate}:a=${amplitude}`];
  const bx=['-fflags','+bitexact'];
  // Shared WAV and FLAC inputs of the encoding, copy, non-bitexact and refusal cases.
  gen('w8k.wav',['-f','lavfi','-i','sine=frequency=300:sample_rate=8000:duration=3','-c:a','pcm_s16le','-bitexact']);
  gen('wisft.wav',['-f','lavfi','-i','sine=frequency=300:sample_rate=44100:duration=1','-c:a','pcm_s16le']);
  gen('tl.flac',['-f','lavfi','-i','anoisesrc=d=6:r=44100:a=0.2','-ac','2','-c:a','flac','-bitexact','-metadata','title=Long','-metadata','DESCRIPTION=desc','-metadata','TRACKNUMBER=4','-metadata','ALBUMARTIST=Band']);
  gen('tenc.flac',['-f','lavfi','-i','sine=frequency=300:sample_rate=44100:duration=2','-c:a','flac']);
  return {
    flac:[
      gen('f44.ogg',[...sine(44100,3),'-c:a','flac',...bx]),
      gen('f8k.ogg',[...sine(8000,7,300),'-c:a','flac',...bx]),
      gen('f96.oga',[...noise(96000,2,0.5),'-ac','2','-c:a','flac','-sample_fmt','s32',...bx]),
      gen('f6ch.ogg',[...sine(48000,3,500),'-ac','6','-c:a','flac',...bx]),
      gen('fbig.ogg',[...noise(96000,1,0.9),'-ac','8','-c:a','flac','-sample_fmt','s32','-frame_size','16384','-compression_level','0',...bx]),
      gen('fshort.ogg',[...sine(44100,0.01,300),'-c:a','flac',...bx]),
      gen('ftag.ogg',[...sine(44100,1,300),'-c:a','flac','-metadata','title=T1','-metadata','album_artist=AA','-metadata','track=3','-metadata','comment=C','-metadata:s:a','artist=SA',...bx]),
      gen('fpage.ogg',[...sine(44100,3,300),'-c:a','flac','-page_duration','100000',...bx]),
      gen('fpage0.ogg',[...sine(44100,3,300),'-c:a','flac','-page_duration','0',...bx]),
      gen('fnobx.ogg',[...sine(44100,2,300),'-c:a','flac']),
    ],
    vorbis:[
      gen('v44.ogg',[...sine(44100,3),'-ac','2','-c:a','vorbis','-strict','-2',...bx]),
      gen('v22.ogg',[...sine(22050,5),'-ac','2','-c:a','vorbis','-strict','-2',...bx]),
      gen('vq8.ogg',[...noise(48000,3),'-ac','2','-c:a','vorbis','-strict','-2','-q:a','8',...bx]),
      gen('vshort.oga',[...sine(44100,0.05),'-ac','2','-c:a','vorbis','-strict','-2',...bx]),
      gen('vtag.ogg',[...sine(44100,1),'-ac','2','-c:a','vorbis','-strict','-2','-metadata','title=VT','-metadata:s:a','TRACKNUMBER=9',...bx]),
    ],
    opus:[
      gen('o1.opus',[...sine(48000,3),'-c:a','opus','-strict','-2',...bx]),
      gen('o2.opus',[...sine(48000,5),'-ac','2','-c:a','opus','-strict','-2',...bx]),
      gen('o3.opus',[...noise(48000,2),'-c:a','opus','-strict','-2','-opus_delay','20',...bx]),
      gen('o4.ogg',[...sine(48000,2),'-c:a','opus','-strict','-2','-opus_delay','2.5',...bx]),
      gen('oshort.opus',[...sine(48000,0.03),'-c:a','opus','-strict','-2',...bx]),
      gen('otag.opus',[...sine(48000,1),'-c:a','opus','-strict','-2','-metadata','title=OT','-metadata','artist=OA',...bx]),
      gen('o16k.opus',[...sine(44100,3),'-ar','48000','-c:a','opus','-strict','-2','-b:a','16k',...bx]),
    ],
  };
}

it('copies every Native Ogg FLAC, Vorbis and Opus file byte for byte into the ogg, oga and opus muxers',async()=>{
  const all=fixtures();
  for(const input of [...all.flac,...all.vorbis,...all.opus]){
    const stem=input.replace(/\./g,'_');
    if(input!=='fnobx.ogg')await compare(`copy-${stem}`,['-i',input,'-c','copy','-fflags','+bitexact'],'ogg');
    await compare(`copy-oga-${stem}`,['-i',input,'-c','copy','-bitexact','-f','oga'],'oga');
    await compare(`copy-opus-${stem}`,['-i',input,'-c:a','copy','-bitexact'],'opus');
  }
  // Muxer options, selections, frame limits and the declared input format.
  await compare('opt-page',['-i','v44.ogg','-c','copy','-fflags','+bitexact','-page_duration','50000'],'ogg');
  await compare('opt-page0',['-i','o2.opus','-c','copy','-fflags','+bitexact','-page_duration','0'],'opus');
  await compare('opt-serial',['-i','f44.ogg','-c','copy','-fflags','+bitexact','-serial_offset','2147483647'],'ogg');
  await compare('opt-map',['-i','o1.opus','-map','0:a:0','-c','copy','-fflags','+bitexact'],'ogg');
  await compare('opt-map-index',['-f','ogg','-i','vq8.ogg','-map','0:0','-c','copy','-fflags','+bitexact'],'oga');
  await compare('opt-frames',['-i','f44.ogg','-c','copy','-frames:a','17','-fflags','+bitexact'],'ogg');
  await compare('opt-frames-opus',['-i','o2.opus','-c','copy','-frames','40','-fflags','+bitexact'],'opus');
  await compare('opt-format',['-i','v22.ogg','-c','copy','-fflags','+bitexact','-f','ogg'],'bin');
},600000);

it('matches Native framemd5 and framecrc listings of Ogg input, with the skip-samples and metadata side data',async()=>{
  const all=fixtures();
  for(const input of [...all.flac,...all.vorbis,...all.opus]){
    const stem=input.replace(/\./g,'_');
    await compare(`md5-${stem}`,['-i',input,'-c','copy','-f','framemd5'],'md5');
    await compare(`crc-${stem}`,['-i',input,'-c','copy','-bitexact','-f','framecrc'],'crc');
  }
  await compare('md5-frames',['-i','vq8.ogg','-c','copy','-frames','9','-f','framemd5'],'md5');
},600000);

it('encodes WAV and raw PCM to FLAC in Ogg byte for byte, with options, rates, layouts and time limits',async()=>{
  fixtures();
  const wav=(name:string,args:readonly string[])=>gen(name,[...args,'-bitexact']);
  const w8=wav('w8k.wav',['-f','lavfi','-i','sine=frequency=300:sample_rate=8000:duration=3','-c:a','pcm_s16le']);
  const w96=wav('w96.wav',['-f','lavfi','-i','sine=frequency=300:sample_rate=96000:duration=2','-ac','2','-c:a','pcm_s24le']);
  const w6=wav('w6.wav',['-f','lavfi','-i','sine=frequency=300:sample_rate=48000:duration=2.5','-ac','6','-c:a','pcm_s16le']);
  const long=wav('wlong.wav',['-f','lavfi','-i','anoisesrc=d=12:r=44100:a=0.2','-ac','2','-c:a','pcm_s16le']);
  const tiny=wav('wtiny.wav',['-f','lavfi','-i','sine=frequency=300:sample_rate=44100:duration=0.001','-c:a','pcm_s16le']);
  const isft=gen('wisft.wav',['-f','lavfi','-i','sine=frequency=300:sample_rate=44100:duration=1','-c:a','pcm_s16le']);
  const raw=gen('raw.s16',['-f','lavfi','-i','sine=frequency=300:sample_rate=16000:duration=2','-f','s16le','-c:a','pcm_s16le']);
  const bx=['-fflags','+bitexact'];
  await compare('enc-8k',['-i',w8,...bx],'ogg');
  await compare('enc-96k-s32',['-i',w96,...bx],'ogg');
  await compare('enc-6ch-oga',['-i',w6,'-bitexact'],'oga');
  await compare('enc-long',['-i',long,...bx],'ogg');
  await compare('enc-page0',['-i',long,...bx,'-page_duration','0'],'ogg');
  await compare('enc-page-short',['-i',long,...bx,'-page_duration','250000'],'ogg');
  await compare('enc-level8',['-i',long,...bx,'-compression_level','8'],'ogg');
  await compare('enc-level0',['-i',long,...bx,'-compression_level','0','-serial_offset','77'],'ogg');
  await compare('enc-fixed',['-i',long,'-c:a','flac','-lpc_type','fixed',...bx,'-f','ogg'],'bin');
  await compare('enc-tiny',['-i',tiny,...bx],'ogg');
  await compare('enc-isft',['-i',isft,...bx],'ogg');
  await compare('enc-raw',['-f','s16le','-ar','16000','-ac','1','-i',raw,...bx],'ogg');
  await compare('enc-t',['-i',long,'-t','2.5',...bx],'ogg');
  await compare('enc-oga',['-i',w8,...bx,'-f','oga'],'bin');
},600000);

it('copies FLAC files into Ogg with their Vorbis comments and the FLAC copy time selection',async()=>{
  fixtures();
  const long=gen('tl.flac',['-f','lavfi','-i','anoisesrc=d=6:r=44100:a=0.2','-ac','2','-c:a','flac','-bitexact','-metadata','title=Long','-metadata','DESCRIPTION=desc','-metadata','TRACKNUMBER=4','-metadata','ALBUMARTIST=Band']);
  const s24=gen('t24.flac',['-f','lavfi','-i','sine=frequency=300:sample_rate=96000:duration=2','-ac','2','-c:a','flac','-sample_fmt','s32','-bitexact']);
  const lavf=gen('tenc.flac',['-f','lavfi','-i','sine=frequency=300:sample_rate=44100:duration=2','-c:a','flac']);
  const bx=['-fflags','+bitexact'];
  await compare('flac-copy-tags',['-i',long,'-c','copy',...bx],'ogg');
  await compare('flac-copy-24',['-i',s24,'-c','copy',...bx],'oga');
  await compare('flac-copy-page',['-i',long,'-c','copy',...bx,'-page_duration','300000'],'ogg');
  await compare('flac-copy-input-ss',['-ss','1.5','-i',long,'-c','copy',...bx],'ogg');
  await compare('flac-copy-t',['-i',long,'-c','copy','-t','2',...bx],'ogg');
  await compare('flac-copy-output-ss',['-i',long,'-c','copy','-ss','1',...bx],'ogg');
  await compare('flac-copy-opus',['-i',lavf,'-c','copy','-bitexact'],'opus');
  await compare('flac-copy-serial',['-i',lavf,'-c:a','copy',...bx,'-serial_offset','12345'],'ogg');
},300000);

it('writes non-bitexact Ogg files identical to Native apart from the random serial number',async()=>{
  const all=fixtures();
  await compare('nobx-enc',['-i','wisft.wav'],'ogg',true);
  await compare('nobx-enc-oga',['-i','w8k.wav'],'oga',true);
  await compare('nobx-flac-copy',['-i','tenc.flac','-c','copy'],'ogg',true);
  await compare('nobx-vorbis',['-i',all.vorbis[0]!,'-c','copy'],'ogg',true);
  await compare('nobx-opus',['-i',all.opus[1]!,'-c','copy'],'opus',true);
  await compare('nobx-lavf-input',['-i','fnobx.ogg','-c','copy'],'oga',true);
  // Two runs draw different serial numbers, as av_get_random_seed does.
  const first=readPages(readFileSync(join(root,'nobx-vorbis.edge.ogg')))[0]!.serial;
  await edge(['-y','-i','/'+all.vorbis[0]!,'-c','copy','/nobx-again.ogg']);
  expect(readPages(readFileSync(join(root,'nobx-again.ogg')))[0]!.serial).not.toBe(first);
},300000);

it('copies Ogg FLAC into Matroska and decodes it through the FLAC backend like Native',async()=>{
  fixtures();
  await compare('mkv-8k',['-i','f8k.ogg','-c','copy','-fflags','+bitexact'],'mkv');
  await compare('mkv-tags',['-i','ftag.ogg','-c','copy','-bitexact'],'mkv');
  await compare('mkv-96k',['-i','f96.oga','-c','copy','-bitexact'],'mkv');
  await compare('dec-wav',['-i','f8k.ogg'],'wav');
  await compare('dec-96k',['-i','f96.oga'],'wav');
  await compare('dec-aiff',['-i','f8k.ogg'],'aiff');
  await compare('dec-s32',['-i','f96.oga','-f','s32le'],'raw');
  await compare('dec-short',['-i','fshort.ogg'],'wav');
  await compare('dec-6ch',['-i','f6ch.ogg'],'wav');
  await compare('dec-big',['-i','fbig.ogg','-c:a','pcm_s32le'],'wav');
},300000);

/** The crafted inputs: re-paged streams, resync garbage, corrupt, truncated and cut streams, and a skeleton. */
function craft():string[]{
  const names:string[]=[];
  const w=(name:string,bytes:Uint8Array)=>{writeFileSync(join(root,'cr',name),bytes);names.push('cr/'+name);};
  for(const [source,headers] of [['ftag.ogg',2],['v22.ogg',3],['o2.opus',2],['f44.ogg',2],['vq8.ogg',3],['o3.opus',2]] as const){
    const bytes=readFileSync(join(root,source)),packets=readPackets(bytes),stem=source.replace('.','_');
    w(`${stem}-small.ogg`,concat(repage(packets,{serial:0x1234,headers,maxSegments:7})));
    w(`${stem}-one.ogg`,concat(repage(packets,{serial:77,headers,maxSegments:255,flushEvery:1})));
    w(`${stem}-three.ogg`,concat(repage(packets,{serial:5,headers,maxSegments:40,flushEvery:3})));
    const pages=readPages(bytes).map(page=>bytes.slice(page.offset,page.offset+27+page.segments.length+page.data.length));
    w(`${stem}-garbage.ogg`,concat(pages.flatMap((page,i)=>i===2||i===5?[Uint8Array.from([0x4f,0x67,0x67,1,2,3,4,5,6,7,8,9]),page]:[page])));
    w(`${stem}-corrupt.ogg`,concat(pages.map((page,i)=>{if(i!==Math.floor(pages.length/2))return page;const copy=page.slice();copy[copy.length-1]!^=0x55;return copy;})));
    const whole=concat(pages);w(`${stem}-trunc.ogg`,whole.subarray(0,whole.length-Math.min(40,pages.at(-1)!.length-10)));
    w(`${stem}-cut.ogg`,concat([...pages.slice(0,2),...pages.slice(Math.min(pages.length-1,6))]));
    const serial=readPages(bytes)[0]!.serial,head=new Uint8Array(64),headView=new DataView(head.buffer);
    head.set([...'fishead'].map(c=>c.charCodeAt(0)));headView.setUint16(8,3,true);headView.setBigInt64(20,1000n,true);headView.setBigInt64(36,1000n,true);
    const bone=new Uint8Array(52),boneView=new DataView(bone.buffer);bone.set([...'fisbone'].map(c=>c.charCodeAt(0)));boneView.setUint32(8,44,true);boneView.setUint32(12,serial,true);boneView.setUint32(16,headers,true);boneView.setBigInt64(20,1n,true);boneView.setBigInt64(28,48000n,true);
    const skeleton=(sequence:number,flags:number,data:Uint8Array)=>writePage({serial:999,flags,granule:0n,sequence,segments:[data.length],data});
    w(`${stem}-skeleton.ogg`,concat([skeleton(0,2,head),pages[0]!,skeleton(1,0,bone),pages[1]!,skeleton(2,4,new Uint8Array(0)),...pages.slice(2)]));
  }
  return names;
}

it('matches Native on crafted page layouts: re-paged, resynchronised, corrupt, truncated, cut and skeleton streams',async()=>{
  fixtures();
  let natives=0;
  for(const input of craft()){
    const stem=input.replace(/[/.]/g,'_');
    for(const [kind,extension,args] of [['md5','md5',['-c','copy','-f','framemd5']],['copy','ogg',['-c','copy','-fflags','+bitexact']]] as const){
      const nativeResult=run(['-i',input,...args,'-y',`${stem}.${kind}.native.${extension}`]);
      if(nativeResult.status!==0){
        // Native fails to open the truncated single-data-page stream with AVERROR_EOF.
        const edged=await edge(['-y',...abs(['-i',input]),...args,`/${stem}.${kind}.edge.${extension}`]);
        expect(nativeResult.status,input).toBe(187);expect(edged.exitCode,input).toBe(187);
        expect(edged.diagnostics.at(-1)?.message).toBe('Error opening input: End of file');
        natives++;continue;
      }
      await compare(`${stem}.${kind}`,['-i',input,...args],extension);
    }
  }
  expect(natives).toBe(2);
},600000);

function probeNative(args:readonly string[]){const result=spawnSync(nativeProbe,args,{cwd:root,timeout:60000,maxBuffer:64*1024*1024});return {status:result.status,stdout:result.stdout as Buffer,stderr:result.stderr.toString().replace(/ @ 0x[0-9a-f]+\]/g,' @ 0x0]')};}
const memoryProbe=()=>new FFprobe({filesystem:{async openRead(path){const file=join(root,path.replace(/^\//,''));if(!existsSync(file))throw new InputNotFoundError(path);const bytes=readFileSync(file);return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.subarray(Number(offset),Number(offset)+Math.min(length,1000));}};},async openWrite(){throw new Error('ffprobe never writes');}},maxReadBytes:1000});

it('matches Native ffprobe -show_format, -show_streams and -show_packets on every Ogg input and writer',async()=>{
  const all=fixtures(),crafted=craft().filter(name=>!name.includes('skeleton'));
  const node=new FFprobe({filesystem:await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:4096}),maxReadBytes:65536}),memory=memoryProbe();
  let lines=0;
  const variants:readonly (readonly string[])[]=[['-show_format','-show_streams'],['-show_packets','-show_streams','-show_format','-of','json'],['-show_packets','-of','json=c=1','-select_streams','a'],['-show_streams','-show_packets','-of','default=nw=1'],['-show_format','-of','json','-f','ogg'],['-show_packets','-select_streams','v']];
  for(const input of [...all.flac,...all.vorbis,...all.opus,...crafted]){
    for(const variant of variants){
      const args=['-v','error',...variant,input],expected=probeNative(args);
      for(const probe of [node,memory]){
        const result=await probe.exec(args);
        expect(result.exitCode,args.join(' ')).toBe(expected.status);
        expect(Buffer.from(result.stdout).toString('latin1'),args.join(' ')).toBe(expected.stdout.toString('latin1'));
        // Native's CRC mismatch log lines (av_log at error level) are not reproduced; clean files print nothing.
        if(!expected.stderr.includes('CRC mismatch'))expect(result.stderr,args.join(' ')).toBe(expected.stderr);
      }
      lines++;
    }
  }
  expect(lines).toBeGreaterThan(300);
  // The Node ffprobe launcher prints the same bytes.
  const cli=spawnSync(process.execPath,['tools/cli/ffprobe.mjs','--root',root,'--','-v','error','-show_packets','-show_streams','-show_format','o1.opus'],{timeout:120000});
  expect(cli.status).toBe(0);expect(Buffer.compare(cli.stdout,probeNative(['-v','error','-show_packets','-show_streams','-show_format','o1.opus']).stdout)).toBe(0);
  // Scope limits of the port: skeleton streams and packet listings of other formats are refused by name.
  const skeleton=await node.exec(['-v','error','-show_streams','cr/ftag_ogg-skeleton.ogg']);
  expect(skeleton.exitCode).toBe(1);expect(skeleton.stderr).toMatch(/skeleton/);
  const wav=await node.exec(['-v','error','-show_packets','w8k.wav']);
  expect(wav.exitCode).toBe(1);expect(wav.stderr).toMatch(/-show_packets is implemented for Ogg and text subtitle \(SRT\/ASS\/WebVTT\) inputs only/);
},900000);

it('runs the Node CLI launcher on every Ogg route with the same bytes',async()=>{
  fixtures();
  for(const [name,args,extension] of [
    ['cli-copy',['-i','/v44.ogg','-c','copy','-fflags','+bitexact'],'ogg'],
    ['cli-md5',['-i','/o2.opus','-c','copy','-f','framemd5'],'md5'],
    ['cli-enc',['-i','/w8k.wav','-fflags','+bitexact'],'ogg'],
    ['cli-flac',['-i','/tl.flac','-c','copy','-fflags','+bitexact'],'oga'],
    ['cli-mkv',['-i','/f8k.ogg','-c','copy','-bitexact'],'mkv'],
    ['cli-dec',['-i','/f8k.ogg'],'wav'],
    ['cli-vorbis',['-i','/v44.ogg'],'wav'],
    ['cli-opus',['-i','/o1.opus'],'wav'],
  ] as const){
    launcher(['-y',...args,`/${name}.edge.${extension}`]);
    const nativeArgs=args.map(arg=>arg.replace(/^\//,''));
    expect(run([...nativeArgs,'-y',`${name}.native.${extension}`]).status).toBe(0);
    expect(Buffer.compare(readFileSync(join(root,`${name}.edge.${extension}`)),readFileSync(join(root,`${name}.native.${extension}`))),name).toBe(0);
  }
  // Opus decoding is implemented (docs/contributing/opus.md); output time selection after it is still refused.
  const refused=launcher(['-y','-i','/o1.opus','-t','1','/cli-refused.wav'],1);
  expect(refused.stdout+refused.stderr).toMatch(/Opus output time selection is not supported/);
  expect(existsSync(join(root,'cli-refused.wav'))).toBe(false);
},600000);

it('refuses unported Ogg requests before any output, where Native succeeds',async()=>{
  fixtures();
  // Each refusal is a command Native completes.
  const cases:[readonly string[],RegExp,string][]=[
    [['-i','v44.ogg','-t','1'],/Vorbis output time selection is not supported/,'r-vorbis.wav'],
    [['-i','o1.opus','-t','1'],/Opus output time selection is not supported/,'r-opus.wav'],
    [['-i','f44.ogg','-c:a','flac','-fflags','+bitexact'],/requires stream copy/,'r-reencode.ogg'],
    [['-i','tl.flac','-fflags','+bitexact'],/requires stream copy/,'r-flac-reencode.ogg'],
    [['-i','f44.ogg','-ss','1','-c','copy','-fflags','+bitexact'],/-ss on Ogg stream copy is not implemented/,'r-ss.ogg'],
    [['-ss','1','-i','f44.ogg','-c','copy','-fflags','+bitexact'],/-ss on Ogg input is not implemented/,'r-input-ss.ogg'],
    [['-i','f44.ogg','-t','1'],/-t on decoded Ogg input is not implemented/,'r-dec-t.wav'],
    [['-i','f44.ogg','-c','copy','-metadata','title=x','-fflags','+bitexact'],/Unsupported output option for Ogg stream copy: -metadata/,'r-metadata.ogg'],
    [['-i','w8k.wav','-strict','-2'],/Opus encoding is not implemented/,'r-enc.opus'],
    [['-i','w8k.wav','-ac','2','-c:a','vorbis','-strict','-2','-fflags','+bitexact'],/Unsupported output option: -strict/,'r-vorbis-enc.ogg'],
  ];
  for(const [args,message,output] of cases){
    expect(run([...args,'-y',`native-${output}`]).status,output).toBe(0);
    await refuse(args,message,output);
  }
  // Ogg Vorbis and Opus stream copy into Matroska is implemented (docs/contributing/webm-mux.md): byte-exact with Native.
  await compare('mkv-vorbis',['-i','v44.ogg','-c','copy','-bitexact'],'mkv');
  await compare('mkv-opus',['-i','o1.opus','-c','copy','-bitexact'],'mkv');
  // Chained and multiplexed logical streams, and codecs outside FLAC/Vorbis/Opus.
  const f44=readFileSync(join(root,'f44.ogg')),o1=readFileSync(join(root,'o1.opus'));
  const relink=(bytes:Uint8Array,delta:number)=>concat(readPages(bytes).map(page=>writePage({serial:page.serial+delta,flags:page.flags,granule:page.granule,sequence:page.sequence,segments:page.segments,data:page.data})));
  writeFileSync(join(root,'chained.ogg'),concat([f44,relink(f44,1)]));
  const a=readPages(f44),b=readPages(relink(o1,5)),slice=(bytes:Uint8Array,page:{offset:number;segments:readonly number[];data:Uint8Array})=>bytes.subarray(page.offset,page.offset+27+page.segments.length+page.data.length);
  const o1relinked=relink(o1,5);
  writeFileSync(join(root,'multiplexed.ogg'),concat([slice(f44,a[0]!),slice(o1relinked,b[0]!),...a.slice(1).map(page=>slice(f44,page)),...b.slice(1).map(page=>slice(o1relinked,page))]));
  const theora=new Uint8Array(42);theora.set([0x80,...[...'theora'].map(c=>c.charCodeAt(0)),3,2,1]);
  writeFileSync(join(root,'theora.ogg'),writePage({serial:3,flags:2,granule:0n,sequence:0,segments:[42],data:theora}));
  for(const [input,message] of [['chained.ogg',/Chained Ogg streams/],['multiplexed.ogg',/more than one audio stream|In-band OpusTags/],['theora.ogg',/Ogg theora streams are not implemented/]] as const){
    await refuse(['-i',input,'-c','copy','-f','framemd5'],message,`r-${input}.md5`);
  }
  expect(run(['-i','chained.ogg','-c','copy','-f','framemd5','-y','native-chained.md5']).status).toBe(0);
  expect(run(['-i','multiplexed.ogg','-map','0','-c','copy','-f','framemd5','-y','native-multiplexed.md5']).status).toBe(0);
  // Out-of-range muxer options fail like AVOptions (exit 222) and write nothing.
  const range=await edge(['-y','-i','/w8k.wav','-serial_offset','-1','-fflags','+bitexact','/r-range.ogg']);
  expect(range.exitCode).toBe(222);expect(existsSync(join(root,'r-range.ogg'))).toBe(false);
  expect(run(['-i','w8k.wav','-serial_offset','-1','-y','native-range.ogg']).status).toBe(222);
},300000);
