import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {loadH264Mp4Corpus,verifyH264Reference} from '../helpers/h264-mp4-corpus.js';

// MOV-family muxers (mov, ipod, 3gp, 3g2, psp) on the MP4 stream-copy path: whole-file bytes (md5) and
// Native framemd5 of the output against the pinned Native reference, for every pinned MP4 corpus input,
// Native-generated H.264/MPEG-4/AAC/MJPEG inputs, extension selection, demuxer aliases and refusals.
const native=resolve('.build/reference/ffmpeg');
const md5=(data:Uint8Array)=>createHash('md5').update(data).digest('hex');
const MODES=[['mov','mov'],['ipod','m4a'],['3gp','3gp'],['3g2','3g2'],['psp','psp']] as const;
function verifyReference(){const reference=pinnedReference();expect(createHash('sha256').update(readFileSync(native)).digest('hex')).toBe(reference.ffmpeg);}
function corpus():{id:string;data:Buffer}[]{
 const mp4=(JSON.parse(readFileSync('compat/behavior-specs/mp4-demux/inputs.json','utf8')) as {id:string;input:string}[]).map(row=>({id:row.id,data:Buffer.from(row.input,'base64')}));
 verifyH264Reference();const h264=loadH264Mp4Corpus().inputs.map(row=>({id:'h264-'+row.id,data:Buffer.from(row.data,'base64')}));
 return [...mp4,...h264];
}
const runNative=(args:readonly string[])=>spawnSync(native,['-hide_banner','-v','error',...args],{encoding:'utf8',timeout:30000,maxBuffer:64*1024*1024});
function framemd5(file:string){const result=spawnSync(native,['-v','error','-i',file,'-map','0','-c','copy','-f','framemd5','-'],{encoding:'utf8',timeout:30000,maxBuffer:64*1024*1024});expect(result.status,result.stderr).toBe(0);return result.stdout;}
/** Native-generated inputs beyond the pinned corpora (deterministic with the pinned reference and -bitexact). */
function generate(root:string){
 const make=(name:string,args:readonly string[])=>{const r=runNative([...args,'-fflags','+bitexact','-flags','+bitexact','-y',join(root,name)]);expect(r.status,name+r.stderr).toBe(0);};
 make('x-stereo.mp4',['-f','lavfi','-i','testsrc=s=48x32:r=25:d=0.6','-f','lavfi','-i','sine=r=48000:f=440:d=0.6','-ac','2','-c:v','mpeg4','-c:a','aac']);
 make('x-lang.mp4',['-f','lavfi','-i','testsrc=s=32x32:r=10:d=0.5','-f','lavfi','-i','sine=r=22050:d=0.5','-f','lavfi','-i','sine=r=22050:f=880:d=0.5','-map','0','-map','1','-map','2','-c:v','mpeg4','-c:a','aac','-metadata:s:a:0','language=eng','-metadata:s:a:1','language=jpn']);
 make('x-monopair.mp4',['-f','lavfi','-i','sine=r=22050:d=0.5','-f','lavfi','-i','sine=r=22050:f=880:d=0.5','-map','0','-map','1','-c:a','aac','-metadata:s:a','language=fra']);
 make('x-handler.mp4',['-f','lavfi','-i','testsrc=s=32x32:r=10:d=0.5','-c:v','mpeg4','-metadata:s:v','handler_name=EdgeHandler']);
 make('x-mjpeg.mov',['-f','lavfi','-i','testsrc=s=32x32:r=10:d=0.5','-c:v','mjpeg']);
 make('x-aac96k.mp4',['-f','lavfi','-i','sine=r=96000:d=0.3','-c:a','aac']);
 writeFileSync(join(root,'h264.mp4'),corpus().find(row=>row.id==='h264-moving-main-cabac-spatial-none')!.data);
 const mux=runNative(['-i',join(root,'h264.mp4'),'-i',join(root,'x-stereo.mp4'),'-map','0:v','-map','1:a','-c','copy','-fflags','+bitexact','-y',join(root,'x-h264aac.mp4')]);expect(mux.status,mux.stderr).toBe(0);
 make('x-title.mp4',['-f','lavfi','-i','testsrc=s=32x32:r=10:d=0.5','-c:v','mpeg4','-metadata','title=Title']);
 make('x-ctime.mp4',['-f','lavfi','-i','testsrc=s=32x32:r=10:d=0.5','-c:v','mpeg4','-metadata','creation_time=2020-01-01T00:00:00Z']);
 make('x-sar.mp4',['-f','lavfi','-i','testsrc=s=32x32:r=10:d=0.5','-c:v','mpeg4','-aspect','2:1']);
 make('x-ts1000.mp4',['-f','lavfi','-i','testsrc=s=32x32:r=10:d=0.5','-c:v','mpeg4','-video_track_timescale','1000']);
}
async function edge(root:string,args:readonly string[]){
 const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
 const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:60000}});
 return ffmpeg.exec([...args]);
}
/** Byte-exact output (md5) and identical Native framemd5 for one command, or the same refusal. */
async function compare(root:string,input:string,options:readonly string[],output:string,expectRefusal?:{exitCode:number;message:string}){
 const nativeOut=join(root,'native-'+output),edgeOut=join(root,'edge-'+output);
 for(const file of [nativeOut,edgeOut])rmSync(file,{force:true});
 const n=runNative(['-i',join(root,input),...options,'-y',nativeOut]),e=await edge(root,['-i','/'+input,...options,'-y','/edge-'+output]);
 if(expectRefusal){
  expect(n.status,input+' '+options.join(' ')).toBe(expectRefusal.exitCode);expect(n.stderr).toContain(expectRefusal.message);
  expect(e.exitCode,input+' '+options.join(' ')).toBe(expectRefusal.exitCode);expect(e.diagnostics.map(d=>d.message)).toEqual([expectRefusal.message]);
  expect(existsSync(edgeOut)).toBe(false);return 'refused';
 }
 expect(n.status,n.stderr).toBe(0);expect(e.exitCode,input+' '+options.join(' ')+JSON.stringify(e.diagnostics)).toBe(0);
 const a=readFileSync(nativeOut),b=readFileSync(edgeOut);expect(md5(b),input+' '+options.join(' ')).toBe(md5(a));expect(b.equals(a)).toBe(true);
 expect(framemd5(edgeOut)).toBe(framemd5(nativeOut));return 'same';
}

for(const [mode,extension] of MODES)it(`matches Native ${mode} bytes and framemd5 for every pinned MP4 corpus input, bitexact and not`,async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mov-variant-'));let same=0,refused=0;
 try{
  for(const row of corpus()){writeFileSync(join(root,row.id+'.mp4'),row.data);
   for(const flags of [['-fflags','+bitexact'],[]] as const){
    // PSP needs exactly one video and one audio stream: Native refuses every other corpus input with EINVAL.
    const psp=mode==='psp'&&(()=>{const probe=spawnSync('.build/reference/ffprobe',['-v','error','-show_entries','stream=codec_type','-of','csv=p=0',join(root,row.id+'.mp4')],{encoding:'utf8'}).stdout.trim().split('\n');const video=probe.filter(t=>t==='video').length,audio=probe.filter(t=>t==='audio').length;return !(video>=1&&audio>=1);})();
    const result=await compare(root,row.id+'.mp4',['-c','copy',...flags,'-f',mode],row.id+'.'+extension,psp?{exitCode:234,message:'PSP mode need one video and one audio stream'}:undefined);
    if(result==='same')same++;else refused++;
   }
  }
  expect(same+refused).toBe(222);if(mode==='psp'){expect(same).toBe(16);expect(refused).toBe(206);}else expect(same).toBe(222);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('matches Native for generated H.264+AAC, stereo/96 kHz AAC, languages, mono pairs, handler names and MJPEG in every mode',async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mov-generated-'));const results:string[]=[];
 try{
  generate(root);
  const mjpegTag={exitCode:234,message:'Could not find tag for codec mjpeg in stream #0, codec not currently supported in container'},pspCount={exitCode:234,message:'PSP mode need one video and one audio stream'};
  for(const [mode,extension] of MODES)for(const flags of [['-fflags','+bitexact'],['-bitexact'],[]] as const)for(const input of ['x-stereo.mp4','x-lang.mp4','x-monopair.mp4','x-handler.mp4','x-h264aac.mp4','x-aac96k.mp4','x-mjpeg.mov']){
   const pair=['x-stereo.mp4','x-lang.mp4','x-h264aac.mp4'].includes(input);
   if(mode==='mov'&&input==='x-aac96k.mp4')continue;// SoundDescription v2: refused below
   const refusal=input==='x-mjpeg.mov'&&['ipod','3gp','3g2'].includes(mode)?mjpegTag:mode==='psp'&&!pair?pspCount:undefined;
   results.push(mode+':'+input+':'+await compare(root,input,['-c','copy',...flags,'-f',mode],input.replace(/\.\w+$/,'')+'.'+extension,refusal));
  }
  expect(results.filter(r=>r.endsWith(':same'))).toHaveLength(81);
  expect(results.filter(r=>r.endsWith(':refused'))).toHaveLength(21);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('selects the MOV-family muxer by output extension like av_guess_format and accepts m4a/3gp/3g2 demuxer aliases',async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mov-extension-'));
 try{
  generate(root);
  for(const extension of ['mov','m4a','m4v','m4b','3gp','3g2','psp'])expect(await compare(root,'x-stereo.mp4',['-c','copy','-fflags','+bitexact'],'stereo.'+extension)).toBe('same');
  // ".mp4" still selects the mp4 muxer (registered before psp), i.e. the existing packet-level MP4 path.
  const mp4=await edge(root,['-i','/x-stereo.mp4','-c','copy','-y','/stereo.mp4']);expect(mp4.exitCode).toBe(0);expect(readFileSync(join(root,'stereo.mp4')).subarray(4,12).toString('latin1')).toBe('ftypisom');
  for(const [mode,extension] of [['3gp','3gp'],['3g2','3g2'],['ipod','m4a']] as const){
   const made=runNative(['-i',join(root,'x-stereo.mp4'),'-c','copy','-fflags','+bitexact','-f',mode,'-y',join(root,'alias.'+extension)]);expect(made.status).toBe(0);
   const demuxer=mode==='ipod'?'m4a':mode;
   const n=runNative(['-f',demuxer,'-i',join(root,'alias.'+extension),'-c','copy','-fflags','+bitexact','-f','mov','-y',join(root,'alias-native.mov')]),e=await edge(root,['-f',demuxer,'-i','/alias.'+extension,'-c','copy','-fflags','+bitexact','-f','mov','-y','/alias-edge.mov']);
   expect(n.status).toBe(0);expect(e.exitCode,JSON.stringify(e.diagnostics)).toBe(0);expect(md5(readFileSync(join(root,'alias-edge.mov')))).toBe(md5(readFileSync(join(root,'alias-native.mov'))));
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('refuses unported source properties and codec variants before opening any output',async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mov-refusal-'));
 try{
  generate(root);
  const cases:[string,string,string][]=[
   ['x-title.mp4','mov','MOV-family copy of source iTunes metadata is not implemented'],
   ['x-ctime.mp4','3gp','MOV-family copy of source creation_time metadata is not implemented'],
   ['x-sar.mp4','ipod','MOV-family copy with differing track and sample entry dimensions is not implemented'],
   ['x-ts1000.mp4','mov','MOV-family copy of a video timescale below 10000 is not implemented'],
   ['x-aac96k.mp4','mov','MOV SoundDescription version 2 is not implemented'],
  ];
  for(const [input,mode,message] of cases){
   expect(runNative(['-i',join(root,input),'-c','copy','-f',mode,'-y',join(root,'native.out')]).status,input).toBe(0);
   const result=await edge(root,['-i','/'+input,'-c','copy','-f',mode,'-y','/edge.out']);
   expect(result.exitCode,input).toBe(1);expect(result.diagnostics.map(d=>d.message)).toEqual([message]);expect(existsSync(join(root,'edge.out'))).toBe(false);
  }
  const movflags=await edge(root,['-i','/x-stereo.mp4','-c','copy','-movflags','+faststart','-f','mov','-y','/edge.out']);expect(movflags.exitCode).toBe(1);expect(movflags.diagnostics[0]!.message).toBe('-movflags without fragmentation (faststart, rtphint, metadata and colour flags) is not implemented');
  const encode=await edge(root,['-i','/x-stereo.mp4','-c:v','copy','-c:a','aac','-f','3gp','-y','/edge.out']);expect(encode.exitCode).toBe(1);expect(encode.diagnostics[0]!.message).toBe('MP4 encoding is not implemented; selected streams require copy');
  expect(readdirSync(root).filter(name=>name.startsWith('edge'))).toEqual([]);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

/** Container boxes along `path` ('type' or 'type#n'), each with its file offset; stsd/mp4v children follow their fixed prefixes. */
function boxPath(data:Buffer,path:readonly string[]):{start:number;size:number}[]{
 const out:{start:number;size:number}[]=[];let start=0,end=data.length;
 for(const step of path){const [type,nth]=step.split('#');let k=Number(nth??0),found:{start:number;size:number}|undefined;
  for(let at=start;at<end&&!found;){const size=data.readUInt32BE(at);if(data.toString('latin1',at+4,at+8)===type&&k--===0)found={start:at,size};at+=size;}
  expect(found,step).toBeDefined();out.push(found!);start=found!.start+(type==='stsd'?16:type==='mp4v'?86:8);end=found!.start+found!.size;}
 return out;
}
/** Replaces `length` bytes at `offset` and grows every enclosing box on `path` (moov follows mdat, so chunk offsets stay valid). */
function splice(data:Buffer,path:readonly {start:number}[],offset:number,length:number,bytes:Buffer):Buffer{
 expect(data.indexOf('moov')).toBeGreaterThan(data.indexOf('mdat'));const out=Buffer.concat([data.subarray(0,offset),bytes,data.subarray(offset+length)]),grow=bytes.length-length;
 for(const box of path)out.writeUInt32BE(out.readUInt32BE(box.start)+grow,box.start);return out;
}
const sdtpBox=(entries:readonly number[])=>{const b=Buffer.alloc(12+entries.length);b.writeUInt32BE(b.length,0);b.write('sdtp',4,'latin1');Buffer.from(entries).copy(b,12);return b;};
function withSdtp(data:Buffer,trak:number,entries:readonly number[]){const path=boxPath(data,['moov','trak#'+trak,'mdia','minf','stbl']),stbl=path.at(-1)!;return splice(data,path,stbl.start+stbl.size,0,sdtpBox(entries));}
/** Rewrites the esds visual_object (89 13: video ID, no video_signal_type) to carry a BT.709 colour description. */
function withMpeg4Colour(data:Buffer){
 const path=boxPath(data,['moov','trak#0','mdia','minf','stbl','stsd','mp4v','esds']),esds=path.at(-1)!,at=data.indexOf(Buffer.from([0,0,1,0xb5,0x89,0x13]),esds.start);expect(at).toBeGreaterThan(esds.start);expect(at).toBeLessThan(esds.start+esds.size);
 const out=splice(data,path,at+4,2,Buffer.from([0x89,0x1d,0x40,0x40,0x40,0x5f]));
 // ES (tag 3), DecoderConfig (4) and DecoderSpecificInfo (5) descriptors use movenc.c's four-byte sizes.
 for(const [tag,offset] of [[3,12],[4,20],[5,38]] as const){const p=esds.start+offset;expect([out[p],out[p+1],out[p+2],out[p+3]]).toEqual([tag,0x80,0x80,0x80]);out[p+4]!+=4;expect(out[p+4]!).toBeLessThan(0x80);}
 return out;
}
const count=(data:Buffer,fourcc:string)=>{let n=0;for(let at=data.indexOf(fourcc);at>=0;at=data.indexOf(fourcc,at+1))n++;return n;};

it('writes sdtp for disposable source samples like mov.c + movenc.c in every mode',async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mov-sdtp-'));const results:string[]=[];
 try{
  generate(root);const base=readFileSync(join(root,'x-stereo.mp4'));
  const inputs:[string,Buffer,number][]=[
   // 15 video samples: odd samples disposable (sample_is_depended_on = 2).
   ['s-odd.mp4',withSdtp(base,0,Array.from({length:15},(_,i)=>i%2?0x08:0x00)),1],
   // A shorter sdtp: samples past its entries carry no flag.
   ['s-short.mp4',withSdtp(base,0,[0x00,0x18,0x08,0x24,0x08]),1],
   // sample_is_depended_on 1 and 3 are not disposable: no sdtp is written.
   ['s-none.mp4',withSdtp(base,0,Array.from({length:15},(_,i)=>i%2?0x04:0x0c)),0],
   // Audio packets become disposable too, but movenc.c writes sdtp for video only.
   ['s-audio.mp4',withSdtp(base,1,Array.from({length:30},()=>0x08)),0],
  ];
  for(const [name,data,boxes] of inputs){writeFileSync(join(root,name),data);
   for(const [mode,extension] of MODES)for(const flags of [['-fflags','+bitexact'],[]] as const){
    results.push(mode+':'+name+':'+await compare(root,name,['-c','copy',...flags,'-f',mode],name.replace(/\.\w+$/,'')+'.'+extension));
    expect(count(readFileSync(join(root,'edge-'+name.replace(/\.\w+$/,'')+'.'+extension)),'sdtp'),mode+' '+name).toBe(boxes);
   }
  }
  expect(results.filter(r=>r.endsWith(':same'))).toHaveLength(40);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('refuses an MPEG-4 VOS colour description in mov (Native writes colr) and matches Native where colr is not written',async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mov-colr-'));
 try{
  generate(root);writeFileSync(join(root,'col.mp4'),withMpeg4Colour(readFileSync(join(root,'x-stereo.mp4'))));
  const probe=spawnSync('.build/reference/ffprobe',['-v','error','-select_streams','v','-show_entries','stream=color_primaries,color_transfer,color_space','-of','csv=p=0',join(root,'col.mp4')],{encoding:'utf8'});expect(probe.stdout.trim()).toBe('bt709,bt709,bt709');
  const n=runNative(['-i',join(root,'col.mp4'),'-c','copy','-fflags','+bitexact','-y',join(root,'native.mov')]);expect(n.status,n.stderr).toBe(0);expect(count(readFileSync(join(root,'native.mov')),'colr')).toBe(1);
  const e=await edge(root,['-i','/col.mp4','-c','copy','-fflags','+bitexact','-y','/edge.mov']);
  expect(e.exitCode).toBe(1);expect(e.diagnostics.map(d=>d.message)).toEqual(['MOV-family copy of MPEG-4 colour description is not implemented']);expect(existsSync(join(root,'edge.mov'))).toBe(false);
  for(const [mode,extension] of MODES.filter(([mode])=>mode!=='mov'))expect(await compare(root,'col.mp4',['-c','copy','-fflags','+bitexact','-f',mode],'col.'+extension),mode).toBe('same');
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('keeps the Pascal length byte of QuickTime handler names of 128 bytes or more like the pinned signed-char mov.c',async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mov-handler-'));const results:string[]=[];
 try{
  for(const length of [100,127,128,130,200]){
   const name='h'+length+'.mov',r=runNative(['-f','lavfi','-i','testsrc=s=32x32:r=10:d=0.5','-c:v','mpeg4','-metadata:s:v','handler_name='+'H'.repeat(length),'-fflags','+bitexact','-flags','+bitexact','-y',join(root,name)]);expect(r.status,r.stderr).toBe(0);
   for(const [mode,extension] of MODES.filter(([mode])=>mode!=='psp'))results.push(await compare(root,name,['-c','copy','-fflags','+bitexact','-f',mode],'h'+length+'.'+extension));
  }
  expect(results.filter(r=>r==='same')).toHaveLength(20);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
