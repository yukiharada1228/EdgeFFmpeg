import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {openAsf} from '@edge-ffmpeg/containers';
// The wmav1/wmav2 encoders (wmaenc.c) and the asf muxer (asfenc.c) against the pinned arm64 reference at its default
// cpuflags. The encoder and muxer are single threaded; no -threads pinning is needed. Every comparison requires the same
// exit status and byte-identical output.
const native=resolve('.build/reference/ffmpeg');
const run=(args:readonly string[])=>spawnSync(native,['-v','error','-y',...args],{maxBuffer:1<<28,encoding:'utf8'});
async function setup(prefix:string){
 const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
 return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:65536,maxPendingPackets:2,maxCpuTimeMs:300000}})};
}
async function compare(ffmpeg:FFmpeg,root:string,input:string,after:readonly string[],out:string,before:readonly string[]=[]){
 const expected=run([...before,'-i',join(root,input),...after,join(root,`native-${out}`)]);
 const result=await ffmpeg.exec([...before,'-i',`/${input}`,...after,`/${out}`]);
 expect(result.exitCode,`${out}: ${expected.stderr} ${JSON.stringify(result.diagnostics)}`).toBe(expected.status);
 expect(expected.status,out).toBe(0);
 expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),out).toBe(true);
}
const exprs='0.55*sin(2*PI*(180+700*t)*t)*sin(5*t)+0.25*(random(0)-0.5)|0.45*sin(2*PI*330*t)+0.3*(random(1)-0.5)*gt(mod(t,0.4),0.2)';
/** A Native-written PCM WAV (written with -bitexact: no LIST/INFO software tag). */
function source(root:string,name:string,rate:number,layout:'mono'|'stereo',seconds:number,codec='pcm_s16le',expression=exprs){
 const result=run(['-f','lavfi','-i',`aevalsrc=exprs='${expression}':s=${rate}:d=${seconds},aformat=channel_layouts=${layout}`,'-c:a',codec,'-bitexact',join(root,name)]);
 if(result.status!==0)throw new Error(`native source ${name}: ${result.stderr}`);
}

it('matches Native asf output of both encoders for every rate, layout and the default, 64k and 128k bit rates',async()=>{
 const {root,ffmpeg}=await setup('edgeffmpeg-wmaenc-asf-');let compared=0;
 try{
  for(const rate of [22050,44100,48000])for(const layout of ['mono','stereo'] as const){
   const input=`s${rate}${layout}.wav`;source(root,input,rate,layout,1.7);
   for(const codec of ['wmav1','wmav2'])for(const bitRate of [null,'64k','128k']){
    const b=bitRate===null?[]:['-b:a',bitRate],label=`${codec}-${rate}-${layout}-${bitRate??'default'}`;
    await compare(ffmpeg,root,input,['-c:a',codec,...b],`${label}.wma`);
    await compare(ffmpeg,root,input,['-c:a',codec,...b,'-bitexact'],`${label}-bitexact.asf`);
    compared+=2;
   }
  }
  expect(compared).toBe(3*2*2*3*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);

it('matches Native at the other rates, low and high bit rates, packet sizes, input sample formats and lengths',async()=>{
 const {root,ffmpeg}=await setup('edgeffmpeg-wmaenc-more-');let compared=0;
 try{
  // ff_wma_init's other rate classes (8/11.025/16/32 kHz frame lengths, noise coding and coefficient tables) at 24k-320k.
  for(const rate of [8000,11025,16000,32000])for(const layout of ['mono','stereo'] as const){
   const input=`r${rate}${layout}.wav`;source(root,input,rate,layout,1.3);
   for(const [codec,bitRate] of [['wmav2','24k'],['wmav1','48k'],['wmav2','320k']] as const){
    await compare(ffmpeg,root,input,['-c:a',codec,'-b:a',bitRate,'-bitexact'],`r-${codec}-${rate}-${layout}-${bitRate}.wma`);compared++;
   }
  }
  source(root,'st44.wav',44100,'stereo',2.2);source(root,'mo48.wav',48000,'mono',1.1);
  // Payloads larger than a packet (single-payload fragments), tiny and maximal packet_size values and its rounding.
  for(const [label,args] of [
   ['b3000k',['-b:a','3000k']],['b1500k',['-c:a','wmav1','-b:a','1500k']],['b24k',['-b:a','24k']],
   ['p100',['-packet_size','100']],['p1001',['-packet_size','1000.6']],['p65536',['-packet_size','65536']],['p2300',['-packet_size','2300','-b:a','320k']],
   ['f-asf',['-f','asf']],['wmv',[]],['map',['-map','0:a','-vn','-c:a','wmav2']],['fflags',['-fflags','+bitexact','-acodec','wmav2','-ab','96k']],
  ] as const){
   const ext=label==='wmv'?'wmv':label==='f-asf'?'bin':'asf';
   await compare(ffmpeg,root,'st44.wav',args,`st44-${label}.${ext}`);
   await compare(ffmpeg,root,'mo48.wav',args,`mo48-${label}.${ext}`);
   compared+=2;
  }
  // Every integer PCM input format converts exactly to fltp.
  for(const codec of ['pcm_u8','pcm_s24le','pcm_s32le']){
   source(root,`${codec}.wav`,44100,'stereo',0.8,codec);
   await compare(ffmpeg,root,`${codec}.wav`,['-b:a','96k'],`${codec}.wma`);compared++;
  }
  // Lengths: shorter than one frame, exactly two frames, one sample over, and a full-scale tone.
  for(const [name,samples] of [['short',300],['two',4096],['over',4097]] as const){
   source(root,`${name}.wav`,44100,'stereo',samples/44100);
   await compare(ffmpeg,root,`${name}.wav`,[],`${name}.wma`);compared++;
  }
  source(root,'loud.wav',44100,'mono',1,'pcm_s16le','0.999*sin(2*PI*1033.59375*t)');
  await compare(ffmpeg,root,'loud.wav',['-b:a','24k'],'loud.wma');compared++;
  expect(compared).toBe(24+22+3+3+1);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);

it('matches Native framecrc and framemd5 of the encoder packets',async()=>{
 const {root,ffmpeg}=await setup('edgeffmpeg-wmaenc-hash-');let compared=0;
 try{
  source(root,'st22.wav',22050,'stereo',1.2);source(root,'mo44.wav',44100,'mono',1.2);
  for(const input of ['st22.wav','mo44.wav'])for(const codec of ['wmav1','wmav2']){
   await compare(ffmpeg,root,input,['-c:a',codec,'-f','framecrc'],`${input}-${codec}.crc`);
   await compare(ffmpeg,root,input,['-c:a',codec,'-b:a','64k','-f','framemd5','-bitexact'],`${input}-${codec}.md5`);
   compared+=2;
  }
  expect(compared).toBe(8);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);

it('round-trips through the asf demuxer and the wma decoder like Native',async()=>{
 const {root,ffmpeg}=await setup('edgeffmpeg-wmaenc-trip-');let compared=0;
 try{
  source(root,'in.wav',44100,'stereo',1.5);source(root,'mo.wav',22050,'mono',1.5);
  for(const [input,codec] of [['in.wav','wmav2'],['mo.wav','wmav1'],['in.wav','wmav1'],['mo.wav','wmav2']] as const){
   const out=`trip-${input}-${codec}.wma`,result=await ffmpeg.exec(['-i',`/${input}`,'-c:a',codec,`/${out}`]);
   expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
   // The asf demuxer's stream copy of our file equals Native's stream copy of it.
   await compare(ffmpeg,root,out,['-c','copy','-f','framecrc'],`${out}.crc`);
   // The payloads carried by the asf demuxer, put into a WAV (wmav1/wmav2 in WAVEFORMATEX), decode like Native.
   const handle=readFileSync(join(root,out)),asf=await openAsf({size:BigInt(handle.length),readAt:async(offset,length)=>handle.subarray(Number(offset),Number(offset)+length)},{maxReadBytes:65536,maxHeaderBytes:1<<20,maxPacketBytes:1<<20});
   const stream=asf.header.streams[0]!;
   const payloads:Uint8Array[]=[],reader=asf.packets();
   for(let packet=await reader.next();packet;packet=await reader.next())payloads.push(packet.data);
   const data=Buffer.concat(payloads);
   expect(stream.codec).toBe(codec);expect(payloads.every(payload=>payload.length===stream.blockAlign)).toBe(true);
   writeFileSync(join(root,`${out}.wav`),wmaWav(codec==='wmav1'?0x160:0x161,stream.channels,stream.sampleRate,Number(stream.bitRate),stream.blockAlign,stream.extradata??new Uint8Array(0),data));
   await compare(ffmpeg,root,`${out}.wav`,['-f','f32le'],`${out}.f32`);
   await compare(ffmpeg,root,`${out}.wav`,['-f','framemd5'],`${out}.md5`);
   compared+=3;
  }
  expect(compared).toBe(12);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);

/** A minimal WAV with a WAVEFORMATEX WMA header. */
function wmaWav(tag:number,channels:number,rate:number,bitRate:number,blockAlign:number,extradata:Uint8Array,data:Uint8Array):Uint8Array{
 const fmt=18+extradata.length,out=Buffer.alloc(12+8+fmt+8+data.length);let at=0;
 out.write('RIFF',at);out.writeUInt32LE(out.length-8,4);out.write('WAVE',8);at=12;
 out.write('fmt ',at);out.writeUInt32LE(fmt,at+4);at+=8;
 out.writeUInt16LE(tag,at);out.writeUInt16LE(channels,at+2);out.writeUInt32LE(rate,at+4);out.writeUInt32LE(Math.trunc(bitRate/8),at+8);out.writeUInt16LE(blockAlign,at+12);out.writeUInt16LE(16,at+14);out.writeUInt16LE(extradata.length,at+16);
 out.set(extradata,at+18);at+=fmt;
 out.write('data',at);out.writeUInt32LE(data.length,at+4);out.set(data,at+8);
 return out;
}

it('matches Native output through the CLI launcher',()=>{
 const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-wmaenc-cli-'));
 try{
  source(root,'in.wav',44100,'stereo',1);
  for(const [tail,ext] of [[[],'wma'],[['-c:a','wmav1','-b:a','64k','-bitexact'],'asf'],[['-c:a','wmav2','-f','framecrc'],'crc']] as const){
   const out=`cli.${ext}`,expected=run(['-i',join(root,'in.wav'),...tail,join(root,`native-${out}`)]);expect(expected.status).toBe(0);
   const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y','-i','/in.wav',...tail,`/${out}`],{encoding:'utf8',timeout:120000});
   expect(result.status,result.stderr).toBe(0);expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),out).toBe(true);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);

it('fails like Native for encoder and muxer option errors, without creating the output',async()=>{
 const {root,ffmpeg}=await setup('edgeffmpeg-wmaenc-fail-');
 try{
  source(root,'in.wav',44100,'stereo',0.5);source(root,'hi.wav',96000,'mono',0.2);
  run(['-f','lavfi','-i','aevalsrc=exprs=0.1*sin(440*t)|0.2*sin(220*t)|0.1*sin(110*t):s=44100:d=0.2','-c:a','pcm_s16le','-bitexact',join(root,'three.wav')]);
  const cases:readonly (readonly [string,string[],RegExp])[]=[
   ['in.wav',['-b:a','20k'],/bitrate too low: got 20000, need 24000 or higher/],['in.wav',['-b:a','0'],/bitrate too low: got 0/],
   ['hi.wav',[],/sample rate is too high: 96000 > 48kHz/],['three.wav',['-c:a','wmav1'],/too many channels: got 3, need 2 or fewer/],
   ['in.wav',['-packet_size','50'],/Value 50.000000 for parameter 'packet_size' out of range \[100 - 65536\]/],['in.wav',['-packet_size','abc'],/Error setting option packet_size to value abc/],
   ['in.wav',['-b:a','abc'],/Unable to parse "b" option value "abc"/],
  ];
  for(const [input,args,message] of cases){
   const out=`fail-${args.join('_')}.wma`,expected=run(['-i',join(root,input),...args,join(root,`native-${out}`)]);
   const result=await ffmpeg.exec(['-i',`/${input}`,...args,`/${out}`]);
   expect(result.exitCode,`${out} ${expected.stderr}`).toBe(expected.status);expect(expected.status).not.toBe(0);
   expect(expected.stderr.replace(/\n/g,' ')).toMatch(message);expect(result.diagnostics.map(entry=>entry.message).join(" "),out).toMatch(message);
   // Native has already created (empty) output when the encoder or muxer header fails; EdgeFFmpeg refuses before output.
   expect(existsSync(join(root,out)),out).toBe(false);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);

it('refuses unported inputs, conversions, codecs and muxer variants before any output',async()=>{
 const {root,ffmpeg}=await setup('edgeffmpeg-wmaenc-refuse-');
 try{
  source(root,'in.wav',44100,'stereo',0.3);source(root,'flt.wav',44100,'stereo',0.3,'pcm_f32le');
  run(['-f','lavfi','-i',`aevalsrc=exprs='0.1*sin(440*t)':s=44100:d=0.3`,'-c:a','pcm_s16le','-metadata','title=x',join(root,'tagged.wav')]);
  const cases:readonly (readonly [string[],RegExp])[]=[
   [['-i','/in.wav','-ar','22050','/o1.wma'],/-ar/],[['-i','/in.wav','-ac','1','/o2.wma'],/-ac/],[['-i','/in.wav','-af','volume=0.5','/o3.wma'],/filters/],
   [['-i','/flt.wav','/o4.wma'],/pcm_f32le input is not implemented/],[['-i','/in.wav','-c:a','copy','/o5.wma'],/Stream copy/],
   [['-i','/in.wav','-c:a','pcm_s16le','/o6.wma'],/wmav1 and wmav2 encoders only/],[['-i','/in.wav','-f','asf_stream','/o7.asf'],/asf_stream/],
   [['-i','/in.wav','-metadata','title=x','/o8.wma'],/-metadata/],[['-i','/tagged.wav','/o9.wma'],/map_metadata -1/],
   [['-i','/in.wav','-c:a','wmav2','/o10.wav'],/WMA output for/],[['-i','/in.wav','-t','0.1','/o11.wma'],/-t/],
   [['-i','/in.wav','-c:a','wmav2','-f','framecrc','-packet_size','200','/o12.crc'],/asf muxer option/],
  ];
  for(const [argv,message] of cases){
   const result=await ffmpeg.exec(argv);expect(result.exitCode,argv.join(' ')).not.toBe(0);expect(JSON.stringify(result.diagnostics),argv.join(' ')).toMatch(message);
   expect(existsSync(join(root,argv.at(-1)!.slice(1))),argv.join(' ')).toBe(false);
  }
  // The tagged input is accepted without its metadata, like Native with -map_metadata -1.
  await compare(ffmpeg,root,'tagged.wav',['-map_metadata','-1'],'tagged.wma');
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
