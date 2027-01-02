import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFprobe} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {verifyH264Reference} from '../helpers/h264-mp4-corpus.js';
import {craftedWavCases,refusedWavCases,nativeEncode,nativeProbe,normalizeAddresses,rebuildFlac,vorbisComment,streamInfoWith,writeFixture} from '../helpers/ffprobe-cases.js';

/** In-memory VFS: the library path without any runtime adapter. */
const memoryProbe=(files:ReadonlyMap<string,Uint8Array>)=>new FFprobe({filesystem:{async openRead(path){const bytes=files.get(path.replace(/^\//,''));if(!bytes){const {InputNotFoundError}=await import('@edge-ffmpeg/core');throw new InputNotFoundError(path);}return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+Math.min(length,1000));}};},async openWrite(){throw new Error('ffprobe never writes');}},maxReadBytes:1000});
const views=['default','json','json=c=1','default=nw=1','default=nk=1:nw=1'] as const;

interface Mismatch {args:string;path:string;detail:string}
function compare(mismatches:Mismatch[],path:string,args:readonly string[],native:{status:number;stdout:Buffer;stderr:string},ours:{exitCode:number;stdout:Uint8Array;stderr:string}){
 const detail:string[]=[];
 if(native.status!==ours.exitCode)detail.push(`exit ${native.status} vs ${ours.exitCode}`);
 if(!Buffer.from(ours.stdout).equals(native.stdout))detail.push(`stdout\n--native--\n${native.stdout.toString('latin1')}\n--ours--\n${Buffer.from(ours.stdout).toString('latin1')}`);
 if(normalizeAddresses(native.stderr)!==normalizeAddresses(ours.stderr))detail.push(`stderr ${JSON.stringify(native.stderr)} vs ${JSON.stringify(ours.stderr)}`);
 if(detail.length)mismatches.push({args:args.join(' '),path,detail:detail.join('\n')});
}

it('matches Native ffprobe -show_streams/-show_format byte for byte on WAV, FLAC and raw PCM through the library and Node paths',async()=>{
 verifyH264Reference();
 const root=mkdtempSync(join(tmpdir(),'edge-ffprobe-'));
 try{
  const files=new Map<string,Uint8Array>(),requests:string[][]=[];
  const add=(name:string,bytes:Uint8Array)=>{files.set(name,bytes);writeFixture(root,name,bytes);};
  // Native-encoded fixtures: every WAV PCM codec, channel counts with and without WAVEFORMATEXTENSIBLE, metadata.
  for(const codec of ['pcm_u8','pcm_s16le','pcm_s24le','pcm_s32le','pcm_f32le','pcm_f64le','pcm_alaw','pcm_mulaw'])for(const channels of [1,2,6]){
   const name=`${codec}-${channels}.wav`;files.set(name,nativeEncode(root,name,['-f','lavfi','-i','sine=d=0.37:r=22050','-ac',String(channels),'-c:a',codec,'-metadata','title=T '+codec,'-metadata','artist=Ärtist','-metadata','comment=x']));
  }
  files.set('hires.wav',nativeEncode(root,'hires.wav',['-f','lavfi','-i','sine=d=0.21:r=96000','-c:a','pcm_s24le']));
  files.set('bitexact.wav',nativeEncode(root,'bitexact.wav',['-f','lavfi','-i','sine=d=1.001:r=44100','-bitexact','-c:a','pcm_s16le']));
  for(const [name,bytes] of craftedWavCases())add(name,bytes);
  // FLAC: bit depths, channel counts, Vorbis comments, unknown totals and channel masks.
  const flacSources:[string,string[]][]=[
   ['s16-stereo.flac',['-f','lavfi','-i','sine=d=0.5:r=44100','-ac','2','-metadata','title=Hello','-metadata','ALBUMARTIST=AA']],
   ['s24-51.flac',['-f','lavfi','-i','sine=d=0.25:r=48000','-ac','6','-sample_fmt','s32','-metadata','FooBar=x','-metadata','TRACKNUMBER=3','-metadata','DESCRIPTION=desc']],
   ['mono-8k.flac',['-f','lavfi','-i','sine=d=1.3:r=8000','-ac','1']],
   ['quad.flac',['-f','lavfi','-i','sine=d=0.2:r=32000','-ac','4']],
   ['eight.flac',['-f','lavfi','-i','sine=d=0.2:r=16000','-ac','8']],
   ['bitexact.flac',['-f','lavfi','-i','sine=d=0.3:r=22050','-bitexact']],
  ];
  for(const [name,args] of flacSources)files.set(name,nativeEncode(root,name,args));
  const base=files.get('s16-stereo.flac')!;
  const crafted=new Map<string,Uint8Array>([
   ['unknown-total.flac',rebuildFlac(base,[[0,streamInfoWith(base,info=>{info[13]!&=0xf0;info.fill(0,14,18);})]])],
   ['comments.flac',rebuildFlac(base,[[0,new Uint8Array()],[4,vorbisComment('vendor',['TITLE=a','title=b','Artist=x','DISCNUMBER=2','DISCSUBTITLE=sub','noequals','=novalue','novalue=','key=v=w','ENC=éè'])]])],
   ['comments-two-blocks.flac',rebuildFlac(base,[[0,new Uint8Array()],[4,vorbisComment('v',['A=1','B=2'])],[1,new Uint8Array(16)],[4,vorbisComment('v',['A=3','C=4'])]])],
   ['mask-side.flac',rebuildFlac(files.get('s24-51.flac')!,[[0,new Uint8Array()],[4,vorbisComment('v',['WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x60f','X=y','Z=w'])]])],
   ['mask-octal.flac',rebuildFlac(base,[[0,new Uint8Array()],[4,vorbisComment('v',['A=1','waveformatextensible_channel_mask= 03','B=2'])]])],
   ['mask-mismatch.flac',rebuildFlac(base,[[0,new Uint8Array()],[4,vorbisComment('v',['WAVEFORMATEXTENSIBLE_CHANNEL_MASK=7'])]])],
   ['mask-invalid.flac',rebuildFlac(base,[[0,new Uint8Array()],[4,vorbisComment('v',['WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x40000'])]])],
   ['mask-negative.flac',rebuildFlac(base,[[0,new Uint8Array()],[4,vorbisComment('v',['WAVEFORMATEXTENSIBLE_CHANNEL_MASK=-3'])]])],
   ['comment-invalid-utf8.flac',rebuildFlac(base,[[0,new Uint8Array()],[4,vorbisComment('v',[Uint8Array.of(0x4b,0x3d,0xc0,0x80,0x41)])]])],
   ['comment-short.flac',rebuildFlac(base,[[0,new Uint8Array()],[4,Uint8Array.of(1,2,3)]])],
   ['comment-truncated-count.flac',rebuildFlac(base,[[0,new Uint8Array()],[4,vorbisComment('v',['A=1']).subarray(0,19)]])],
   ['padding-application.flac',rebuildFlac(base,[[0,new Uint8Array()],[1,new Uint8Array(40)],[2,Uint8Array.of(1,2,3,4,5)],[3,new Uint8Array(18)],[4,vorbisComment('v',['K=v'])],[7,new Uint8Array(3)]])],
   ['padding-first.flac',rebuildFlac(base,[[1,new Uint8Array(4)],[0,new Uint8Array()]])],
   ['seektable-first.flac',rebuildFlac(base,[[3,new Uint8Array(18)],[0,new Uint8Array()]])],
   ['two-streaminfo.flac',rebuildFlac(base,[[0,new Uint8Array()],[0,new Uint8Array()]])],
  ]);
  for(const [name,bytes] of crafted)add(name,bytes);
  files.set('raw.pcm',files.get('pcm_s16le-2.wav')!.subarray(100));writeFixture(root,'raw.pcm',files.get('raw.pcm')!);
  files.set('raw-odd.pcm',files.get('raw.pcm')!.subarray(0,1001));writeFixture(root,'raw-odd.pcm',files.get('raw-odd.pcm')!);
  // Names exercising UTF-8 validation and JSON escaping of the printed filename.
  for(const name of ['tone \u00e9\u6f22.wav','q"uote.wav'])add(name,files.get('pcm_u8-1.wav')!);
  for(const name of ['tone \u00e9\u6f22.wav','q"uote.wav'])for(const view of ['default','json'])requests.push(['-v','error','-of',view,'-show_format',name]);
  files.set('empty.bin',new Uint8Array());writeFixture(root,'empty.bin',new Uint8Array());
  mkdirSync(join(root,'folder'));
  // A first block other than STREAMINFO scores only AVPROBE_SCORE_EXTENSION, where other probes could win: compared forced only.
  const forcedOnly=new Set(['padding-first.flac','seektable-first.flac']);
  for(const name of forcedOnly)for(const view of ['default','json'])requests.push(['-v','error','-f','flac','-of',view,'-show_streams','-show_format',name]);
  for(const name of [...files.keys()].filter(n=>/\.(wav|flac)$/.test(n)&&!forcedOnly.has(n)))for(const view of views)requests.push(['-v','error','-of',view,'-show_streams','-show_format',name]);
  for(const name of ['pcm_s16le-2.wav','s16-stereo.flac','comments.flac'])requests.push(['-v','error','-show_format',name],['-v','error','-show_streams','-of','json',name],['-v','error',name],['-v','error','-of','json',name],['-v','quiet','-show_format',name],['-v','error','-select_streams','a','-show_streams',name],['-v','error','-select_streams','a:0','-of','json','-show_streams',name],['-v','error','-select_streams','v','-show_streams','-show_format',name],['-v','error','-select_streams','v','-of','json','-show_streams',name],['-v','error','-select_streams','1','-show_streams',name],['-v','error','-select_streams','a:1','-of','json','-show_streams',name]);
  for(const fmt of ['s16le','s16be','u8','s8','s24le','s24be','u24le','u24be','s32le','s32be','u32le','u32be','u16le','u16be','f32le','f32be','f64le','f64be','alaw','mulaw'])for(const file of ['raw.pcm','raw-odd.pcm','empty.bin'])requests.push(['-v','error','-f',fmt,'-show_streams','-show_format',file]);
  requests.push(['-v','error','-f','s16le','-sample_rate','48000','-ch_layout','5.1','-of','json','-show_streams','-show_format','raw.pcm'],['-v','error','-f','f32le','-ch_layout','stereo','-sample_rate','7','-show_streams','-show_format','raw.pcm'],['-v','error','-f','mulaw','-ch_layout','7.1(wide)','-show_streams','raw.pcm']);
  requests.push(['-v','error','-f','wav','-show_format','pcm_s16le-1.wav'],['-v','error','-f','flac','-of','json','-show_format','s16-stereo.flac'],['-v','error','-f','wav','-show_format','s16-stereo.flac'],['-v','error','-f','wav','-show_format','empty.bin'],['-v','error','-f','wav','-show_format','raw-odd.pcm']);
  // Errors: missing/unusable inputs and command-line failures Native reports itself.
  requests.push(['-v','error','-show_format','missing.wav'],['-v','error','-of','json','-show_format','missing.wav'],['-v','quiet','-show_format','missing.wav'],['-v','error','-show_format','folder'],['-v','error','-show_format','pcm_s16le-1.wav/x'],['-v','error','-show_format','empty.bin'],['-v','error','-of','json','-show_streams','empty.bin']);
  requests.push(['-v','error'],['-v','error','-of','json'],['-v','error','-show_format'],['-v','error','-show_format','a.wav','b.wav'],['-v','error','-of','nosuchwriter','pcm_s16le-1.wav'],['-v','error','-of','=x','pcm_s16le-1.wav'],['-v','error','-of','==','pcm_s16le-1.wav'],['-v','error','-of','==json','-show_format','pcm_s16le-1.wav'],['-v','error','-of','json=','-show_format','pcm_s16le-1.wav'],['-v','error','-show_format','-of'],['-v','error','-show_format','-i'],['-v','error','-show_format','--','pcm_s16le-1.wav'],['-loglevel','error','-hide_banner','-show_format','-i','pcm_s16le-1.wav'],['-v','16','-nohide_banner','-show_streams','pcm_s16le-1.wav'],['-v','fatal','-show_format','missing.wav'],['-v','panic'],['-v','-8','-show_format','missing.wav']);
  const node=new FFprobe({filesystem:await createNodeFileSystem({root,maxReadBytes:4096,maxWriteBytes:4096}),maxReadBytes:4096}),memory=memoryProbe(files);
  const mismatches:Mismatch[]=[];let compared=0;
  for(const args of requests){
   const native=nativeProbe(root,args);
   compare(mismatches,'node',args,native,await node.exec(args));
   if(!args.some(arg=>arg==='folder'||arg.endsWith('/x')))compare(mismatches,'memory',args,native,await memory.exec(args));
   compared++;
  }
  expect(compared).toBeGreaterThan(450);
  expect(mismatches.slice(0,12).map(m=>`[${m.path}] ${m.args}\n${m.detail}`).join('\n\n')).toBe('');
  expect(compared).toBe(requests.length);
  // Refusals open nothing visible: empty stdout, exit 1 and a reason, never Native-looking partial output.
  for(const [name,bytes] of refusedWavCases()){
   writeFixture(root,name,bytes);
   const result=await node.exec(['-v','error','-of','json','-show_streams','-show_format',name]);
   expect(result.exitCode,name).toBe(1);expect(result.stdout.length,name).toBe(0);expect(result.error?.code,name).toBe('unsupported-command');expect(result.stderr,name).toMatch(/not supported|Unsupported/);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);

it('runs the Node CLI launcher with the same stdout bytes and exit statuses as Native',async()=>{
 verifyH264Reference();
 const root=mkdtempSync(join(tmpdir(),'edge-ffprobe-cli-'));
 try{
  nativeEncode(root,'tone.wav',['-f','lavfi','-i','sine=d=0.4:r=16000','-ac','2','-metadata','title=CLI']);
  nativeEncode(root,'tone.flac',['-f','lavfi','-i','sine=d=0.4:r=16000','-ac','1']);
  const cases=[['-v','error','-show_streams','-show_format','tone.wav'],['-v','error','-of','json','-show_streams','-show_format','tone.flac'],['-v','error','-of','json','-show_format','missing.flac'],['-v','error','-f','s16le','-show_format','tone.wav']];
  for(const args of cases){
   const native=nativeProbe(root,args);
   const cli=spawnSync(process.execPath,[resolve('tools/cli/ffprobe.mjs'),'--root',root,'--',...args],{timeout:60000,maxBuffer:16<<20});
   expect(cli.status,args.join(' ')).toBe(native.status);
   expect(Buffer.from(cli.stdout).equals(native.stdout),args.join(' ')).toBe(true);
   expect(normalizeAddresses(cli.stderr.toString('latin1'))).toBe(normalizeAddresses(native.stderr));
  }
  // -show_packets is implemented for Ogg (tests/differential/ogg.test.ts) and SRT/ASS inputs only; a WAV input is refused at probe time.
  const refused=spawnSync(process.execPath,[resolve('tools/cli/ffprobe.mjs'),'--root',root,'--','-v','error','-show_packets','tone.wav'],{timeout:60000});
  expect(refused.status).toBe(1);expect(refused.stdout.length).toBe(0);expect(refused.stderr.toString()).toContain('-show_packets is implemented for Ogg and text subtitle (SRT/ASS/WebVTT/MicroDVD/MPL2/LRC/SAMI/SubViewer/VPlayer/RealText/JACOsub/STL/PJS/MPSub/AQTitle) inputs only');
  const unported=spawnSync(process.execPath,[resolve('tools/cli/ffprobe.mjs'),'--root',root,'--','-v','error','-show_frames','tone.wav'],{timeout:60000});
  expect(unported.status).toBe(1);expect(unported.stdout.length).toBe(0);expect(unported.stderr.toString()).toContain("Unsupported ffprobe option '-show_frames'");
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);

