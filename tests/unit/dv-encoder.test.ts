import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {VirtualFileSystem} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {DV_PROFILES,DV_VLC_LEN,DV_VLC_LEVEL,DV_VLC_RUN,DV_WEIGHT_248,DV_WEIGHT_88,DvEncodeError,DvVideoDecoder,DvVideoEncoder,dvCodecProfile,dvVlcMap,fdct248Islow8,vsadIntra8} from '@edge-ffmpeg/avcodec';
import {DV_AAUX_PACKS_DIST,DvMuxError,DvMuxer,dvAudioFrameSize,dvExtractAudio,dvSmpteTimecode} from '@edge-ffmpeg/containers';
import {pcmS16lePacketSamples} from '../../packages/avformat/src/dv-output.js';

const upstream=(path:string)=>readFileSync(`upstream/ffmpeg/${path}`,'utf8');
function cArray(source:string,name:string):number[]{
 const match=new RegExp(`${name}\\s*(?:\\[[^\\]]*\\])+\\s*=\\s*\\{([\\s\\S]*?)\\};`).exec(source);
 if(!match)throw new Error(`no ${name}`);
 return match[1]!.replace(/\/\*[\s\S]*?\*\//g,'').replace(/\/\/.*$/gm,'').split(/[,{}\s]+/).filter(Boolean).map(Number);
}
let seed=1;
const random=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed>>>8;};
const PAL420=DV_PROFILES[1]!,NTSC422=DV_PROFILES[3]!,PAL422=DV_PROFILES[4]!;

/** A synthetic picture of a profile: smooth gradients plus optional noise. */
function picture(width:number,height:number,format:'yuv420p'|'yuv422p',noise=0,phase=0):{planes:[Uint8Array,Uint8Array,Uint8Array];linesizes:[number,number,number]}{
 const cw=width>>1,ch=format==='yuv420p'?height>>1:height;
 const y=new Uint8Array(width*height),u=new Uint8Array(cw*ch),v=new Uint8Array(cw*ch);
 for(let j=0;j<height;j++)for(let i=0;i<width;i++)y[j*width+i]=Math.max(16,Math.min(235,Math.round(64+100*Math.sin((i+phase)/37)*Math.cos(j/23))+120-((random()%(2*noise+1))-noise)));
 for(let j=0;j<ch;j++)for(let i=0;i<cw;i++){u[j*cw+i]=128+Math.round(50*Math.sin(i/19+j/31));v[j*cw+i]=128+Math.round(50*Math.cos(i/29-j/17));}
 return {planes:[y,u,v],linesizes:[width,cw,cw]};
}
function psnr(a:Uint8Array,b:Uint8Array):number{
 let sum=0;for(let i=0;i<a.length;i++){const d=a[i]!-b[i]!;sum+=d*d;}
 return sum?10*Math.log10(255*255*a.length/sum):Infinity;
}

describe('dvvideo encoder tables and kernels',()=>{
 it('matches the dvenc.c weight tables of the pinned source',()=>{
  const source=upstream('libavcodec/dvenc.c');
  expect([...DV_WEIGHT_88]).toEqual(cArray(source,'dv_weight_88'));
  expect([...DV_WEIGHT_248]).toEqual(cArray(source,'dv_weight_248'));
 });
 it('builds dv_vlc_map like a canonical assignment of the dvdata.c code lengths',()=>{
  // Independent restatement: canonical codes in table order; entries keep the first code of each (run, level), levels
  // with a sign bit get one extra (zero) bit; missing (run, level) pairs are the run-1 zero-run code followed by the level code.
  const direct=new Map<string,[number,number]>();
  let code=0n;
  for(let i=0;i<DV_VLC_LEN.length;i++){
   const len=DV_VLC_LEN[i]!,value=Number(code>>BigInt(32-len));code+=1n<<BigInt(32-len);
   const key=`${DV_VLC_RUN[i]},${DV_VLC_LEVEL[i]}`;
   if(DV_VLC_RUN[i]!<64&&!direct.has(key))direct.set(key,DV_VLC_LEVEL[i]?[value*2,len+1]:[value,len]);
  }
  expect(code).toBe(1n<<32n);
  const {vlc,size}=dvVlcMap();
  const lookup=(run:number,level:number):[number,number]=>{
   const known=direct.get(`${run},${level}`);if(known)return known;
   const [lv,ls]=direct.get(`0,${level}`)!,[rv,rs]=lookup(run-1,0);
   return [lv+rv*2**ls,ls+rs];
  };
  for(let run=0;run<64;run++){
   expect([vlc[run*512]!,size[run*512]!]).toEqual(direct.get(`${run},0`)??[0,0]);
   for(let level=1;level<256;level++){
    const [v,s]=lookup(run,level);
    expect([vlc[run*512+level],size[run*512+level]],`${run} ${level}`).toEqual([v,s]);
    expect([vlc[run*512+512-level],size[run*512+512-level]]).toEqual([v+1,s]);
   }
   expect(size[run*512+256]).toBe(0);
  }
  // The end-of-block code 0110 (run 127) is not in the map: (0, 1) is 00 and (1, 1) is 0111, each with its sign bit.
  expect([vlc[1],size[1]]).toEqual([0b000,3]);
  expect([vlc[512+1],size[512+1]]).toEqual([0b01110,5]);
 });
 it('computes ff_fdct248_islow_8 like the 2-4-8 transform it approximates',()=>{
  // Independent restatement in floating point: an 8-point DCT on every row, then on each column a 4-point DCT of the field
  // sums (rows 2k + 2k+1) into the even outputs and of the field differences into the odd outputs, scaled by 8.
  const c=(k:number)=>k?1:Math.SQRT1_2;
  for(let trial=0;trial<300;trial++){
   const block=new Int16Array(64);for(let i=0;i<64;i++)block[i]=trial<5?[0,255,128,17,200][trial]!:random()%256;
   const input=[...block];fdct248Islow8(block);
   const rows=Array.from({length:8},(_,y)=>Array.from({length:8},(_,u)=>{let s=0;for(let x=0;x<8;x++)s+=input[y*8+x]!*Math.cos((2*x+1)*u*Math.PI/16);return c(u)*s/2;}));
   for(let u=0;u<8;u++)for(let k=0;k<4;k++)for(const odd of [0,1]){
    let s=0;for(let m=0;m<4;m++){const f=odd?rows[2*m]![u]!-rows[2*m+1]![u]!:rows[2*m]![u]!+rows[2*m+1]![u]!;s+=f*Math.cos((2*m+1)*k*Math.PI/8);}
    const expected=4*c(k)*s;
    expect(Math.abs(block[(2*k+odd)*8+u]!-expected),`${trial} ${u} ${k} ${odd}`).toBeLessThanOrEqual(3);
   }
   if(trial<5)expect(block[0]).toBe(input[0]!*64);
  }
 });
 it('computes vsad_intra8 like a plain sum of vertical differences',()=>{
  for(let trial=0;trial<50;trial++){
   const stride=8+random()%24,h=[4,8][trial%2]!,data=new Uint8Array(stride*h+8);for(let i=0;i<data.length;i++)data[i]=random()%256;
   let expected=0;for(let y=0;y+1<h;y++)for(let x=0;x<8;x++)expected+=Math.abs(data[y*stride+x]!-data[(y+1)*stride+x]!);
   expect(vsadIntra8(data,0,stride,h)).toBe(expected);
  }
 });
 it('picks the profile like av_dv_codec_profile2',()=>{
  expect(dvCodecProfile(720,576,'yuv420p',{num:1,den:25})).toBe(PAL420);
  expect(dvCodecProfile(720,576,'yuv420p',{num:2,den:25})).toBe(PAL420);
  // A rate that does not divide still falls back to the first profile of the size and format.
  expect(dvCodecProfile(720,576,'yuv420p',{num:1,den:30})).toBe(PAL420);
  expect(dvCodecProfile(720,480,'yuv422p',{num:1001,den:30000})).toBe(NTSC422);
  expect(dvCodecProfile(960,720,'yuv422p',{num:1,den:50})).toBe(DV_PROFILES[8]);
  expect(dvCodecProfile(960,720,'yuv422p',{num:1001,den:60000})).toBe(DV_PROFILES[7]);
  expect(dvCodecProfile(720,570,'yuv420p',{num:1,den:25})).toBeNull();
 });
});

describe('dvvideo encoder',()=>{
 it('refuses the 4:1:1, DVCPRO HD and unknown profiles and a bad dead zone',()=>{
  const make=(width:number,height:number,pixelFormat:string,quantDeadzone=7)=>()=>new DvVideoEncoder({width,height,pixelFormat,timeBase:{num:1,den:25},fdct:'islow',quantDeadzone});
  expect(make(720,576,'yuv411p')).toThrow(/4:1:1/);
  expect(make(1440,1080,'yuv422p')).toThrow(/DVCPRO HD/);
  expect(make(720,570,'yuv420p')).toThrow(DvEncodeError);
  expect(make(720,576,'yuv420p',1025)).toThrow(/quant_deadzone/);
 });
 it('writes the DIF structure of dv_format_frame around the video segments',()=>{
  const encoder=new DvVideoEncoder({width:720,height:576,pixelFormat:'yuv420p',timeBase:{num:1,den:25},fdct:'neon'});
  const packet=encoder.encode(picture(720,576,'yuv420p'));
  expect(packet.length).toBe(144000);
  for(let seq=0;seq<12;seq++){
   const base=seq*150*80;
   expect([...packet.subarray(base,base+8)]).toEqual([0x1f,(seq<<4)|7,0,0xbf,0xf8,0x78,0x78,0x78]);
   for(let block=0;block<150;block++){
    const at=base+block*80,type=packet[at]!>>5;
    const expected=block===0?0:block<3?1:block<6?2:(block-6)%16===0?3:4;
    expect(type,`${seq} ${block}`).toBe(expected);
    if(expected===3)expect(packet.subarray(at+3,at+80).every(byte=>byte===0xff)).toBe(true);
   }
   // VAUX source and control packs: 4:2:0 (stype 0), 625/50, 4:3, frame, interlaced, not top field first.
   expect([...packet.subarray(base+3*80+3,base+3*80+13)]).toEqual([0x60,0xff,0xff,0xe0,0xff,0x61,0x3f,0xc8,0xfc,0xff]);
  }
 });
 // Four full-frame encodes and eight decodes per profile: split per profile with a timeout that holds under load.
 for(const [name,profile,format] of [['PAL 4:2:0',PAL420,'yuv420p'],['NTSC 4:2:2',NTSC422,'yuv422p'],['PAL 4:2:2',PAL422,'yuv422p']] as const)it(`round-trips ${name} through the dvvideo decoder close to the source, with DC-only frames exact`,()=>{
  const timeBase={num:profile.timeBase.num,den:profile.timeBase.den};
  for(const fdct of ['neon','islow'] as const)for(const interlacedDct of [false,true]){
   const encoder=new DvVideoEncoder({width:720,height:profile.height,pixelFormat:format,timeBase,fdct,interlacedDct});
   const source=picture(720,profile.height,format,interlacedDct?30:2,fdct==='neon'?0:11);
   const decoded=new DvVideoDecoder({idct:'c'}).decode(encoder.encode(source));
   expect(decoded.profile).toBe(profile);
   expect(psnr(source.planes[0],decoded.planes[0]),`${format} ${fdct} ${interlacedDct}`).toBeGreaterThan(interlacedDct?22:34);
   expect(psnr(source.planes[1],decoded.planes[1])).toBeGreaterThan(34);
   // A flat frame: DC only, every sample exact.
   const flat=picture(720,profile.height,format);for(const plane of flat.planes)plane.fill(plane===flat.planes[0]?100:140);
   const back=new DvVideoDecoder({idct:'c'}).decode(encoder.encode(flat));
   expect(back.planes[0].every(value=>value===100)).toBe(true);
   expect(back.planes[2].every(value=>value===140)).toBe(true);
  }
 },60000);
 it('fits pure noise into the video segments through the quantiser search and coefficient pruning',()=>{
  const encoder=new DvVideoEncoder({width:720,height:576,pixelFormat:'yuv420p',timeBase:{num:1,den:25},fdct:'neon'});
  const noise=picture(720,576,'yuv420p');for(const plane of noise.planes)for(let i=0;i<plane.length;i++)plane[i]=random()%256;
  const packet=encoder.encode(noise),decoded=new DvVideoDecoder({idct:'c'}).decode(packet);
  expect(decoded.concealedSegments).toBe(0);
  // Every segment ends at quantiser 0 (the coarsest step of the highest classes).
  for(let block=6;block<150;block++)if((block-6)%16)expect(packet[block*80+3]!&0x0f).toBe(0);
 });
 it('applies the quant_deadzone test in unsigned arithmetic',()=>{
  const flatter=picture(720,576,'yuv420p',3);
  const sizes=[0,7,64,1024].map(quantDeadzone=>{
   const packet=new DvVideoEncoder({width:720,height:576,pixelFormat:'yuv420p',timeBase:{num:1,den:25},fdct:'islow',quantDeadzone}).encode(flatter);
   let filler=0;for(let block=0;block<1800;block++){const at=block*80;if(packet[at]!>>5===4)for(let i=4;i<80;i++)if(packet[at+i]===0xff)filler++;}
   return filler;
  });
  // A wider dead zone drops more coefficients, so more of each block area is 0xff filler.
  for(let i=1;i<sizes.length;i++)expect(sizes[i]).toBeGreaterThanOrEqual(sizes[i-1]!);
  expect(sizes[3]).toBeGreaterThan(sizes[0]!);
 });
});

describe('dv muxer',()=>{
 it('matches dv_aaux_packs_dist and the audio frame sizes of the pinned source',()=>{
  expect(DV_AAUX_PACKS_DIST.flat()).toEqual(cArray(upstream('libavformat/dvenc.c'),'dv_aaux_packs_dist'));
  expect([0,1,2,3,4,5].map(frame=>dvAudioFrameSize(NTSC422,frame,48000))).toEqual([1600,1602,1602,1602,1602,1600]);
  expect([48000,44100,32000].map(rate=>dvAudioFrameSize(PAL420,3,rate))).toEqual([1920,1764,1280]);
 });
 it('encodes SMPTE timecodes like av_timecode_get_smpte_from_framenum',()=>{
  const bcd=(value:number)=>Math.floor(value/10)*16+value%10;
  for(const fps of [25,30])for(const frame of [0,1,fps-1,fps,60*fps+7,3600*fps*25+fps*61+3]){
   const ff=frame%fps,ss=Math.floor(frame/fps)%60,mm=Math.floor(frame/fps/60)%60,hh=Math.floor(frame/fps/3600)%24;
   expect(dvSmpteTimecode(fps,frame)).toBe(((bcd(ff)<<24)|(bcd(ss)<<16)|(bcd(mm)<<8)|bcd(hh))>>>0);
  }
 });
 it('refuses streams like dv_init_mux, with its messages',()=>{
  const pcm=(sampleRate=48000,channels=2,codec='pcm_s16le')=>({codec,channels,sampleRate});
  expect(()=>new DvMuxer(PAL420,{codec:'dvvideo'},[pcm(),pcm()])).toThrow('Invalid number of channels 2, only 1 stereo pairs is allowed in 50Mps mode.');
  expect(()=>new DvMuxer(PAL422,{codec:'dvvideo'},[pcm(),pcm(),pcm()])).toThrow('More than two audio streams found');
  expect(()=>new DvMuxer(PAL420,{codec:'dvvideo'},[pcm(48000,1)])).toThrow('Invalid number of audio channels 1 for stream 1');
  expect(()=>new DvMuxer(PAL420,{codec:'dvvideo'},[pcm(48000,2,'pcm_s24le')])).toThrow('only PCM_S16LE');
  expect(()=>new DvMuxer(PAL420,{codec:'dvvideo'},[pcm(22050)])).toThrow('only 32000, 44100, and 48000');
  expect(()=>new DvMuxer(NTSC422,{codec:'dvvideo'},[pcm(32000)])).toThrow('must be 48000');
  expect(()=>new DvMuxer(null,{codec:'dvvideo'},[])).toThrow(DvMuxError);
  expect(()=>new DvMuxer(PAL420,{codec:'mpeg4'},[])).toThrow('only DVVIDEO');
  new DvMuxer(PAL422,{codec:'dvvideo'},[pcm(),pcm(32000)]);
 });
 it('injects shuffled big-endian PCM that the demuxer recovers, and drops video without audio',()=>{
  for(const [profile,rate] of [[PAL420,48000],[PAL420,32000],[NTSC422,48000]] as const){
   const encoder=new DvVideoEncoder({width:720,height:profile.height,pixelFormat:profile.pixelFormat,timeBase:profile.timeBase,fdct:'neon'});
   const video=encoder.encode(picture(720,profile.height,profile.pixelFormat as 'yuv420p'|'yuv422p'));
   const muxer=new DvMuxer(profile,{codec:'dvvideo'},[{codec:'pcm_s16le',channels:2,sampleRate:rate}]);
   const samples=Uint8Array.from({length:4*5000},()=>random()&0xff);
   // 0x8000 (the error code) is silenced by the demuxer; avoid it in the check.
   for(let i=0;i<samples.length;i+=2)if(samples[i]===0&&samples[i+1]===0x80)samples[i+1]=0x7f;
   expect(muxer.write(-1,video)).toBeNull();
   let frame=muxer.write(0,samples.subarray(0,4096));
   let offset=0;const frames:Uint8Array[]=[];
   if(frame)frames.push(frame);
   frame=muxer.write(0,samples.subarray(4096));if(frame)frames.push(frame);
   for(let i=0;i<2;i++){const next=muxer.write(-1,video);if(next)frames.push(next);}
   expect(frames.length).toBeGreaterThanOrEqual(2);
   for(const [index,muxed] of frames.entries()){
    const pcm=new Uint8Array(4*2000);
    const size=dvExtractAudio(muxed,[pcm,null,null,null],profile);
    expect(size).toBe(4*dvAudioFrameSize(profile,index,rate));
    expect(Buffer.from(pcm.subarray(0,size)).equals(Buffer.from(samples.subarray(offset,offset+size))),`${profile.index} ${rate} ${index}`).toBe(true);
    offset+=size;
    // The timecode of the subcode and the 1970-01-01 recording date of a file without creation_time.
    const tc=muxed.subarray(80+6,80+11);
    expect(tc[0]).toBe(0x13);
    expect(tc[1]!&0x3f).toBe(index);
    const date=muxed.subarray(3*80+3+10,3*80+3+15);
    expect([...date]).toEqual([0x62,0xff,0xc1,0x01,0x70]);
   }
  }
  const muxer=new DvMuxer(PAL420,{codec:'dvvideo'},[{codec:'pcm_s16le',channels:2,sampleRate:48000}]);
  muxer.write(-1,new Uint8Array(144000));
  expect(()=>muxer.write(-1,new Uint8Array(144000))).toThrow("Can't process DV frame #0. Insufficient audio data or severe sync problem.");
  expect(()=>new DvMuxer(PAL420,{codec:'dvvideo'},[]).write(-1,new Uint8Array(120000))).toThrow('Unexpected frame size, 120000 != 144000');
  expect(new DvMuxer(PAL420,{codec:'dvvideo'},[]).write(-1,new Uint8Array(144000))).not.toBeNull();
 });
 it('reads s16le input in ff_pcm_default_packet_size packets',()=>{
  expect(pcmS16lePacketSamples(48000,2)).toBe(4096);
  expect(pcmS16lePacketSamples(44100,2)).toBe(4096);
  expect(pcmS16lePacketSamples(32000,2)).toBe(2048);
  expect(pcmS16lePacketSamples(48000,1)).toBe(4096);
  expect(pcmS16lePacketSamples(22050,1)).toBe(2048);
 });
});

/** An in-memory filesystem with several named inputs. */
function memory(files:Record<string,Uint8Array>){
 const written=new Map<string,Uint8Array>();let opens=0;
 const filesystem:VirtualFileSystem={
  async openRead(path){const data=files[path];if(!data)throw new Error(`missing ${path}`);return {size:BigInt(data.length),async readAt(at:bigint,length:number){return data.slice(Number(at),Number(at)+length);}};},
  async openWrite(path){opens++;const parts:Uint8Array[]=[];return {async write(part:Uint8Array){parts.push(part.slice());},async commit(){written.set(path,Buffer.concat(parts));},async abort(){parts.length=0;}};},
 };
 return {filesystem,written,opens:()=>opens};
}
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<23,maxPendingPackets:8,maxCpuTimeMs:60000};

describe('DV encoding route',()=>{
 const frame=(format:'yuv420p'|'yuv422p',height:number)=>{const p=picture(720,height,format);return Buffer.concat(p.planes);};
 const pal=Buffer.concat([frame('yuv420p',576),frame('yuv420p',576)]),ntsc=frame('yuv422p',480);
 const audio=new Uint8Array(4*1920*2);
 const run=async(args:string[],files:Record<string,Uint8Array>={'/pal.yuv':pal,'/ntsc.yuv':ntsc,'/a.pcm':audio,'/a3.pcm':new Uint8Array(6*1920)},pixelArithmetic:'aarch64'|'x86_64'='aarch64')=>{
  const fs=memory(files),result=await new FFmpeg({backend:createMediaBackend({pixelArithmetic}),budget,filesystem:fs.filesystem}).exec(args);
  return {result,fs};
 };
 const palIn=['-f','rawvideo','-pixel_format','yuv420p','-video_size','720x576','-framerate','25','-i','/pal.yuv'];
 it('encodes video-only and PCM-interleaved DV, and the frame listings',async()=>{
  const {result,fs}=await run([...palIn,'-f','s16le','-ar','48000','-ac','2','-i','/a.pcm','/out.dv']);
  expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
  const out=fs.written.get('/out.dv')!;
  expect(out.length).toBe(2*144000);
  // Audio DIF blocks carry the AAUX source pack of 48 kHz, 1920 samples (1896 + 24).
  expect([...out.subarray(6*80+3*0+3,6*80+8)]).toEqual([0xff,0xff,0xff,0xff,0xff]);
  const listing=await run([...palIn,'-c:v','dvvideo','-f','framemd5','/out.md5']);
  expect(listing.result.exitCode).toBe(0);
  expect(new TextDecoder().decode(listing.fs.written.get('/out.md5')).split('\n').filter(line=>/^0,/.test(line)).length).toBe(2);
  const rawOut=await run([...palIn,'-c:v','dvvideo','-frames:v','1','-f','rawvideo','/out.raw']);
  expect(rawOut.fs.written.get('/out.raw')!.length).toBe(144000);
 });
 it('refuses unsupported requests before opening any output',async()=>{
  const cases:[string[],RegExp,number][]=[
   [['-f','rawvideo','-pixel_format','yuv411p','-video_size','720x480','-framerate','30000/1001','-i','/ntsc.yuv','-f','dv','/o.dv'],/4:1:1/,1],
   [['-f','rawvideo','-pixel_format','yuv422p','-video_size','960x720','-framerate','50','-i','/ntsc.yuv','-f','dv','/o.dv'],/DVCPRO HD/,1],
   [['-f','rawvideo','-pixel_format','yuv420p','-video_size','720x576','-framerate','24','-i','/pal.yuv','-f','dv','/o.dv'],/24\/1 fps is not implemented/,1],
   [['-f','rawvideo','-pixel_format','yuv420p','-video_size','720x570','-framerate','25','-i','/pal.yuv','-f','dv','/o.dv'],/Found no DV profile/,234],
   [['-f','rawvideo','-pixel_format','yuv420p','-video_size','720x576','-framerate','25','-i','/ntsc.yuv','-f','dv','/o.dv'],/Partial trailing rawvideo frames/,1],
   [[...palIn,'-f','s16le','-i','/a.pcm','/o.dv'],/only 2 channels are supported/,183],
   [[...palIn,'-f','s16le','-ar','48000','-ac','2','-i','/a.pcm','-c:v','dvvideo','-f','mov','/o.mov'],/dv, framemd5, framecrc and rawvideo muxers only/,1],
   [[...palIn,'-c:v','dvvideo','-dct','faan','-f','framemd5','/o.md5'],/-dct faan/,1],
   [[...palIn,'-c:v','dvvideo','-flags','+ildct','-ildctcmp','sse','-f','framemd5','/o.md5'],/-ildctcmp sse/,1],
   [[...palIn,'-c:v','dvvideo','-flags','+gray','-f','framemd5','/o.md5'],/-flags other than/,1],
   [[...palIn,'-c:v','dvvideo','-pix_fmt','yuv422p','-f','framemd5','/o.md5'],/Pixel format conversion/,1],
   // Native converts these to yuv420p/yuv422p before choosing the profile.
   [['-f','rawvideo','-pixel_format','yuv444p','-video_size','720x288','-framerate','25','-i','/pal.yuv','-f','dv','/o.dv'],/Pixel format conversion of yuv444p/,1],
   [['-f','rawvideo','-pixel_format','rgb24','-video_size','720x288','-framerate','25','-i','/pal.yuv','-c:v','dvvideo','-f','framemd5','/o.md5'],/Pixel format conversion of rgb24/,1],
   [[...palIn,'-c:v','dvvideo','-ildctcmp','bogus','-f','framemd5','/o.md5'],/ildctcmp/,234],
   [[...palIn,'-f','s16le','-ar','48000','-ac','3','-i','/a3.pcm','-c:v','dvvideo','-f','framemd5','/o.md5'],/more than two channels/,1],
   [[...palIn,'-c:v','dvvideo','-strict','1','-f','dv','/o.dv'],/-strict is not implemented/,1],
   [[...palIn,'-c:v','dvvideo','-metadata','creation_time=2020-01-01','-f','dv','/o.dv'],/-metadata is not implemented/,1],
   [[...palIn,'-f','s16le','-ar','48000','-ac','2','-i','/a.pcm','-c:v','dvvideo','-f','rawvideo','/o.raw'],/rawvideo muxer/,1],
   [['-f','lavfi','-i','testsrc2=size=720x576:rate=25','-c:v','dvvideo','-f','dv','/o.dv'],/declared rawvideo input/,1],
   [['-f','rawvideo','-pixel_format','yuv420p','-video_size','720x576','-i','/pal.yuv','-f','wav','-i','/a.pcm','/o.dv'],/declared s16le input/,1],
  ];
  for(const [args,message,status] of cases){
   const {result,fs}=await run(['-y',...args]);
   expect(result.exitCode,args.join(' ')).toBe(status);
   expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
   expect(fs.opens(),args.join(' ')).toBe(0);
  }
  const x86=await run([...palIn,'-c:v','dvvideo','-f','framemd5','/o.md5'],undefined,'x86_64');
  expect(String((x86.result.diagnostics.at(-1) as {message?:string}).message)).toMatch(/linux-x64 profile/);
  const x86c=await run(['-cpuflags','0',...palIn,'-c:v','dvvideo','-f','framemd5','/o.md5'],undefined,'x86_64');
  expect(x86c.result.exitCode).toBe(0);
 });
 it('refuses mid-file dv muxer failures that Native would hit after writing part of the file',async()=>{
  const {result,fs}=await run([...palIn,'-f','s16le','-ar','48000','-ac','2','-i','/a.pcm','/o.dv'],{'/pal.yuv':Buffer.concat([pal,pal,pal]),'/a.pcm':new Uint8Array(4*100)});
  expect(result.exitCode).toBe(1);
  expect(String((result.diagnostics.at(-1) as {message?:string}).message)).toMatch(/Insufficient audio data/);
  expect(fs.opens()).toBe(0);
 });
});
