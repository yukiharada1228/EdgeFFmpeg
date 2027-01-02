import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterAll,expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecResult} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {dvFrameAt,dvSetAspect,dvSetAudioFrequency,dvSetDctModeLastRow,dvSetStaNibble,dvStripAudioSource,dvToTwelveBitAudio} from '../helpers/dv-synth.js';
pinnedReference();
const native=resolve('.build/reference/ffmpeg');
const root=mkdtempSync(join(tmpdir(),'edge-dv-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<23,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<23,maxWriteBytes:1<<23});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
let clipSerial=0;
/** A DV file written by the pinned Native dvvideo encoder and dv muxer from lavfi sources. */
function clip(video:string,pixelFormat:string,seconds:string,args:readonly string[]=[],audio:readonly string[]=[]):string{
 const name=`clip-${clipSerial++}.dv`;
 const inputs=[...['-f','lavfi','-i',video],...audio.flatMap(source=>['-f','lavfi','-i',source])];
 const maps=audio.length?['-map','0',...audio.flatMap((_,i)=>['-map',String(i+1)]),'-c:a','pcm_s16le','-ac','2']:[];
 const made=spawnSync(native,['-v','error','-y',...inputs,'-t',seconds,...maps,'-c:v','dvvideo','-pix_fmt',pixelFormat,...args,'-f','dv',join(root,name)]);
 expect(made.status,`${video} ${args.join(' ')} ${String(made.stderr)}`).toBe(0);
 return name;
}
function derived(name:string,data:Uint8Array):string{writeFileSync(join(root,name),data);return name;}
const bytes=(name:string)=>new Uint8Array(readFileSync(join(root,name)));
let serial=0;
const isClip=(arg:string)=>/^(clip|edit)-\d+\.\w+$/.test(arg);
/** Runs the command through Native and the port with the same output name; status, files and bytes must match. */
async function compare(args:readonly string[],output:string,pre:readonly string[]=[]):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=`${[...pre,...args].join(' ')} ${output}`;
 mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y',...pre,...args.map(arg=>isClip(arg)?join(root,arg):arg),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
 const result:ExecResult=await api.exec(['-y',...pre,...args.map(arg=>isClip(arg)?'/'+arg:arg),`/port/${id}/${output}`]);
 const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
 expect(run.status,label).toBe(0);
 expect(listing(portDirectory),label).toEqual(listing(nativeDirectory));
 for(const file of listing(nativeDirectory))expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
}
/** Native succeeds; the port refuses before writing anything, with an explicit message. */
async function refused(args:readonly string[],output:string,message:RegExp,backend:FFmpeg=api):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','quiet','-nostdin','-y',...args.map(arg=>isClip(arg)?join(root,arg):arg),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(0);
 const result=await backend.exec(['-y',...args.map(arg=>isClip(arg)?'/'+arg:arg),`/port/${id}/${output}`]);
 expect(result.exitCode,args.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
 expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
 expect(existsSync(join(root,'port',String(id),output))).toBe(false);
}
const md5=(name:string,pre:readonly string[]=[])=>compare(['-i',name,'-f','framemd5'],'out.md5',pre);
const NTSC='testsrc2=size=720x480:rate=30000/1001',PAL='testsrc2=size=720x576:rate=25';
const SINE='sine=r=48000:f=440',SINE2='sine=r=48000:f=1000';
/** Vertical detail that makes the encoder pick the 2-4-8 DCT (-flags +ildct) for many blocks. */
const LINES=',geq=lum=\'if(mod(Y\\,2)\\,lum(X\\,Y)\\,lum(X+9\\,Y))\':cb=\'cb(X\\,Y)\':cr=\'cr(X\\,Y)\'';

it('decodes NTSC and PAL DV25 with the embedded 48 kHz audio to framemd5, framecrc and rawvideo',async()=>{
 const ntsc=clip(NTSC,'yuv411p','1',[],[SINE]),pal=clip(PAL,'yuv420p','1',[],[SINE]);
 for(const name of [ntsc,pal]){
  await md5(name);
  await compare(['-i',name,'-f','framecrc'],'out.crc');
  await compare(['-i',name,'-f','rawvideo'],'out.yuv');
  await compare(['-i',name],'out.yuv');
  await compare(['-i',name,'-an','-f','framemd5'],'out.md5');
  await compare(['-i',name,'-vn','-f','framemd5'],'out.md5');
  await compare(['-f','dv','-i',name,'-bitexact','-f','framemd5'],'out.md5');
 }
 // Sources with motion and noise, where the quantiser classes and the spilled bits of every pass matter.
 for(const [source,format] of [['mandelbrot=size=720x480:rate=30000/1001','yuv411p'],['cellauto=size=720x576:rate=25','yuv420p'],['nullsrc=size=720x576:rate=25,geq=random(1)*255:random(2)*255:random(3)*255','yuv420p'],['smptebars=size=720x480:rate=30000/1001','yuv411p']] as const)
  await md5(clip(source,format,'0.4',[],[SINE2]));
},900000);
it('decodes the DVCPRO25 4:1:1 PAL, DVCPRO50 4:2:2 and DVCPRO HD profiles, with and without audio',async()=>{
 await md5(clip(PAL,'yuv411p','0.4',[],[SINE]));
 await md5(clip(NTSC,'yuv422p','0.4',[],[SINE]));
 const p50=clip(PAL,'yuv422p','0.4',[],[SINE,SINE2]);
 await md5(p50);
 await compare(['-i',p50,'-map','0','-f','framemd5'],'out.md5');
 await compare(['-i',p50,'-map','0:a:1','-map','0:v','-f','framecrc'],'out.crc');
 await compare(['-i',p50,'-map','0:2','-f','framemd5'],'out.md5');
 await md5(clip(NTSC,'yuv422p','0.3'));
 await md5(clip('testsrc2=size=1280x1080:rate=30000/1001','yuv422p','0.15'));
 await md5(clip('testsrc2=size=1440x1080:rate=25','yuv422p','0.15'));
 await md5(clip('testsrc2=size=960x720:rate=60000/1001','yuv422p','0.15'));
 await md5(clip('testsrc2=size=960x720:rate=50','yuv422p','0.15'));
 await compare(['-i',clip('mandelbrot=size=960x720:rate=50','yuv422p','0.1'),'-f','rawvideo'],'out.yuv');
},900000);
it('decodes 2-4-8 DCT blocks (interlaced DCT), DV100 field blocks and the last-row field macroblocks',async()=>{
 for(const [size,rate,format] of [['720x480','30000/1001','yuv411p'],['720x576','25','yuv420p'],['720x576','25','yuv411p'],['720x576','25','yuv422p'],['720x480','30000/1001','yuv422p'],['1440x1080','25','yuv422p']] as const)
  await md5(clip(`testsrc2=size=${size}:rate=${rate}${LINES}`,format,'0.15',['-flags','+ildct'],[SINE]));
 // The HD encoder never picks field mode on the last macroblock row (mb_y 134); set the DCT mode bit of those blocks.
 const hd=clip(`testsrc2=size=1440x1080:rate=25${LINES}`,'yuv422p','0.12',['-flags','+ildct']);
 await md5(derived('edit-100.dv',dvSetDctModeLastRow(bytes(hd))));
 await compare(['-i','edit-100.dv','-f','rawvideo'],'out.yuv',['-cpuflags','0']);
 const hd60=clip('testsrc2=size=1280x1080:rate=30000/1001','yuv422p','0.1');
 await md5(derived('edit-101.dv',dvSetDctModeLastRow(bytes(hd60))));
},900000);
it('chooses the IDCT like idctdsp: -idct simple and -cpuflags 0 select the C simple IDCT',async()=>{
 const ntsc=clip(`${NTSC}${LINES}`,'yuv411p','0.2',['-flags','+ildct'],[SINE]);
 await md5(ntsc,['-idct','simple']);
 await md5(ntsc,['-idct','simpleneon']);
 await md5(ntsc,['-cpuflags','0']);
 await compare(['-idct','simple','-i',ntsc,'-f','rawvideo'],'out.yuv');
 await compare(['-c:v','dvvideo','-threads','1','-i',ntsc,'-f','framemd5'],'out.md5');
 await compare(['-threads','4','-i',ntsc,'-f','framemd5'],'out.md5');
},600000);
it('carries the audio of 44.1 and 32 kHz, 12-bit nonlinear and missing AAUX packs, and the aspect flags',async()=>{
 for(const rate of ['44100','32000']){
  const name=clip(PAL,'yuv420p','0.4',[],[`sine=r=${rate}:f=700`]);
  await md5(name);
  await compare(['-i',name,'-vn','-f','framecrc'],'out.crc');
 }
 // The dv muxer writes only 48 kHz with NTSC: the 44.1 and 32 kHz rates (and their minimum sample counts) are set in the
 // AAUX source pack of a 48 kHz file.
 const ntsc=clip(NTSC,'yuv411p','0.5',[],[SINE]);
 await md5(derived('edit-205.dv',dvSetAudioFrequency(bytes(ntsc),1)));
 await md5(derived('edit-206.dv',dvSetAudioFrequency(bytes(ntsc),2)));
 // 12-bit nonlinear 32 kHz audio (two stereo pairs) rewritten from a 16-bit file, and frames without an audio source pack.
 const pal32=clip(PAL,'yuv420p','0.4',[],['sine=r=32000:f=500']);
 await compare(['-i',derived('edit-200.dv',dvToTwelveBitAudio(bytes(pal32))),'-map','0','-f','framemd5'],'out.md5');
 await compare(['-i',derived('edit-201.dv',dvToTwelveBitAudio(dvSetAudioFrequency(bytes(ntsc),2))),'-map','0','-f','framemd5'],'out.md5');
 await compare(['-i','edit-201.dv','-f','framemd5'],'out.md5');
 await md5(derived('edit-202.dv',dvStripAudioSource(bytes(ntsc),[3,4,9])));
 // 16:9 flags in the VAUX source control pack (the demuxer's pack search and the decoder's fixed position).
 await md5(derived('edit-203.dv',dvSetAspect(bytes(ntsc),0x02)));
 await md5(derived('edit-204.dv',dvSetAspect(bytes(clip(PAL,'yuv420p','0.2',[],[SINE])),0x07)));
 await md5(clip(`${PAL},setdar=16/9`,'yuv420p','0.2',[],[SINE]));
},900000);
it('reproduces the demuxer edge cases: a truncated last frame, a leading junk prefix and concealed segments',async()=>{
 const ntsc=clip(NTSC,'yuv411p','0.3',[],[SINE]),data=bytes(ntsc);
 // avio_read's short count: the rest of the reused frame buffer is the previous frame's.
 await md5(derived('edit-300.dv',data.subarray(0,120000*3+50000)));
 await md5(derived('edit-301.dv',data.subarray(0,70000)));
 // dv_read_header's DIF header search after junk bytes (-f dv: the probe is not involved).
 await compare(['-f','dv','-i',derived('edit-302.dv',Uint8Array.from([...new Uint8Array(1234).fill(7),...data])),'-f','framemd5'],'out.md5');
 // The STA nibbles error_concealment checks: a segment is re-decoded without the spilled segment bits.
 await md5(derived('edit-303.dv',dvSetStaNibble(data,[[0,40,2],[1,300,1],[2,1000,0]])));
 await md5(derived('edit-304.dv',dvSetStaNibble(bytes(clip(PAL,'yuv420p','0.12',[],[SINE])),[[0,10,3],[1,77,2],[2,500,4]],0x0e)));
 // A single frame, and frames extracted from the middle of the file.
 await md5(derived('edit-305.dv',dvFrameAt(data,120000,1)));
},600000);
it('decodes corrupted video payloads like Native, including the 15-bit level-0 escape that consumes 16 bits',async()=>{
 const ntsc=clip(NTSC,'yuv411p','0.5',[],[SINE]),data=bytes(ntsc);
 // Frame 2 alone with one byte of video DIF block 103 of sequence 5 changed: chroma block 4 of segment 863 then holds
 // the level-0 escape 111111100000000, which dv_decode_ac's two-level table reads as 16 bits (the block's spill, the
 // partial code and the concealment retry depend on it).
 const frame=dvFrameAt(data,120000*2,1).slice();
 expect(frame[69346]).toBe(173);
 frame[69346]=1;
 derived('edit-350.dv',frame);
 await compare(['-i','edit-350.dv','-an','-f','framemd5'],'out.md5');
 await compare(['-i','edit-350.dv','-an','-f','rawvideo'],'out.yuv',['-idct','simple']);
 await compare(['-i','edit-350.dv','-an','-f','framemd5'],'out.md5',['-cpuflags','0']);
 // Random bytes in the payload of video DIF blocks (section type 4) across the whole file, like tape dropouts.
 const damaged=data.slice();
 let seed=12345;
 const next=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed;};
 for(let hits=0;hits<1800;){
  const block=next()%(damaged.length/80|0),at=block*80;
  if(damaged[at]!>>5!==4)continue;
  damaged[at+3+next()%77]=next()>>>24;hits++;
 }
 derived('edit-351.dv',damaged);
 await md5('edit-351.dv');
 await compare(['-i','edit-351.dv','-an','-f','rawvideo'],'out.yuv',['-idct','simple']);
},600000);
it('applies -frames limits across the video and audio streams like the sync queue',async()=>{
 const ntsc=clip(NTSC,'yuv411p','0.5',[],[SINE]),pal=clip(PAL,'yuv420p','0.5',[],[SINE]);
 for(const name of [ntsc,pal]){
  await compare(['-i',name,'-frames:v','4','-f','framemd5'],'out.md5');
  await compare(['-i',name,'-frames:a','3','-f','framemd5'],'out.md5');
  await compare(['-i',name,'-frames','5','-f','framecrc'],'out.crc');
  await compare(['-i',name,'-vframes','2','-f','rawvideo'],'out.yuv');
  await compare(['-i',name,'-aframes','6','-vn','-f','framemd5'],'out.md5');
 }
 await compare(['-i',ntsc,'-c:v','rawvideo','-c:a','pcm_s16le','-pix_fmt','yuv411p','-f','framemd5'],'out.md5');
},600000);
it('refuses inputs and options outside the ported subset, before any output',async()=>{
 const ntsc=clip(NTSC,'yuv411p','0.2',[],[SINE]);
 await refused(['-i',ntsc,'-vf','hflip','-f','framemd5'],'out.md5',/-vf on decoded DV/);
 await refused(['-i',ntsc,'-pix_fmt','yuv420p','-f','framemd5'],'out.md5',/Converting decoded DV video/);
 await refused(['-ss','0.1','-i',ntsc,'-f','framemd5'],'out.md5',/-ss on DV input/);
 await refused(['-i',ntsc,'-c','copy','-f','dv'],'out.dv',/outputs only/);
 await refused(['-i',ntsc,'-c:v','copy','-f','framemd5'],'out.md5',/Stream copy of DV video/);
 await refused(['-i',ntsc,'-f','framemd5'],'out.md5',/linux-x64 profile is not implemented/,new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'x86_64'}),budget}));
 await refused(['-flags','+gray','-i',ntsc,'-f','framemd5'],'out.md5',/-flags on DV input/);
 // A frame of another system in the middle of the file.
 const pal=bytes(clip(PAL,'yuv420p','0.08',[],[SINE])),mixed=Uint8Array.from([...bytes(ntsc).subarray(0,120000*2),...pal.subarray(0,144000),...bytes(ntsc).subarray(0,120000)]);
 const id=serial++;mkdirSync(join(root,'port',String(id)),{recursive:true});
 derived('edit-400.dv',mixed);
 const result=await api.exec(['-y','-i','/edit-400.dv','-f','framemd5',`/port/${id}/out.md5`]);
 expect(result.exitCode).toBe(1);expect(existsSync(join(root,'port',String(id),'out.md5'))).toBe(false);
 // A -f dv input without any DIF header: Native fails to open it with AVERROR_INVALIDDATA (exit 183), no output.
 const junk=derived('edit-401.dv',new Uint8Array(5000)),junkId=serial++;mkdirSync(join(root,'native',String(junkId)),{recursive:true});mkdirSync(join(root,'port',String(junkId)),{recursive:true});
 const run=spawnSync(native,['-v','quiet','-nostdin','-y','-f','dv','-i',join(root,junk),'-f','framemd5',join(root,'native',String(junkId),'out.md5')]);
 const port=await api.exec(['-y','-f','dv','-i','/'+junk,'-f','framemd5',`/port/${junkId}/out.md5`]);
 expect(port.exitCode).toBe(run.status);expect(run.status).toBe(183);
 expect(existsSync(join(root,'native',String(junkId),'out.md5'))).toBe(false);expect(existsSync(join(root,'port',String(junkId),'out.md5'))).toBe(false);
},600000);
it('runs through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 const made=spawnSync(native,['-v','error','-y','-f','lavfi','-i',PAL,'-f','lavfi','-i',SINE,'-t','0.3','-c:v','dvvideo','-pix_fmt','yuv420p','-c:a','pcm_s16le','-ac','2','-f','dv',join(cli,'in.dv')]);expect(made.status).toBe(0);
 for(const [index,command] of [['-i','in.dv','-f','framemd5','out.md5'],['-i','in.dv','out.yuv']].entries()){
  const name=command.at(-1)!,nativeName=`native-${index}-${name}`,edgeName=`edge-${index}-${name}`;
  const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>arg==='in.dv'?join(cli,arg):arg),join(cli,nativeName)]);
  expect(reference.status).toBe(0);
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','8388608','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>arg==='in.dv'?'/in.dv':arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
  expect(run.status,run.stderr+run.stdout).toBe(0);
  expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
 }
},300000);
