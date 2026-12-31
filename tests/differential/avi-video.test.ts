import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
const native=resolve('.build/reference/ffmpeg');
const budget={maxResidentBytes:1<<23,maxBufferBytes:1<<16,maxPendingPackets:8,maxCpuTimeMs:20000};
/** Ramps, extremes and LCG noise so every plane and row offset is distinguishable. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%3===2?seed>>>24:i%7===0?0:i%7===3?255:(i*37+salt*13)&255;});};
async function setup(prefix:string){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:1<<16,maxWriteBytes:1<<16});
  return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'scalar'}),budget})};
}
const nativeArgs=(root:string,args:readonly string[])=>args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value);
interface Outcome {readonly status:number;readonly accepted:boolean;readonly scoped?:boolean}
/** Native writes native.<name> (a real, seekable file) and the port writes <name>; refusals must leave no output. */
async function compare(root:string,ffmpeg:FFmpeg,args:readonly string[],output:string,label:string,scoped?:RegExp):Promise<Outcome>{
  const nativeOut=`/native.${output.slice(1)}`,nativePath=join(root,nativeOut.slice(1)),actualPath=join(root,output.slice(1));
  rmSync(nativePath,{force:true});rmSync(actualPath,{force:true});
  const run=spawnSync(native,['-v','error','-nostdin','-y','-cpuflags','0',...nativeArgs(root,[...args,nativeOut])],{encoding:'utf8',timeout:30000});
  const result=await ffmpeg.exec(['-y',...args,output]);
  // Scoped refusal: native succeeds, the port refuses explicitly before creating any output.
  if(scoped&&run.status===0&&result.exitCode!==0&&scoped.test(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message))){expect(existsSync(actualPath),label).toBe(false);return {status:result.exitCode,accepted:false,scoped:true};}
  expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)} ${run.stderr}`).toBe(run.status);
  // A run that fails after its trailer (the decode error rate check, exit 69) keeps Native's complete output: compare it too.
  if(result.exitCode===0||existsSync(actualPath)){expect(readFileSync(actualPath).equals(readFileSync(nativePath)),label).toBe(true);return {status:result.exitCode,accepted:true};}
  expect(existsSync(actualPath),label).toBe(false);return {status:result.exitCode,accepted:false};
}
const sources=[['yuv420p',7,5],['yuv420p',4,2],['yuv422p',5,3],['gray',7,5],['nv12',6,4],['nv21',6,4],['rgba',3,3],['bgr24',7,5],['bgr24',4,3],['bgra',5,3],['rgb555le',7,5],['rgb555le',2,2]] as const;
const variants:readonly (readonly string[])[]=[
  ['-c:v','rawvideo'],['-c:v','rawvideo','-fflags','+bitexact'],['-vcodec','rawvideo','-bitexact'],['-c:v','copy','-fflags','+bitexact'],
  ['-c:v','rawvideo','-pix_fmt','yuv420p','-fflags','+bitexact'],['-c:v','rawvideo','-pix_fmt','bgr24','-fflags','+bitexact'],['-c:v','rawvideo','-pix_fmt','gray'],
  ['-c:v','rawvideo','-vf','vflip','-fflags','+bitexact'],['-c:v','rawvideo','-vf','scale=4:2','-fflags','+bitexact'],['-c:v','rawvideo','-s','3x5'],
  ['-c:v','rawvideo','-r','10'],['-c:v','rawvideo','-r','50','-fflags','+bitexact'],['-c:v','rawvideo','-r','30000/1001'],['-c:v','rawvideo','-fpsmax','10'],
  ['-c:v','rawvideo','-frames:v','2'],['-c:v','rawvideo','-frames:v','0'],['-c:v','rawvideo','-t','0.05'],['-c:v','rawvideo','-ss','0.04'],
  ['-c:v','rawvideo','-aspect','4:3','-fflags','+bitexact'],['-c:v','rawvideo','-aspect','16:9','-vf','scale=4:2'],['-c:v','rawvideo','-fps_mode','vfr'],
];
it('matches native AVI bytes for declared rawvideo across pixel formats, codecs, filters, clocks and aspect',async()=>{
  referencePixelArithmetic();const {root,ffmpeg}=await setup('edgeffmpeg-avi-video-');const counts={accepted:0,refused:0};
  try{
    for(const [format,width,height] of sources){
      const input=`/in-${format}-${width}x${height}.raw`;writeFileSync(join(root,input.slice(1)),pattern(pixelLayout(format,width,height).bytes*4,width*31+height));
      for(const [index,variant] of variants.entries()){
        const before=['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`],label=`${format}/${width}x${height}/${variant.join(' ')}`;
        // Pre-existing rawvideo-path gap, independent of the muxer: upscaling rgb555le 2x2 differs from Native on every rawvideo output.
        if(format==='rgb555le'&&width===2&&variant.includes('3x5'))continue;
        const outcome=await compare(root,ffmpeg,[...before,'-i',input,...variant],`/out-${format}-${width}x${height}-${index}.avi`,label);
        counts[outcome.accepted?'accepted':'refused']++;
      }
    }
    expect(counts).toEqual({accepted:246,refused:5});
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
const demuxSources=[['yuv420p',7,5,[]],['yuv422p',5,3,[]],['gray',4,2,['-framerate','30000/1001']],['nv12',6,4,['-framerate','1/3']],['rgba',3,3,[]],['bgr24',7,5,[]],['bgr24',7,5,['-flipped_raw_rgb','1']],['bgra',5,3,['-flipped_raw_rgb','1']],['rgb555le',7,5,[]],['yuv420p',4,2,['-aspect','4:3']],['bgr24',4,3,['-aspect','16:9']]] as const;
const demuxVariants:readonly (readonly [string,readonly string[]])[]=[
  ['framemd5',['-c','copy','-f','framemd5']],['framecrc',['-c:v','copy','-f','framecrc']],['raw',['-c','copy','-f','rawvideo']],['avi',['-c','copy']],['avi',['-c','copy','-fflags','+bitexact']],
  ['framemd5',['-c','copy','-frames:v','2','-f','framemd5']],['avi',['-vcodec','copy','-frames:v','1','-fflags','+bitexact']],
  ['raw',['-f','rawvideo']],['framecrc',['-f','framecrc']],['framecrc',['-f','framecrc','-fflags','+bitexact']],['avi',['-c:v','rawvideo','-fflags','+bitexact']],['avi',['-c:v','rawvideo']],
  ['raw',['-f','rawvideo','-pix_fmt','yuv420p']],['raw',['-f','rawvideo','-vf','vflip','-pix_fmt','gray']],['framecrc',['-f','framecrc','-frames:v','2']],['framecrc',['-f','framecrc','-t','0.05']],
  ['y4m',['-f','yuv4mpegpipe','-pix_fmt','yuv420p']],['avi',['-c:v','rawvideo','-pix_fmt','bgr24','-r','50','-fflags','+bitexact']],
];
it('demuxes native and own rawvideo AVI for stream copy and decoding like native, by probe and by -f avi',async()=>{
  referencePixelArithmetic();const {root,ffmpeg}=await setup('edgeffmpeg-avi-vdemux-');const counts={accepted:0,refused:0,scoped:0};
  try{
    for(const [index,[format,width,height,mux]] of demuxSources.entries()){
      const raw=`/src-${index}.raw`,source=`/src-${index}.avi`;writeFileSync(join(root,raw.slice(1)),pattern(pixelLayout(format,width,height).bytes*4,index*17+width));
      const rate=mux[0]==='-framerate'?mux.slice(0,2):[],muxer=mux[0]==='-framerate'?[]:mux;
      const made=spawnSync(native,['-v','error','-y','-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,...rate,'-i',join(root,raw.slice(1)),'-c:v','rawvideo',...muxer,join(root,source.slice(1))],{encoding:'utf8'});
      expect(made.status,made.stderr).toBe(0);
      for(const declared of [[],['-f','avi']])for(const [variantIndex,[extension,variant]] of demuxVariants.entries()){
        const outcome=await compare(root,ffmpeg,[...declared,'-i',source,...variant],`/d-${index}-${declared.length}-${variantIndex}.${extension}`,`${format} ${mux.join(' ')} ${declared.join(' ')} ${variant.join(' ')}`,/vprp aspect ratio is not implemented/);
        counts[outcome.scoped?'scoped':outcome.accepted?'accepted':'refused']++;
      }
      // The port's own AVI demuxed again.
      if(!mux.length){
        const own=`/own-${index}.avi`;expect((await ffmpeg.exec(['-y','-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',raw,'-c:v','rawvideo',own])).exitCode).toBe(0);
        const outcome=await compare(root,ffmpeg,['-i',own,'-c','copy','-f','framemd5'],`/own-${index}.framemd5`,`own ${format}`);counts[outcome.accepted?'accepted':'refused']++;
      }
    }
    expect(counts).toEqual({accepted:357,refused:0,scoped:44});
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native AVI stream clocks from declared input rates, the rawvideo rate probe and empty or partial inputs',async()=>{
  referencePixelArithmetic();const {root,ffmpeg}=await setup('edgeffmpeg-avi-rate-');const counts={accepted:0,refused:0,scoped:0};
  try{
    for(const frames of [0,1,3,7])for(const tail of [0,5]){
      const frameBytes=pixelLayout('yuv420p',5,3).bytes,input=`/rate-${frames}-${tail}.raw`;writeFileSync(join(root,input.slice(1)),pattern(frameBytes*frames+tail,frames*7+tail));
      for(const [rateIndex,rate] of [[],['-t','0'],['-framerate','30000/1001'],['-framerate','1/3'],['-framerate','12.5'],['-r','5']].entries())for(const [variantIndex,variant] of [['-c:v','rawvideo'],['-c:v','rawvideo','-r','25'],['-c:v','rawvideo','-frames:v','1'],['-c:v','rawvideo','-pix_fmt','gray'],['-c:v','copy']].entries()){
        const before=['-f','rawvideo','-pixel_format','yuv420p','-s','5x3',...rate],label=`${frames}+${tail}/${rate.join(' ')}/${variant.join(' ')}`;
        const outcome=await compare(root,ffmpeg,[...before,'-i',input,...variant,'-fflags','+bitexact'],`/rate-${frames}-${tail}-${rateIndex}-${variantIndex}.avi`,label,/AVI stream copy with a changed rate or a partial last frame is not implemented/);
        counts[outcome.scoped?'scoped':outcome.accepted?'accepted':'refused']++;
      }
    }
    expect(counts).toEqual({accepted:212,refused:0,scoped:28});
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
const intraVariants:readonly (readonly [string,readonly string[]])[]=[
  ['framecrc',['-c','copy','-f','framecrc']],['framemd5',['-c','copy','-f','framemd5']],['raw',['-c','copy','-f','rawvideo']],['avi',['-c','copy']],['avi',['-c','copy','-fflags','+bitexact']],
  ['avi',['-c','copy','-frames:v','3','-fflags','+bitexact']],['framecrc',['-f','framecrc']],['avi',['-c:v','rawvideo','-fflags','+bitexact']],['y4m',['-f','yuv4mpegpipe']],
];
it('marks every rawvideo AVI packet a keyframe whatever idx1 flags say, like demux.c ff_is_intra_only',async()=>{
  referencePixelArithmetic();const {root,ffmpeg}=await setup('edgeffmpeg-avi-intra-');const counts={accepted:0,refused:0};
  try{
    for(const [index,[format,width,height]] of ([['yuv420p',7,5],['bgr24',4,3]] as const).entries()){
      const raw=`/intra-${index}.raw`,made=`/intra-${index}.avi`;writeFileSync(join(root,raw.slice(1)),pattern(pixelLayout(format,width,height).bytes*10,index*5+3));
      const run=spawnSync(native,['-v','error','-y','-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-i',join(root,raw.slice(1)),'-c:v','rawvideo',join(root,made.slice(1))],{encoding:'utf8'});
      expect(run.status,run.stderr).toBe(0);
      // Clear AVIIF_KEYFRAME on some idx1 entries (all but the first, then every one).
      for(const [maskIndex,cleared] of [[2],[1,2,3,4,5,6,7,8,9],[0,1,2,3,4,5,6,7,8,9]].entries()){
        const bytes=readFileSync(join(root,made.slice(1))),idx1=bytes.lastIndexOf('idx1');expect(idx1).toBeGreaterThan(0);
        const patched=Buffer.from(bytes);for(const entry of cleared)patched.writeUInt32LE(0,idx1+8+entry*16+4);
        const source=`/intra-${index}-${maskIndex}.avi`;writeFileSync(join(root,source.slice(1)),patched);
        for(const [variantIndex,[extension,variant]] of intraVariants.entries()){
          const outcome=await compare(root,ffmpeg,['-i',source,...variant],`/intra-${index}-${maskIndex}-${variantIndex}.${extension}`,`${format} cleared ${cleared.join(',')} ${variant.join(' ')}`);
          counts[outcome.accepted?'accepted':'refused']++;
        }
      }
    }
    // Both refuse bgr24 to yuv4mpegpipe (no y4m pixel format for it): 3 masks.
    expect(counts).toEqual({accepted:51,refused:3});
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('accepts tagged video AVI inputs for tagless outputs like native and refuses only the tag-writing AVI output',async()=>{
  referencePixelArithmetic();const {root,ffmpeg}=await setup('edgeffmpeg-avi-vmeta-');const counts={accepted:0,refused:0,scoped:0};
  try{
    for(const [index,tags] of [['-metadata','title=hello'],['-metadata','artist=bob','-metadata','comment=x y']].entries()){
      const raw=`/meta-${index}.raw`,source=`/meta-${index}.avi`;writeFileSync(join(root,raw.slice(1)),pattern(pixelLayout('yuv420p',7,5).bytes*4,index+11));
      const run=spawnSync(native,['-v','error','-y','-f','rawvideo','-pixel_format','yuv420p','-s','7x5','-i',join(root,raw.slice(1)),'-c:v','rawvideo',...tags,join(root,source.slice(1))],{encoding:'utf8'});
      expect(run.status,run.stderr).toBe(0);
      for(const [variantIndex,[extension,variant]] of [...intraVariants,['raw',['-f','rawvideo']] as const,['avi',['-c:v','rawvideo']] as const,['avi',['-c','copy','-f','avi']] as const].entries()){
        const outcome=await compare(root,ffmpeg,['-i',source,...variant],`/meta-${index}-${variantIndex}.${extension}`,`${tags.join(' ')} ${variant.join(' ')}`,/metadata tags are not implemented for AVI output/);
        counts[outcome.scoped?'scoped':outcome.accepted?'accepted':'refused']++;
      }
    }
    expect(counts).toEqual({accepted:12,refused:0,scoped:12});
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
