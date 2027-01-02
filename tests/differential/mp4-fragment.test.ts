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

// Fragmented mp4/mov output (-movflags frag_keyframe/empty_moov/default_base_moof/omit_tfhd_offset/separate_moof/
// frag_every_frame/skip_trailer, -frag_duration, -min_frag_duration, -frag_size, -fragment_index) and the ismv muxer on
// the MP4 stream-copy path: whole-file bytes (md5) and Native framemd5 against the pinned Native reference.
const native=resolve('.build/reference/ffmpeg');
const md5=(data:Uint8Array)=>createHash('md5').update(data).digest('hex');
function verifyReference(){const reference=pinnedReference();expect(createHash('sha256').update(readFileSync(native)).digest('hex')).toBe(reference.ffmpeg);}
function corpus():{id:string;data:Buffer}[]{
 const mp4=(JSON.parse(readFileSync('compat/behavior-specs/mp4-demux/inputs.json','utf8')) as {id:string;input:string}[]).map(row=>({id:row.id,data:Buffer.from(row.input,'base64')}));
 verifyH264Reference();const h264=loadH264Mp4Corpus().inputs.map(row=>({id:'h264-'+row.id,data:Buffer.from(row.data,'base64')}));
 return [...mp4,...h264];
}
const runNative=(args:readonly string[])=>spawnSync(native,['-hide_banner','-v','error',...args],{encoding:'utf8',timeout:60000,maxBuffer:64*1024*1024});
function framemd5(file:string){const result=spawnSync(native,['-v','error','-i',file,'-map','0','-c','copy','-f','framemd5','-'],{encoding:'utf8',timeout:60000,maxBuffer:64*1024*1024});expect(result.status,result.stderr).toBe(0);return result.stdout;}
/** Native-generated inputs (deterministic with the pinned reference and -bitexact). */
function generate(root:string){
 const make=(name:string,args:readonly string[])=>{const r=runNative([...args,'-fflags','+bitexact','-flags','+bitexact','-y',join(root,name)]);expect(r.status,name+r.stderr).toBe(0);};
 // MPEG-4 Part 2 with 6-frame GOPs (several keyframes) and stereo AAC: video+audio interleaved fragments.
 make('av.mp4',['-f','lavfi','-i','testsrc=s=48x32:r=25:d=1.2','-f','lavfi','-i','sine=r=48000:f=440:d=1.2','-ac','2','-c:v','mpeg4','-g','6','-c:a','aac']);
 // B-frames: composition offsets in trun.
 make('vb.mp4',['-f','lavfi','-i','testsrc=s=48x32:r=25:d=1.2','-c:v','mpeg4','-g','6','-bf','2']);
 // Audio only, 44.1 kHz (10 MHz ismv clocks round every packet).
 make('a.mp4',['-f','lavfi','-i','sine=r=44100:f=440:d=1.2','-c:a','aac']);
 // Three streams with languages; a mono AAC pair.
 make('lang.mp4',['-f','lavfi','-i','testsrc=s=32x32:r=10:d=1.5','-f','lavfi','-i','sine=r=22050:d=1.5','-f','lavfi','-i','sine=r=22050:f=880:d=1.5','-map','0','-map','1','-map','2','-c:v','mpeg4','-g','4','-c:a','aac','-metadata:s:a:0','language=eng','-metadata:s:a:1','language=jpn']);
 make('monopair.mp4',['-f','lavfi','-i','sine=r=22050:d=0.5','-f','lavfi','-i','sine=r=22050:f=880:d=0.5','-map','0','-map','1','-c:a','aac','-metadata:s:a','language=fra']);
 // Video much shorter than audio: the interleaver's max_interleave_delta and the trailer flush decide the last fragments.
 make('long.mp4',['-f','lavfi','-i','testsrc=s=32x32:r=10:d=1','-f','lavfi','-i','sine=r=8000:d=12','-c:v','mpeg4','-g','3','-c:a','aac']);
 make('mjpeg.mov',['-f','lavfi','-i','testsrc=s=32x32:r=10:d=0.8','-c:v','mjpeg']);
 writeFileSync(join(root,'h264.mp4'),corpus().find(row=>row.id==='h264-moving-main-cabac-spatial-none')!.data);
 const mux=runNative(['-i',join(root,'h264.mp4'),'-i',join(root,'av.mp4'),'-map','0:v','-map','1:a','-c','copy','-fflags','+bitexact','-y',join(root,'h264aac.mp4')]);expect(mux.status,mux.stderr).toBe(0);
}
async function edge(root:string,args:readonly string[]){
 const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
 const ffmpeg=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:60000}});
 return ffmpeg.exec([...args]);
}
type Refusal={exitCode:number;messages:readonly string[];nativeMessage?:string};
/** Byte-exact output (md5) and identical Native framemd5 for one command, or the same refusal without an output. */
async function compare(root:string,input:string,options:readonly string[],output:string,expectRefusal?:Refusal){
 const nativeOut=join(root,'native-'+output),edgeOut=join(root,'edge-'+output);
 for(const file of [nativeOut,edgeOut])rmSync(file,{force:true});
 const n=runNative(['-i',join(root,input),...options,'-y',nativeOut]),e=await edge(root,['-i','/'+input,...options,'-y','/edge-'+output]);
 if(expectRefusal){
  expect(n.status,input+' '+options.join(' ')).toBe(expectRefusal.exitCode);for(const line of expectRefusal.messages)expect(n.stderr).toContain(line);
  expect(e.exitCode,input+' '+options.join(' ')).toBe(expectRefusal.exitCode);expect(e.diagnostics.map(d=>d.message)).toEqual([...expectRefusal.messages,expectRefusal.nativeMessage??'Could not write header (incorrect codec parameters ?): Invalid argument']);
  expect(existsSync(edgeOut)).toBe(false);return 'refused';
 }
 expect(n.status,n.stderr).toBe(0);expect(e.exitCode,input+' '+options.join(' ')+JSON.stringify(e.diagnostics)).toBe(0);
 const a=readFileSync(nativeOut),b=readFileSync(edgeOut);expect(md5(b),input+' '+options.join(' ')).toBe(md5(a));expect(b.equals(a)).toBe(true);
 expect(framemd5(edgeOut)).toBe(framemd5(nativeOut));return 'same';
}
const count=(data:Buffer,fourcc:string)=>{let n=0;for(let at=data.indexOf(fourcc);at>=0;at=data.indexOf(fourcc,at+1))n++;return n;};

const CORPUS_MODES:readonly [string,readonly string[],string][]=[
 ['frag_keyframe',['-movflags','frag_keyframe','-f','mp4'],'mp4'],
 ['empty_moov+default_base_moof',['-movflags','empty_moov+default_base_moof','-f','mp4'],'mp4'],
 ['frag_duration',['-frag_duration','100000','-f','mp4'],'mp4'],
 ['ismv',['-f','ismv'],'ismv'],
 ['mov separate_moof',['-movflags','frag_keyframe+separate_moof+omit_tfhd_offset','-f','mov'],'mov'],
];
for(const [name,options,extension] of CORPUS_MODES)it(`matches Native ${name} bytes and framemd5 for every pinned MP4 corpus input, bitexact and not`,async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mp4-fragment-'));const results:string[]=[];
 try{
  for(const row of corpus()){writeFileSync(join(root,row.id+'.mp4'),row.data);
   for(const flags of [['-fflags','+bitexact'],[]] as const)results.push(row.id+':'+await compare(root,row.id+'.mp4',['-c','copy',...flags,...options],row.id+'.'+extension));
  }
  expect(results.filter(r=>r.endsWith(':same'))).toHaveLength(222);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);

it('matches Native for generated video+audio, B-frame, audio-only, multi-language, mono-pair, long-audio, H.264+AAC and MJPEG inputs',async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mp4-fragment-generated-'));const results:string[]=[];
 try{
  generate(root);
  const mp4Options:readonly (readonly string[])[]=[
   ['-movflags','frag_keyframe'],['-movflags','empty_moov'],['-movflags','frag_keyframe+empty_moov+default_base_moof'],['-movflags','+frag_keyframe+separate_moof'],
   ['-movflags','frag_keyframe+omit_tfhd_offset'],['-movflags','empty_moov+omit_tfhd_offset+separate_moof'],['-frag_duration','200000'],
   ['-frag_duration','300000','-min_frag_duration','100000','-movflags','empty_moov'],['-movflags','frag_every_frame'],['-frag_size','3000'],
   ['-movflags','frag_keyframe+skip_trailer'],['-movflags','frag_keyframe','-fragment_index','7'],['-movflags','frag_keyframe+faststart'],
  ];
  for(const input of ['av.mp4','vb.mp4','a.mp4','lang.mp4','monopair.mp4','long.mp4','h264aac.mp4']){
   for(const options of mp4Options)results.push(await compare(root,input,['-c','copy','-fflags','+bitexact',...options,'-f','mp4'],'out.mp4'));
   results.push(await compare(root,input,['-c','copy','-movflags','frag_keyframe'],'plain.mp4'));
   for(const flags of [['-fflags','+bitexact'],[]] as const)results.push(await compare(root,input,['-c','copy',...flags,'-f','ismv'],'out.ismv'));
   results.push(await compare(root,input,['-c','copy','-fflags','+bitexact','-frag_duration','250000','-f','ismv'],'dur.ismv'));
   for(const options of [['-movflags','frag_keyframe'],['-movflags','empty_moov+separate_moof']])results.push(await compare(root,input,['-c','copy','-fflags','+bitexact',...options,'-f','mov'],'out.mov'));
  }
  for(const options of [['-movflags','frag_keyframe'],['-movflags','empty_moov+default_base_moof'],['-frag_duration','150000']])results.push(await compare(root,'mjpeg.mov',['-c','copy','-fflags','+bitexact',...options,'-f','mov'],'mjpeg.mov'));
  expect(results.filter(r=>r==='same')).toHaveLength(7*(13+1+2+1+2)+3);
  // Several fragments really are written (frag_keyframe with 6-frame GOPs).
  expect(await compare(root,'av.mp4',['-c','copy','-fflags','+bitexact','-movflags','frag_keyframe'],'count.mp4')).toBe('same');
  expect(count(readFileSync(join(root,'edge-count.mp4')),'moof')).toBe(4);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);

it('selects ismv by the .ismv and .isma extensions and parses movflags tokens like av_opt_set',async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mp4-fragment-select-'));
 try{
  generate(root);
  for(const extension of ['ismv','isma'])expect(await compare(root,'av.mp4',['-c','copy','-fflags','+bitexact'],'sel.'+extension)).toBe('same');
  // "++" evaluates the rest as an expression (+empty_moov), a bare number sets the flags, "-" removes a flag.
  for(const flags of ['frag_keyframe++empty_moov','8','empty_moov+frag_keyframe-empty_moov','+default_base_moof+empty_moov','none+frag_keyframe'])expect(await compare(root,'av.mp4',['-c','copy','-fflags','+bitexact','-movflags',flags],'tok.mp4'),flags).toBe('same');
  // -movflags 0 keeps the nonfragmented mp4 muxer.
  const zero=await edge(root,['-i','/av.mp4','-c','copy','-movflags','0','-y','/zero.mp4']);expect(zero.exitCode,JSON.stringify(zero.diagnostics)).toBe(0);expect(count(readFileSync(join(root,'zero.mp4')),'moof')).toBe(0);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('applies write_number\'s 32-bit flags test and unsigned 64-bit +/- combination to movflags like Native',async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mp4-fragment-flags32-'));
 try{
  generate(root);
  // 2^31..2^32-1 pass the flags test (no INT range test) and are stored through an int; bits 25..31 name no flag.
  expect(await compare(root,'av.mp4',['-c','copy','-fflags','+bitexact','-movflags','2147483648+8','-f','mp4'],'flags32.mp4')).toBe('same');
  // Without a fragmentation bit both sides write the plain mp4 they write with no -movflags (the nonfragmented mp4 copy is
  // compared by framemd5, as it is not byte-identical to Native).
  const plain=(side:'native'|'edge')=>readFileSync(join(root,side+'-flags32-plain.mp4'));
  runNative(['-i',join(root,'av.mp4'),'-c','copy','-fflags','+bitexact','-f','mp4','-y',join(root,'native-flags32-plain.mp4')]);
  expect((await edge(root,['-i','/av.mp4','-c','copy','-fflags','+bitexact','-f','mp4','-y','/edge-flags32-plain.mp4'])).exitCode).toBe(0);
  for(const flags of ['2147483648','frag_keyframe-4294967304','4294967295-4294967295']){
   const n=runNative(['-i',join(root,'av.mp4'),'-c','copy','-fflags','+bitexact','-movflags',flags,'-f','mp4','-y',join(root,'native-flags32.mp4')]);expect(n.status,flags+n.stderr).toBe(0);
   const e=await edge(root,['-i','/av.mp4','-c','copy','-fflags','+bitexact','-movflags',flags,'-f','mp4','-y','/edge-flags32.mp4']);expect(e.exitCode,flags+JSON.stringify(e.diagnostics)).toBe(0);
   expect(readFileSync(join(root,'native-flags32.mp4')).equals(plain('native')),flags).toBe(true);
   expect(readFileSync(join(root,'edge-flags32.mp4')).equals(plain('edge')),flags).toBe(true);
   expect(framemd5(join(root,'edge-flags32.mp4')),flags).toBe(framemd5(join(root,'native-flags32.mp4')));
  }
  const invalid=(value:string,shown:string):Refusal=>({exitCode:222,messages:[`Value ${shown} for parameter 'movflags' is not a valid set of 32bit integer flags`,`Error setting option movflags to value ${value}.`],nativeMessage:'Could not write header (incorrect codec parameters ?): Result too large'});
  const cases:[string,Refusal][]=[
   // intnum | (int64_t)d in 64 bits: 0 | 4294967304 is not wrapped to frag_keyframe.
   ['+4294967304',invalid('+4294967304','4294967304.000000')],
   ['4294967296',invalid('4294967296','4294967296.000000')],
   ['99999999999999999999',invalid('99999999999999999999','100000000000000000000.000000')],
   // (int64_t)1e20 saturates to INT64_MAX on arm64.
   ['+99999999999999999999',invalid('+99999999999999999999','9223372036854775808.000000')],
   // All 32 bits (and "all" = ~0) reach mov_init's hybrid_fragmented+faststart check.
   ['4294967295',{exitCode:234,messages:['Setting both hybrid_fragmented and faststart is not supported.']}],
   ['all+8',{exitCode:234,messages:['Setting both hybrid_fragmented and faststart is not supported.']}],
  ];
  for(const [flags,refusal] of cases)expect(await compare(root,'av.mp4',['-c','copy','-fflags','+bitexact','-movflags',flags,'-f','mp4'],'refused.mp4',refusal),flags).toBe('refused');
  // %f prints every integer digit of an out-of-range int option value (no exponent form), and inf.
  const range=(option:string,value:string,shown:string):[readonly string[],Refusal]=>[[option,value],{exitCode:222,messages:[`Value ${shown} for parameter '${option.slice(1)}' out of range [0 - 2.14748e+09]`,`Error setting option ${option.slice(1)} to value ${value}.`],nativeMessage:'Could not write header (incorrect codec parameters ?): Result too large'}];
  for(const [options,refusal] of [range('-frag_duration','10000000000000000000000','10000000000000000000000.000000'),range('-frag_size','99999999999999999999999','99999999999999991611392.000000'),range('-min_frag_duration','9'.repeat(400),'inf')])
   expect(await compare(root,'av.mp4',['-c','copy',...options,'-f','mp4'],'refused.mp4',refusal),options.join(' ')).toBe('refused');
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('reproduces Native option and mov_init refusals before any output is opened',async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mp4-fragment-native-refusal-'));
 try{
  generate(root);
  const cases:[readonly string[],Refusal][]=[
   [['-movflags','bogus'],{exitCode:234,messages:["Undefined constant or missing '(' in 'bogus'",'Unable to parse "movflags" option value "bogus"','Error setting option movflags to value bogus.']}],
   [['-movflags','frag_keyframe+bogus+empty_moov'],{exitCode:234,messages:["Undefined constant or missing '(' in 'bogus'",'Unable to parse "movflags" option value "bogus+empty_moov"','Error setting option movflags to value frag_keyframe+bogus+empty_moov.']}],
   [['-movflags','+frag_keyframe-'],{exitCode:234,messages:["Undefined constant or missing '(' in ''",'Unable to parse "movflags" option value ""','Error setting option movflags to value +frag_keyframe-.']}],
   [['-frag_duration','-1'],{exitCode:222,messages:["Value -1.000000 for parameter 'frag_duration' out of range [0 - 2.14748e+09]",'Error setting option frag_duration to value -1.'],nativeMessage:'Could not write header (incorrect codec parameters ?): Result too large'}],
   [['-frag_size','3000000000'],{exitCode:222,messages:["Value 3000000000.000000 for parameter 'frag_size' out of range [0 - 2.14748e+09]",'Error setting option frag_size to value 3000000000.'],nativeMessage:'Could not write header (incorrect codec parameters ?): Result too large'}],
   [['-fragment_index','0','-movflags','frag_keyframe'],{exitCode:222,messages:["Value 0.000000 for parameter 'fragment_index' out of range [1 - 2.14748e+09]",'Error setting option fragment_index to value 0.'],nativeMessage:'Could not write header (incorrect codec parameters ?): Result too large'}],
   [['-min_frag_duration','x'],{exitCode:234,messages:["Undefined constant or missing '(' in 'x'",'Unable to parse "min_frag_duration" option value "x"','Error setting option min_frag_duration to value x.']}],
   [['-movflags','hybrid_fragmented+faststart'],{exitCode:234,messages:['Setting both hybrid_fragmented and faststart is not supported.']}],
  ];
  for(const [options,refusal] of cases)expect(await compare(root,'av.mp4',['-c','copy',...options,'-f','mp4'],'refused.mp4',refusal),options.join(' ')).toBe('refused');
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('refuses unported fragmentation modes explicitly before opening any output',async()=>{
 verifyReference();const root=mkdtempSync(join(tmpdir(),'edge-mp4-fragment-refusal-'));
 try{
  generate(root);
  const cases:[readonly string[],string][]=[
   [['-movflags','dash','-f','mp4'],'movflags dash is not implemented for fragmented output'],
   [['-movflags','cmaf','-f','mp4'],'movflags cmaf is not implemented for fragmented output'],
   [['-movflags','frag_keyframe+global_sidx','-f','mp4'],'movflags global_sidx is not implemented for fragmented output'],
   [['-movflags','frag_custom','-f','mp4'],'movflags frag_custom is not implemented for fragmented output'],
   [['-movflags','delay_moov','-f','mp4'],'movflags delay_moov is not implemented for fragmented output'],
   [['-movflags','hybrid_fragmented','-f','mp4'],'movflags hybrid_fragmented is not implemented for fragmented output'],
   [['-movflags','frag_keyframe+write_colr','-f','mp4'],'movflags write_colr is not implemented for fragmented output'],
   [['-movflags','isml','-f','ismv'],'movflags isml is not implemented for fragmented output'],
   [['-movflags','frag_keyframe+negative_cts_offsets','-f','mp4'],'movflags negative_cts_offsets is implemented only as the ismv default'],
   [['-movflags','faststart','-f','mp4'],'-movflags without fragmentation (faststart, rtphint, metadata and colour flags) is not implemented'],
   [['-movflags','frag_keyframe','-f','ipod'],'-movflags and the fragmentation options are implemented for the mp4, mov and ismv muxers'],
   [['-movflags','frag_keyframe','-movflags','+faststart','-f','mov'],'-movflags without fragmentation (faststart, rtphint, metadata and colour flags) is not implemented'],
   [['-movflags','frag_keyframe','-f','mp4','-c:v','mpeg4'],'MP4 encoding is not implemented; selected streams require copy'],
   [['-movflags','frag_keyframe*2','-f','mp4'],'-movflags expression values are not implemented'],
  ];
  for(const [options,message] of cases){
   const result=await edge(root,['-i','/av.mp4','-c','copy',...options,'-y','/edge.out']);
   expect(result.exitCode,options.join(' ')).toBe(1);expect(result.diagnostics.map(d=>d.message),options.join(' ')).toEqual([message]);expect(existsSync(join(root,'edge.out'))).toBe(false);
  }
  // MJPEG has no fragmented mp4/ismv route (the MOV-family writer's MP4 mode does not port the mp4v MJPEG object type).
  const mjpeg=await edge(root,['-i','/mjpeg.mov','-c','copy','-f','ismv','-y','/edge.out']);expect(mjpeg.exitCode).toBe(1);expect(mjpeg.diagnostics.map(d=>d.message)).toEqual(['MJPEG in the ismv mode of the MOV-family writer is not implemented']);
  expect(readdirSync(root).filter(name=>name.startsWith('edge'))).toEqual([]);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
