import {it,expect,beforeAll,afterAll} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {ascHex,bitFields,decoderSpecificInfo,enlargeSample,loadFrozenMp4Inputs,rewriteDecoderSpecificInfo} from '../helpers/adts-fixtures.js';

// ADTS stream copy (libavformat/adtsenc.c) from MP4/MOV AAC tracks: complete output files byte-identical to the pinned
// Native reference, and Native's refusals (message and exit status, no output file here) on the backend API and the Node
// CLI launcher.
const native=resolve('.build/reference/ffmpeg');
let root='';
beforeAll(()=>{pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-adts-'));});
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});
function run(args:readonly string[]){return spawnSync(native,['-hide_banner','-v','error',...args],{cwd:root,encoding:'utf8',timeout:60000,maxBuffer:64*1024*1024});}
function generate(args:readonly string[]){const result=run(args);if(result.status!==0)throw new Error(`Native failed: ${args.join(' ')}\n${result.stderr}`);}
const budget={maxResidentBytes:64*1024*1024,maxBufferBytes:4*1024*1024,maxPendingPackets:64,maxCpuTimeMs:60000};
async function edge(args:readonly string[],overrides:Partial<typeof budget>={}){
 const filesystem=await createNodeFileSystem({root,maxReadBytes:4*1024*1024,maxWriteBytes:4*1024*1024});
 return new FFmpeg({filesystem,backend:createMediaBackend(),budget:{...budget,...overrides}}).exec(args);
}
const bytes=(file:string)=>existsSync(join(root,file))?readFileSync(join(root,file)):null;
function clear(...files:string[]){for(const file of files)rmSync(join(root,file),{force:true});}
/** Native writes <name>.native<ext> from a relative argv; Edge writes /<name>.edge<ext> from the same argv with VFS paths. */
async function compare(name:string,input:string,outputArgs:readonly string[],options:{inputArgs?:readonly string[];extension?:string}={}):Promise<Buffer>{
 const extension=options.extension??'.aac',inputArgs=options.inputArgs??[],nativeFile=`${name}.native${extension}`,edgeFile=`${name}.edge${extension}`;
 clear(nativeFile,edgeFile);
 const reference=run([...inputArgs,'-i',input,...outputArgs,'-y',nativeFile]);
 expect(reference.status,`${name} native: ${reference.stderr}`).toBe(0);
 const result=await edge(['-y',...inputArgs,'-i','/'+input,...outputArgs,'/'+edgeFile]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(0);
 const expected=bytes(nativeFile)!,actual=bytes(edgeFile)!;
 expect(actual.length,name).toBe(expected.length);expect(Buffer.compare(actual,expected),name).toBe(0);
 return expected;
}
/** Native fails with `message` and `exitCode`; Edge reports the same message and status and leaves no output file. */
async function refusedLikeNative(name:string,input:string,outputArgs:readonly string[],message:string,exitCode:number,inputArgs:readonly string[]=[]):Promise<void>{
 const nativeFile=`${name}.native.aac`,edgeFile=`${name}.edge.aac`;clear(nativeFile,edgeFile);
 const reference=run([...inputArgs,'-i',input,...outputArgs,'-y',nativeFile]);
 expect(reference.status,name+' native status').toBe(exitCode);expect(reference.stderr,name).toContain(message);
 const result=await edge(['-y',...inputArgs,'-i','/'+input,...outputArgs,'/'+edgeFile]);
 expect(result.exitCode,name+' '+JSON.stringify(result.diagnostics)).toBe(exitCode);
 expect(result.diagnostics.at(-1)?.message,name).toBe(message);
 expect(existsSync(join(root,edgeFile)),name).toBe(false);
}
function launcher(args:readonly string[]){return spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...args],{encoding:'utf8',timeout:120000});}
function sine(name:string,rate:number,channels:number|string,seconds:number,extra:readonly string[]=[]):string{
 const file=`${name}.mp4`,layout=typeof channels==='string'?`,aformat=channel_layouts=${channels}`:'';
 if(!existsSync(join(root,file)))generate(['-f','lavfi','-i',`sine=frequency=${300+rate%997}:sample_rate=${rate}:duration=${seconds}${layout}`,...(typeof channels==='number'?['-ac',String(channels)]:[]),'-c:a','aac',...extra,'-y',file]);
 return file;
}


it('matches Native ADTS files for every AAC sampling rate, channel configuration, PCE layout and profile the Native encoder writes',async()=>{
 const rates=[7350,8000,11025,12000,16000,22050,24000,32000,44100,48000,64000,88200,96000];
 for(const rate of rates)await compare(`rate-${rate}`,sine(`rate-${rate}`,rate,rate%2?1:2,0.4),['-c:a','copy']);
 // Default layouts for 1..7 channels (channelConfiguration 1..6, 3 and 7 channels through a PCE with the Lavc comment),
 // then PCE layouts (channelConfiguration 0) and -aac_pce forcing one for stereo. Native signals 7.1 as
 // channelConfiguration 12, which the muxer refuses.
 for(let channels=1;channels<=7;channels++)await compare(`channels-${channels}`,sine(`channels-${channels}`,32000,channels,0.3),['-c:a','copy']);
 await refusedLikeNative('channels-8',sine('channels-8',32000,8,0.3),['-c:a','copy'],'channelConfiguration > 7 is not supported in ADTS',183);
 for(const layout of ['quad','hexagonal','7.1(wide)','2.1','4.0','5.0(side)','6.0']){const name=`layout-${layout.replace(/[^a-z0-9]/gi,'')}`;await compare(name,sine(name,44100,layout,0.3),['-c:a','copy']);}
 await compare('pce-stereo',sine('pce-stereo',22050,2,0.5,['-aac_pce','1']),['-c:a','copy']);
 await compare('mpeg2-profile',sine('mpeg2-profile',48000,2,0.5,['-profile:a','mpeg2_aac_low']),['-c:a','copy']);
 // Long streams (over 1000 packets and several write chunks), tiny budgets and a faststart (moov first) layout.
 const long=sine('long',44100,2,30);
 const native=await compare('long',long,['-c:a','copy']),small=await edge(['-y','-i','/'+long,'-c:a','copy','/long-small.aac'],{maxBufferBytes:4096});
 expect(small.exitCode,JSON.stringify(small.diagnostics)).toBe(0);expect(Buffer.compare(bytes('long-small.aac')!,native)).toBe(0);
 await compare('faststart',sine('faststart',48000,1,0.7,['-movflags','+faststart']),['-c:a','copy']);
 // Native .mov output uses a version-1 sound sample entry, which the MP4 demuxer refuses before any output.
 generate(['-f','lavfi','-i','sine=sample_rate=16000:duration=0.6','-c:a','aac','-y','quicktime.mov']);
 const quicktime=await edge(['-y','-i','/quicktime.mov','-c:a','copy','/quicktime.edge.aac']);
 expect(quicktime.exitCode).toBe(1);expect(quicktime.diagnostics.at(-1)?.message).toBe('Versioned MP4 audio sample entries are not implemented');expect(existsSync(join(root,'quicktime.edge.aac'))).toBe(false);
 // Declared MP4-family demuxers and the command spellings.
 const stereo=sine('stereo',44100,2,0.6);
 for(const [name,inputArgs,outputArgs,extension] of [
  ['declared-mp4',['-f','mp4'],['-c:a','copy'],'.aac'],['declared-mov',['-f','mov'],['-c','copy'],'.aac'],['declared-m4a',['-f','m4a'],['-acodec','copy'],'.aac'],
  ['format-adts',[],['-c:a','copy','-f','adts'],'.bin'],['extension-adts',[],['-c:a','copy'],'.adts'],['extension-upper',[],['-codec:a','copy'],'.AAC'],
  ['vn-map',[],['-vn','-map','0:a:0','-c:a:0','copy'],'.aac'],['map-index',[],['-map','0:0','-c:0','copy'],'.aac'],['bitexact',['-bitexact'],['-c:a','copy','-fflags','+bitexact','-bitexact','-sn','-dn'],'.aac'],
 ] as const)await compare(name,stereo,outputArgs,{inputArgs,extension});
},240000);

it('matches Native for the adts AVOptions: write_mpeg2, disabled ID3v2/APE tags and set_string_bool refusals',async()=>{
 const input=sine('options',48000,2,0.5),base=await compare('options-default',input,['-c:a','copy']);
 for(const value of ['1','true','Y','on',' 1','4294967297','enable']){
  const mpeg2=await compare(`mpeg2-${value.trim()||'space'}`,input,['-c:a','copy','-write_mpeg2',value]);
  expect(mpeg2[1]!&0x08,value).toBe(0x08);expect(mpeg2.length).toBe(base.length);
 }
 for(const value of ['0','false','off','','no'])await compare(`mpeg2-off-${value||'empty'}`,input,['-c:a','copy','-write_mpeg2',value]);
 await compare('id3v2-off',input,['-c:a','copy','-write_id3v2','0','-write_apetag','false']);
 await compare('mpeg2-repeated',input,['-c:a','copy','-write_mpeg2','1','-write_id3v2','0','-write_mpeg2','0']);
 for(const value of ['2','abc','auto','-1','yes,no','1.0'])await refusedLikeNative(`mpeg2-bad-${value.replace(/[^a-z0-9]/gi,'')}`,input,['-c:a','copy','-write_mpeg2',value],`Unable to parse "write_mpeg2" option value "${value}" as boolean`,234);
 // av_opt_set_dict2 reports the first invalid entry in dictionary order (a repeated key moves to the end).
 await refusedLikeNative('dict-order',input,['-c:a','copy','-write_apetag','x','-write_mpeg2','y1','-write_apetag','z'],'Unable to parse "write_mpeg2" option value "y1" as boolean',234);
 await refusedLikeNative('dict-first',input,['-c:a','copy','-write_id3v2','bad','-write_mpeg2','1'],'Unable to parse "write_id3v2" option value "bad" as boolean',234);
 // Enabled tags carry the input and muxer metadata, which is not ported: refused before any output (Native writes them).
 for(const [name,args,message] of [['id3v2',['-write_id3v2','1'],/write_id3v2 1 is not implemented/],['apetag',['-write_apetag','yes'],/write_apetag 1 is not implemented/]] as const){
  const reference=run(['-i',input,'-c:a','copy',...args,'-y',`${name}.native.aac`]);expect(reference.status).toBe(0);
  expect(bytes(`${name}.native.aac`)!.length).toBeGreaterThan(base.length);
  const result=await edge(['-y','-i','/'+input,'-c:a','copy',...args,`/${name}.edge.aac`]);
  expect(result.exitCode).toBe(1);expect(result.diagnostics.at(-1)?.message).toMatch(message);expect(existsSync(join(root,`${name}.edge.aac`))).toBe(false);
 }
},120000);

it('reproduces the adts_decode_extradata AudioSpecificConfig rules and the mov.c codec and open failures',async()=>{
 const base=sine('asc-base',48000,1,0.4),original=readFileSync(join(root,base));
 expect(decoderSpecificInfo(original)).toBe('118856e500');
 const lc=(tail:readonly (readonly [number,number])[])=>ascHex(2,3,1,tail);
 const accepted:[string,string][]=[
  ['main',ascHex(1,3,1)],['lc',ascHex(2,3,1)],['ssr',ascHex(3,3,1)],['ltp',ascHex(4,3,1)],
  // Explicit SBR/PS signalling: the core object type and sampling index go into the header; a backward-compatible
  // sync extension (0x2b7 SBR + 0x548 PS) is skipped.
  ['sbr',bitFields([[5,5],[4,3],[4,1],[4,6],[5,2],[1,0],[1,0],[1,0]])],['ps',bitFields([[5,29],[4,3],[4,1],[4,6],[5,2],[1,0],[1,0],[1,0]])],
  ['sync-sbr',bitFields([[5,2],[4,6],[4,2],[1,0],[1,0],[1,0],[11,0x2b7],[5,5],[1,1],[4,3],[11,0x548],[1,1]])],
  // Reserved sampling indices 13/14 (rate from the media time scale), every channelConfiguration 1..7.
  ['sri13',ascHex(2,13,1)],['sri14',ascHex(2,14,1)],['sri0',ascHex(2,0,2)],['sri12',ascHex(2,12,1)],
  ...[1,2,3,4,5,6,7].map(channels=>[`cc${channels}`,ascHex(2,3,channels)] as [string,string]),
  // channelConfiguration 0: the PCE is copied (through the zero padding), comments and all; a 1-byte ASC reads zeros.
  ['pce-empty',ascHex(2,3,0)],['short','11'],
  ['pce',bitFields([[5,2],[4,3],[4,0],[1,0],[1,0],[1,0],[4,0],[2,1],[4,3],[4,1],[4,0],[4,0],[2,0],[3,0],[4,0],[1,0],[1,0],[1,0],[5,0],[5,1],[5,0],[4,0],[8,0]])],
  ['pce-mixdown',bitFields([[5,2],[4,4],[4,0],[1,0],[1,0],[1,0],[4,0],[2,1],[4,4],[4,2],[4,1],[4,1],[2,1],[3,1],[4,1],[1,1],[4,3],[1,1],[4,5],[1,1],[3,2],[5,1],[5,2],[5,3],[5,4],[5,5],[5,6],[5,7],[5,8],[4,9],[4,10],[4,11],[5,12],[8,3],[8,0x41],[8,0x42],[8,0x43]])],
  ['pce-wide',bitFields([[5,2],[4,3],[4,0],[1,0],[1,0],[1,0],[4,0],[2,1],[4,3],[4,15],[4,15],[4,15],[2,3],[3,7],[4,15],[1,0],[1,0],[1,0],...Array.from({length:40},(_,i)=>[8,(i*5+1)&255] as [number,number]),[8,200],...Array.from({length:200},(_,i)=>[8,i] as [number,number])])],
 ];
 for(const [name,hex] of accepted){writeFileSync(join(root,`asc-${name}.mp4`),rewriteDecoderSpecificInfo(original,hex));await compare(`asc-${name}`,`asc-${name}.mp4`,['-c:a','copy']);}
 for(const oti of [0x66,0x67,0x68]){writeFileSync(join(root,`oti-${oti}.mp4`),rewriteDecoderSpecificInfo(original,'1188',oti));await compare(`oti-${oti}`,`oti-${oti}.mp4`,['-c:a','copy']);}
 const refused:[string,string,string,number][]=[
  ['aot0',ascHex(0,3,1),'MPEG-4 AOT 0 is not allowed in ADTS',183],['aot6',ascHex(6,3,1),'MPEG-4 AOT 6 is not allowed in ADTS',183],
  ['aot17',ascHex(17,3,1),'MPEG-4 AOT 17 is not allowed in ADTS',183],['aot23',ascHex(23,3,1),'MPEG-4 AOT 23 is not allowed in ADTS',183],
  ['aot39',ascHex(39,3,1),'MPEG-4 AOT 39 is not allowed in ADTS',183],['aot42',ascHex(42,3,1),'MPEG-4 AOT 42 is not allowed in ADTS',183],
  ['sri15',ascHex(2,15,1),'Escape sample rate index illegal in ADTS',183],
  ['cc8',ascHex(2,3,8),'channelConfiguration > 7 is not supported in ADTS',183],['cc14',ascHex(2,3,14),'channelConfiguration > 7 is not supported in ADTS',183],
  ['frame960',lc([[1,1],[1,0],[1,0]]),'960/120 MDCT window is not allowed in ADTS',183],['core',lc([[1,0],[1,1],[14,0],[1,0]]),'Scalable configurations are not allowed in ADTS',183],
  ['extension',lc([[1,0],[1,0],[1,1]]),'Extension flag is not allowed in ADTS',183],
  // mp4_audio_types: Layer 1/3 object types become mp3on4, which the muxer refuses.
  ['layer1',ascHex(32,3,1),'adts muxer supports only codec aac for type audio',234],['layer3',ascHex(34,3,1),'adts muxer supports only codec aac for type audio',234],
  // isom.c failures that abort the input open: an invalid chan_config, a short ALS config, an empty DecSpecificInfo.
  ['cc15',ascHex(2,3,15),'Invalid chan_config 15',183],['als',ascHex(36,3,1),'error reading header',183],['empty','','error reading header',183],
 ];
 for(const [name,hex,message,exitCode] of refused){writeFileSync(join(root,`bad-${name}.mp4`),rewriteDecoderSpecificInfo(original,hex));await refusedLikeNative(`bad-${name}`,`bad-${name}.mp4`,['-c:a','copy'],message,exitCode);}
},240000);

it('matches Native on 14-bit frame sizes (bit 13 in copyright_identification_start) and refuses frames above 16383 bytes',async()=>{
 const original=readFileSync(join(root,sine('large-base',32000,2,0.3))),probe=Buffer.from(original),stsz=probe.indexOf(Buffer.from('stsz'))-4,size=probe.readUInt32BE(stsz+20+3*4);
 // Payload sizes around the 13-bit field limit and ADTS_MAX_FRAME_BYTES: 7 + payload = 8191, 8192, 9007, 16383.
 for(const payload of [8184,8185,9000,16376]){writeFileSync(join(root,`large-${payload}.mp4`),enlargeSample(original,3,payload-size,0x5a));await compare(`large-${payload}`,`large-${payload}.mp4`,['-c:a','copy']);}
 expect(bytes('large-8185.native.aac')!.includes(Buffer.from('fff15484001ffc','hex'))).toBe(true);
 // Native writes the earlier frames, then fails in adts_write_packet; here the same status comes before any output.
 for(const payload of [16377,20000]){writeFileSync(join(root,`large-${payload}.mp4`),enlargeSample(original,3,payload-size,0x5a));await refusedLikeNative(`large-${payload}`,`large-${payload}.mp4`,['-c:a','copy'],`frame size too large: ${payload+7} (max 16383)`,183);}
},120000);

it('matches Native stream selection and the muxer codec and stream-count refusals',async()=>{
 generate(['-f','lavfi','-i','sine=sample_rate=48000:duration=0.6','-f','lavfi','-i','sine=sample_rate=22050:duration=0.6','-ac','2','-map','0','-map','1','-c:a','aac','-y','two.mp4']);
 await compare('two-default','two.mp4',['-c:a','copy']);
 await compare('two-second','two.mp4',['-map','0:a:1','-c:a','copy']);
 await compare('two-negative','two.mp4',['-map','0','-map','-0:a:0','-c','copy']);
 await refusedLikeNative('two-both','two.mp4',['-map','0','-c:a','copy'],'adts muxer does not support more than one stream of type audio',234);
 await refusedLikeNative('no-stream','two.mp4',['-an','-c:a','copy'],'Output file does not contain any stream',234);
 // Video is never selected automatically (the muxer has no default video codec); a mapped video stream is refused.
 generate(['-f','lavfi','-i','testsrc=size=32x32:rate=10:duration=0.6','-f','lavfi','-i','sine=duration=0.6','-c:v','mpeg4','-c:a','aac','-y','av.mp4']);
 await compare('av-default','av.mp4',['-c','copy']);
 await refusedLikeNative('av-video','av.mp4',['-map','0:v','-c','copy'],'adts muxer does not support any stream of type video',234);
 await refusedLikeNative('av-all','av.mp4',['-map','0','-c','copy'],'adts muxer does not support any stream of type video',234);
 await refusedLikeNative('video-only','av.mp4',['-an','-c','copy'],'Output file does not contain any stream',234);
 // Non-AAC audio reaches init_muxer's FF_OFMT_FLAG_ONLY_DEFAULT_CODECS check.
 for(const codec of ['mp2','flac','alac']){
  generate(['-f','lavfi','-i','sine=sample_rate=48000:duration=0.5','-c:a',codec,'-y',`codec-${codec}.mp4`]);
  await refusedLikeNative(`codec-${codec}`,`codec-${codec}.mp4`,['-c:a','copy'],'adts muxer supports only codec aac for type audio',234);
 }
 writeFileSync(join(root,'oti-mp3.mp4'),rewriteDecoderSpecificInfo(readFileSync(join(root,sine('oti-base',44100,1,0.3))),'1208',0x6b));
 // MPEG-1 audio signalled by the object type indication of an mp4a entry (no extradata is read).
 await refusedLikeNative('oti-mp3','oti-mp3.mp4',['-c:a','copy'],'adts muxer supports only codec aac for type audio',234);
},240000);

it('scores automatic audio selection by the decoder channel count of PS and SBR configurations, as map_auto_audio does after find_stream_info',async()=>{
 // Track 0 mono, track 1 stereo, both 48 kHz; every tkhd enabled flag cleared so neither track is default and equal
 // channel counts tie on the earlier track.
 generate(['-f','lavfi','-i','sine=sample_rate=48000:duration=0.6','-f','lavfi','-i','sine=frequency=700:sample_rate=48000:duration=0.6','-map','0','-map','1','-c:a','aac','-ac:a:0','1','-ac:a:1','2','-y','mono-stereo.mp4']);
 const original=readFileSync(join(root,'mono-stereo.mp4'));
 const noDefault=(input:Uint8Array)=>{const copy=Buffer.from(input);for(let at=copy.indexOf('tkhd');at>=0;at=copy.indexOf('tkhd',at+4))copy[at+7]=0;return new Uint8Array(copy);};
 const variant=(name:string,asc:string|null,clearDefault=true)=>{const file=`sel-${name}.mp4`,rewritten=asc===null?original:rewriteDecoderSpecificInfo(original,asc);writeFileSync(join(root,file),clearDefault?noDefault(rewritten):rewritten);return file;};
 const picked=async(name:string,file:string,track:0|1)=>{const chosen=await compare(name,file,['-c:a','copy']),mapped=await compare(`${name}-map`,file,['-map',`0:a:${track}`,'-c:a','copy']);expect(Buffer.compare(chosen,mapped),name).toBe(0);};
 // The decoder reports stereo for a mono configuration with PS signalled (explicit AOT 29 on any core, or a 0x548 sync
 // extension) or with SBR signalled on an AAC-LC core without a PS flag: the tie picks track 0.
 for(const [name,asc] of [
  ['ps',bitFields([[5,29],[4,3],[4,1],[4,3],[5,2],[1,0],[1,0],[1,0]])],['ps-main',bitFields([[5,29],[4,3],[4,1],[4,3],[5,1],[1,0],[1,0],[1,0]])],
  ['ps-ssr',bitFields([[5,29],[4,3],[4,1],[4,3],[5,3],[1,0],[1,0],[1,0]])],['ps-ltp',bitFields([[5,29],[4,3],[4,1],[4,3],[5,4],[1,0],[1,0],[1,0]])],
  ['sbr',bitFields([[5,5],[4,3],[4,1],[4,3],[5,2],[1,0],[1,0],[1,0]])],
  ['sync-sbr',bitFields([[5,2],[4,6],[4,1],[1,0],[1,0],[1,0],[11,0x2b7],[5,5],[1,1],[4,3]])],
  ['sync-ps',bitFields([[5,2],[4,6],[4,1],[1,0],[1,0],[1,0],[11,0x2b7],[5,5],[1,1],[4,3],[11,0x548],[1,1]])],
 ] as const)await picked(`sel-${name}`,variant(name,asc),0);
 // Mono stays mono: the Native encoder's sync extension with SBR off, PS off in the sync extension, SBR on a Main core.
 for(const [name,asc] of [
  ['lc',null],['sync-ps-off',bitFields([[5,2],[4,6],[4,1],[1,0],[1,0],[1,0],[11,0x2b7],[5,5],[1,1],[4,3],[11,0x548],[1,0]])],
  ['sync-sbr-off',bitFields([[5,2],[4,3],[4,1],[1,0],[1,0],[1,0],[11,0x2b7],[5,5],[1,0]])],['sbr-main',bitFields([[5,5],[4,3],[4,1],[4,3],[5,1],[1,0],[1,0],[1,0]])],
 ] as const)await picked(`sel-${name}`,variant(name,asc),1);
 // Unknown SBR on an AAC-LC mono core (no sync extension, or an SBR rate equal to the core rate): the decoder turns it
 // stereo only if the first packet carries implicit SBR data. Native picks track 1 here (no SBR data); Edge does not decode
 // and refuses before any output whenever the choice depends on it, and selects normally when it does not (track 0 default).
 for(const [name,asc] of [['bare',bitFields([[5,2],[4,3],[4,1],[1,0],[1,0],[1,0]])],['sync-same-rate',bitFields([[5,2],[4,3],[4,1],[1,0],[1,0],[1,0],[11,0x2b7],[5,5],[1,1],[4,3]])]] as const){
  const file=variant(name,asc);
  expect(run(['-i',file,'-c:a','copy','-y',`sel-${name}.native.aac`]).status).toBe(0);
  expect(Buffer.compare(bytes(`sel-${name}.native.aac`)!,await compare(`sel-${name}-track1`,file,['-map','0:a:1','-c:a','copy']))).toBe(0);
  const result=await edge(['-y','-i','/'+file,'-c:a','copy',`/sel-${name}.edge.aac`]);
  expect(result.exitCode,name).toBe(1);expect(result.diagnostics.at(-1)?.message,name).toBe('Automatic ADTS audio selection depends on whether a mono AAC-LC track carries implicit SBR data, which is not decoded here; use -map');
  expect(existsSync(join(root,`sel-${name}.edge.aac`)),name).toBe(false);
  await picked(`sel-${name}-default`,variant(`${name}-default`,asc,false),0);
 }
 // The same selection through the Node CLI launcher.
 const ps=launcher(['-y','-i','/sel-ps.mp4','-c:a','copy','/sel-ps-launcher.aac']);
 expect(ps.status,ps.stdout+ps.stderr).toBe(0);expect(Buffer.compare(bytes('sel-ps-launcher.aac')!,bytes('sel-ps.native.aac')!)).toBe(0);
 const bare=launcher(['-y','-i','/sel-bare.mp4','-c:a','copy','/sel-bare-launcher.aac']);
 expect(bare.status).toBe(1);expect(bare.stdout+bare.stderr).toMatch(/implicit SBR data/);expect(existsSync(join(root,'sel-bare-launcher.aac'))).toBe(false);
},240000);

it('matches Native ADTS files from every frozen MP4 corpus input, with Native\'s refusal status and message otherwise',async()=>{
 const inputs=loadFrozenMp4Inputs(),outcomes=new Map<string,number>();
 expect(inputs.length).toBe(2525);
 for(const row of inputs){
  const name=`corpus-${row.corpus.replace(/[^a-z0-9]+/gi,'-')}-${row.id}`,input=`${name}.mp4`,nativeFile=`${name}.native.aac`,edgeFile=`${name}.edge.aac`;
  writeFileSync(join(root,input),row.data);
  const reference=run(['-i',input,'-c:a','copy','-y',nativeFile]),result=await edge(['-y','-i','/'+input,'-c:a','copy','/'+edgeFile]);
  expect(result.exitCode,`${name} ${reference.stderr} ${JSON.stringify(result.diagnostics)}`).toBe(reference.status);
  if(reference.status===0){expect(Buffer.compare(bytes(edgeFile)!,bytes(nativeFile)!),name).toBe(0);outcomes.set('files',(outcomes.get('files')??0)+1);}
  else{const message=result.diagnostics.at(-1)!.message;expect(reference.stderr,name).toContain(message);expect(existsSync(join(root,edgeFile)),name).toBe(false);outcomes.set(message,(outcomes.get(message)??0)+1);}
  clear(input,nativeFile,edgeFile);
 }
 expect(Object.fromEntries(outcomes)).toEqual({files:1582,'Escape sample rate index illegal in ADTS':432,'Output file does not contain any stream':499,'sample rate not set':12});
},600000);

it('refuses unported requests before any output and runs through the Node CLI launcher',async()=>{
 const input=sine('cli',44100,2,0.5);
 await compare('cli-api',input,['-c:a','copy']);
 const ok=launcher(['-y','-i','/'+input,'-c:a','copy','/cli-launcher.aac']);
 expect(ok.status,ok.stdout+ok.stderr).toBe(0);expect(Buffer.compare(bytes('cli-launcher.aac')!,bytes('cli-api.native.aac')!)).toBe(0);
 const mpeg2=launcher(['-y','-i','/'+input,'-c:a','copy','-write_mpeg2','1','/cli-mpeg2.aac']);expect(mpeg2.status,mpeg2.stdout).toBe(0);
 expect(run(['-i',input,'-c:a','copy','-write_mpeg2','1','-y','cli-mpeg2.native.aac']).status).toBe(0);
 expect(Buffer.compare(bytes('cli-mpeg2.aac')!,bytes('cli-mpeg2.native.aac')!)).toBe(0);
 const bad=launcher(['-y','-i','/'+input,'-c:a','copy','-write_mpeg2','7','/cli-bad.aac']);
 expect(bad.status).toBe(234);expect(bad.stdout+bad.stderr).toMatch(/Unable to parse .{0,2}write_mpeg2.{0,2} option value .{0,2}7.{0,2} as boolean/);expect(existsSync(join(root,'cli-bad.aac'))).toBe(false);
 const refusedLauncher=launcher(['-y','-i','/'+input,'/cli-encode.aac']);expect(refusedLauncher.status).toBe(1);expect(refusedLauncher.stdout+refusedLauncher.stderr).toMatch(/requires stream copy/);
 generate(['-f','lavfi','-i','sine=duration=0.5','-c:a','pcm_s16le','-y','pcm.wav']);
 const created=['encode.aac','encode-aac.aac','wav.aac','wav-declared.aac','two-a.aac','two-b.aac','time.aac','metadata.aac','cli-encode.aac'];
 for(const [name,args,message] of [
  ['encode',['-i','/'+input,'/encode.aac'],/requires stream copy/],['encode-aac',['-i','/'+input,'-c:a','aac','/encode-aac.aac'],/requires stream copy/],
  ['wav',['-i','/pcm.wav','-c:a','copy','/wav.aac'],/MP4\/MOV inputs \(ftyp first\) only/],['wav-declared',['-f','wav','-i','/pcm.wav','-c:a','copy','/wav-declared.aac'],/MP4\/MOV inputs only, not -f wav/],
  ['two-outputs',['-i','/'+input,'-c:a','copy','/two-a.aac','-c:a','copy','/two-b.aac'],/one input and one output/],
  ['time',['-i','/'+input,'-c:a','copy','-t','0.1','/time.aac'],/Unsupported ADTS stream copy output option: -t/],
  ['metadata',['-i','/'+input,'-c:a','copy','-metadata','title=x','/metadata.aac'],/Unsupported ADTS stream copy output option: -metadata/],
 ] as const){
  const result=await edge(['-y',...args]);
  expect(result.exitCode,name).toBe(1);expect(result.diagnostics.at(-1)?.message,name).toMatch(message);
 }
 for(const file of created)expect(existsSync(join(root,file)),file).toBe(false);
 // -n keeps an existing output untouched (assert_file_overwrite) with Native's status.
 writeFileSync(join(root,'existing.aac'),'keep');
 const kept=await edge(['-n','-i','/'+input,'-c:a','copy','/existing.aac']);
 expect(kept.exitCode).toBe(run(['-n','-i',input,'-c:a','copy','existing.aac']).status);expect(readFileSync(join(root,'existing.aac'),'utf8')).toBe('keep');
},240000);
