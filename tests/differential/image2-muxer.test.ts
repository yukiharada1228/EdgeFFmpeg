import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecResult} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import type {PixelArithmetic} from '@edge-ffmpeg/swscale';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
const native=resolve('.build/reference/ffmpeg');
const budget={maxResidentBytes:1<<23,maxBufferBytes:1<<16,maxPendingPackets:8,maxCpuTimeMs:20000};
/** Ramps, extremes and LCG noise so every plane, row and frame is distinguishable. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%3===2?seed>>>24:i%7===0?0:i%7===3?255:(i*37+salt*13)&255;});};
async function setup(prefix:string,arithmetic:PixelArithmetic){
  const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:1<<16,maxWriteBytes:1<<16});
  return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:arithmetic}),budget})};
}
const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
interface Outcome {readonly status:number;readonly files:number;readonly scoped:boolean}
let serial=0;
/**
 * Native writes the sequence into native/<n>/ and the port into port/<n>/ with the same output name; the exit
 * status, the file name set and every file's bytes must match, and ExecResult.outputs must list exactly the
 * written files. scoped: native succeeds, the port refuses explicitly and writes nothing.
 */
async function compare(root:string,ffmpeg:FFmpeg,before:readonly string[],input:string,after:readonly string[],name:string,label:string,options:{readonly cpuflags?:boolean;readonly scoped?:RegExp;readonly global?:readonly string[]}={}):Promise<Outcome>{
  const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id));
  mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
  const global=options.global??['-y'],flags=options.cpuflags===false?[]:['-cpuflags','0'];
  const run=spawnSync(native,['-v','error','-nostdin',...global,...flags,...before,'-i',join(root,input.slice(1)),...after,join(nativeDirectory,name)],{encoding:'utf8',timeout:30000});
  const result:ExecResult=await ffmpeg.exec([...global,...flags,...before,'-i',input,...after,`/port/${id}/${name}`]);
  const diagnostic=String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message);
  const nativeFiles=listing(nativeDirectory),portFiles=listing(portDirectory);
  if(options.scoped&&run.status===0&&result.exitCode!==0&&options.scoped.test(diagnostic)){
    expect(result.exitCode,label).toBe(1);expect(portFiles,label).toEqual([]);expect(result.outputs,label).toEqual([]);
    return {status:result.exitCode,files:0,scoped:true};
  }
  expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)} ${run.stderr}`).toBe(run.status);
  expect(portFiles,label).toEqual(nativeFiles);
  for(const file of nativeFiles)expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
  expect([...result.outputs].map(path=>path.slice(`/port/${id}/`.length)).sort(),label).toEqual(nativeFiles);
  return {status:result.exitCode,files:nativeFiles.length,scoped:false};
}
const sources=[['rgb24',32,24],['yuv420p',7,5],['yuv420p',6,4],['gray',5,3],['rgba',4,4],['bgr24',3,2]] as const;
const sequences:readonly (readonly [string,readonly string[]])[]=[
  ['f_%03d.bmp',[]],['f%d.ppm',[]],['f_%05d.qoi',[]],['a%%_%d.pgm',[]],['x%3d.pam',[]],['p_%d_%d.bmp',[]],['img%d.pgmyuv',[]],['b%d.pbm',[]],['n%d.pnm',[]],['U%d.BMP',[]],['q%02d.QOI',[]],
  ['f_%03d.bmp',['-frames:v','2']],['f%d.ppm',['-start_number','7']],['f%d.qoi',['-start_number','0']],['f%d.bmp',['-start_number','2147483647']],['f%d.bmp',['-start_number','1.5']],['f%d.bmp',['-start_number','0x10']],
  ['t%04d.bmp',['-frame_pts','1']],['t%d.qoi',['-frame_pts','true','-r','10']],['t%d.ppm',['-frame_pts','1','-ss','0.4']],['u.bmp',['-update','1']],['u.qoi',['-update','yes','-frames:v','3']],['u%d.bmp',['-update','1']],
  ['r%d.bmp',['-r','2']],['r%d.qoi',['-r','12']],['d%d.ppm',['-t','0.5']],['s%d.bmp',['-ss','0.4']],['v%d.bmp',['-vf','vflip']],['g%d.bmp',['-pix_fmt','gray']],['h%d.qoi',['-vf','hflip,scale=3:2']],
  ['c%d.ppm',['-c:v','bmp']],['c%d.bmp',['-vcodec','pgm']],['noext',['-f','image2','-c:v','ppm']],['noext',['-f','image2','-c:v','qoi','-frames:v','1']],['e%d.bmp',['-frames:v','0']],['m%d.bmp',['-fps_mode','cfr','-r','7']],['k%d.bmp',['-start_number','3','-update','0','-strftime','0','-atomic_writing','0']],
  ['one.bmp',[]],['one.bmp',['-frames:v','1']],['one.qoi',['-frames:v','1']],['pts.qoi',['-frame_pts','1']],['two%d%%.ppm',['-frames:v','2']],
  ['bad%d.bmp',['-update','2']],['bad%d.bmp',['-update','auto']],['bad%d.bmp',['-start_number','-1']],['bad%d.bmp',['-start_number','abc']],['bad%d.bmp',['-frame_pts','maybe']],
];
it('writes the native image2 file set and bytes for declared rawvideo across codecs, patterns, options and clocks',async()=>{
  pinnedReference();referencePixelArithmetic();const {root,ffmpeg}=await setup('edgeffmpeg-image2-','scalar');const counts={files:0,ok:0,failed:0};
  try{
    for(const [format,width,height] of sources){
      const input=`/in-${format}-${width}x${height}.raw`;writeFileSync(join(root,input.slice(1)),pattern(pixelLayout(format,width,height).bytes*4,width*31+height));
      for(const [name,variant] of sequences){
        const outcome=await compare(root,ffmpeg,['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`,'-framerate','5'],input,variant,name,`${format}/${width}x${height}/${name} ${variant.join(' ')}`);
        counts.files+=outcome.files;counts[outcome.status===0?'ok':'failed']++;
      }
    }
    expect(counts).toEqual({files:816,ok:231,failed:51});
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
const defaultSequences:readonly (readonly [string,readonly string[]])[]=[['f_%03d.bmp',[]],['f%d.ppm',[]],['f%d.qoi',[]],['f%d.pgm',[]],['f%d.pam',[]],['f%d.pbm',[]],['g%d.bmp',['-pix_fmt','gray','-r','8']],['v%d.qoi',['-vf','vflip,scale=5:3']]];
it('matches native image2 sequences with the default (non-scalar) pixel arithmetic profile',async()=>{
  pinnedReference();const {root,ffmpeg}=await setup('edgeffmpeg-image2-default-',referencePixelArithmetic());const counts={files:0,ok:0,failed:0};
  try{
    for(const [format,width,height] of sources){
      const input=`/in-${format}-${width}x${height}.raw`;writeFileSync(join(root,input.slice(1)),pattern(pixelLayout(format,width,height).bytes*3,width*17+height));
      for(const [name,variant] of defaultSequences){
        const outcome=await compare(root,ffmpeg,['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`],input,variant,name,`default ${format}/${width}x${height}/${name} ${variant.join(' ')}`,{cpuflags:false});
        counts.files+=outcome.files;counts[outcome.status===0?'ok':'failed']++;
      }
    }
    expect(counts).toEqual({files:144,ok:48,failed:0});
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('refuses scoped-out image2 requests before writing any file',async()=>{
  pinnedReference();const {root,ffmpeg}=await setup('edgeffmpeg-image2-refuse-','scalar');
  try{
    const raw=['-f','rawvideo','-pixel_format','rgb24','-s','4x3'],input='/in.raw';writeFileSync(join(root,'in.raw'),pattern(36*3,5));
    const cases:readonly (readonly [readonly string[],string,RegExp])[]=[
      [[],'x%d.jpg',/mjpeg/],[['-f','image2','-frames:v','1'],'noext',/mjpeg/],[[],'x%d.raw',/rawvideo/],[[],'x%d.y',/split_planes/],[['-c:v','rawvideo'],'x%d.bmp',/rawvideo/],[['-c:v','copy'],'x%d.bmp',/stream copy/],
      [['-strftime','1'],'x%Y.bmp',/strftime/],[['-atomic_writing','1'],'x%d.bmp',/atomic_writing/],[['-protocol_opts','truncate=1'],'x%d.bmp',/protocol_opts/],
      [[],'x%d.tga',/targa encoder is not implemented/],[['-c:v','sgi'],'x%d.bmp',/sgi encoder is not implemented/],
    ];
    let scoped=0;
    for(const [after,name,message] of cases){const outcome=await compare(root,ffmpeg,raw,input,after,name,`${after.join(' ')} ${name}`,{scoped:message});expect(outcome.scoped,`${after.join(' ')} ${name}`).toBe(true);scoped++;}
    expect(scoped).toBe(cases.length);
    // Native fails these without writing a file (no png encoder in the pinned build: exit 8; a 9999-digit name: ENAMETOOLONG); the port refuses them as unsupported before any file.
    for(const [name,status,message] of [['x%d.png',8,/png encoder/],['x%9999d.bmp',193,/pattern widths/]] as const){
      const directory=join(root,'failing',String(status));mkdirSync(directory,{recursive:true});
      const nativeRun=spawnSync(native,['-v','error','-nostdin','-y',...raw,'-i',join(root,'in.raw'),join(directory,name)],{encoding:'utf8'});
      const portRun=await ffmpeg.exec(['-y',...raw,'-i',input,`/failing/${status}/p${name}`]);
      expect(nativeRun.status,name).toBe(status);expect(portRun.exitCode,name).toBe(1);expect(String(portRun.diagnostics.at(-1)?.message),name).toMatch(message);expect(listing(directory),name).toEqual([]);
    }
    // Inputs other than declared rawvideo (native's lavfi testsrc, a y4m file) and -filter_complex are refused explicitly.
    mkdirSync(join(root,'src'));
    const nativeY4m=spawnSync(native,['-v','error','-y',...raw,'-i',join(root,'in.raw'),'-pix_fmt','yuv420p',join(root,'in.y4m')],{encoding:'utf8'});expect(nativeY4m.status,nativeY4m.stderr).toBe(0);
    for(const argv of [['-f','lavfi','-i','testsrc=size=8x6:rate=5','-frames:v','2','/src/t%d.bmp'],['-i','/in.y4m','/src/y%d.bmp'],[...raw,'-i',input,'-filter_complex','[0:v]vflip','/src/c%d.bmp']]){
      const result=await ffmpeg.exec(['-y',...argv]);expect(result.exitCode,argv.join(' ')).toBe(1);expect(String(result.diagnostics.at(-1)?.message),argv.join(' ')).toMatch(/image2 output/);
    }
    expect(listing(join(root,'src'))).toEqual([]);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('leaves .avif names without -f to the avif muxer like av_guess_format, and writes them as image2 under -f image2',async()=>{
  pinnedReference();const {root,ffmpeg}=await setup('edgeffmpeg-image2-avif-','scalar');
  try{
    const raw=['-f','rawvideo','-pixel_format','rgb24','-s','8x6'],input='/in.raw';writeFileSync(join(root,'in.raw'),pattern(144*3,21));
    // movenc.c's ff_avif_muxer lists "avif" and precedes image2 in av_muxer_iterate; the equal +5 score keeps it. Native fails
    // (no bmp/qoi tag in avif: 234 after creating the empty named file; no AV1 encoder for the default codec: 8) and writes no image.
    const cases:readonly (readonly [readonly string[],string,number])[]=[[['-c:v','bmp','-frames:v','1'],'one.avif',234],[['-c:v','qoi'],'f%d.avif',234],[['-c:v','qoi','-frames:v','1'],'x%d.AvIf',234],[['-c:v','bmp','-frames:v','1'],'U.AVIF',234],[[],'d.avif',8]];
    for(const [after,name,status] of cases){
      const directory=join(root,'avif',name.replace(/%/g,'p'));mkdirSync(join(directory,'native'),{recursive:true});mkdirSync(join(directory,'port'),{recursive:true});
      const nativeRun=spawnSync(native,['-v','error','-nostdin','-y',...raw,'-i',join(root,'in.raw'),...after,join(directory,'native',name)],{encoding:'utf8'});
      expect(nativeRun.status,`${name} ${nativeRun.stderr}`).toBe(status);
      for(const file of listing(join(directory,'native')))expect(readFileSync(join(directory,'native',file)).length,`${name} ${file}`).toBe(0);
      if(status===234)expect(nativeRun.stderr,name).toMatch(/\[avif @ [^\]]*\] Could not find tag for codec/);
      const result=await ffmpeg.exec(['-y',...raw,'-i',input,...after,`/avif/${name.replace(/%/g,'p')}/port/${name}`]);
      expect(result.exitCode,name).toBe(1);expect(String(result.diagnostics.at(-1)?.message),name).toMatch(/avif muxer .* is not implemented/);
      expect(result.outputs,name).toEqual([]);expect(listing(join(directory,'port')),name).toEqual([]);
    }
    // -f image2 names the muxer, so the .avif name is an ordinary image2 output on both sides.
    for(const [after,name] of [[['-f','image2','-c:v','bmp','-frames:v','1'],'fi.avif'],[['-f','image2','-c:v','qoi','-frames:v','2'],'q%d.avif']] as const){
      const outcome=await compare(root,ffmpeg,raw,input,after,name,`${after.join(' ')} ${name}`);expect(outcome.status).toBe(0);expect(outcome.files).toBeGreaterThan(0);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('parses image2 boolean options with av_match_name across commas like set_string_bool',async()=>{
  pinnedReference();const {root,ffmpeg}=await setup('edgeffmpeg-image2-bool-','scalar');
  try{
    const raw=['-f','rawvideo','-pixel_format','rgb24','-s','4x3','-framerate','5'],input='/in.raw';writeFileSync(join(root,'in.raw'),pattern(36*3,13));
    // av_match_name compares FFMAX(entry length, value length) characters of the remaining list, so "y,yes" matches "true,y,yes,...".
    const values=['y,yes','Y,YES','true,','yes,enable','enabled,on','yes,no','n,true','false,no','No,Disable','disabled,off','auto,x',',yes','y,x','0,1','true,y,yes,enable,enabled,on','true,y,yes,enable,enabled,on,'];
    const statuses:number[]=[];
    for(const value of values){
      statuses.push((await compare(root,ffmpeg,raw,input,['-update',value,'-frames:v','2'],'u%d.bmp',`-update ${value}`)).status);
      statuses.push((await compare(root,ffmpeg,raw,input,['-frame_pts',value,'-frames:v','2'],'t%d.bmp',`-frame_pts ${value}`)).status);
    }
    expect(statuses.filter(status=>status===0).length).toBe(16);expect(statuses.filter(status=>status===234).length).toBe(16);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('applies the image2 overwrite rules: a pattern overwrites without asking, a single name is checked once',async()=>{
  pinnedReference();const {root,ffmpeg}=await setup('edgeffmpeg-image2-overwrite-','scalar');
  try{
    const raw=['-f','rawvideo','-pixel_format','rgb24','-s','4x3','-i'],stale=Uint8Array.of(1,2,3);writeFileSync(join(root,'in.raw'),pattern(36*3,9));
    for(const side of ['native','port']){mkdirSync(join(root,side),{recursive:true});for(const name of ['f1.bmp','f2.bmp','one.bmp'])writeFileSync(join(root,side,name),stale);}
    const both=async(global:readonly string[],name:string,extra:readonly string[]=[])=>{
      const run=spawnSync(native,['-v','error','-nostdin',...global,...raw,join(root,'in.raw'),...extra,join(root,'native',name)],{encoding:'utf8'});
      const result=await ffmpeg.exec([...global,...raw,'/in.raw',...extra,`/port/${name}`]);
      expect(result.exitCode,`${global.join(' ')} ${name}`).toBe(run.status);
      expect(listing(join(root,'port')),name).toEqual(listing(join(root,'native')));
      for(const file of listing(join(root,'native')))expect(readFileSync(join(root,'port',file)).equals(readFileSync(join(root,'native',file))),`${name} ${file}`).toBe(true);
      return result;
    };
    // -n: a numbered pattern is never checked (no assert_file_overwrite), so stale images are replaced.
    const numbered=await both(['-n'],'f%d.bmp');expect(numbered.outputs).toEqual(['/port/f1.bmp','/port/f2.bmp','/port/f3.bmp']);
    // -n with an existing single name: native exits 0 without writing.
    const single=await both(['-n'],'one.bmp',['-frames:v','1']);expect(single.outputs).toEqual([]);expect(readFileSync(join(root,'port','one.bmp')).equals(Buffer.from(stale))).toBe(true);
    // -y and -n together fail only when the name is checked.
    await both(['-y','-n'],'g%d.bmp');const conflict=await both(['-y','-n'],'one.bmp',['-frames:v','1']);expect(conflict.exitCode).toBe(234);
    // Without -y or -n and no terminal, an existing single name exits 0 untouched; -update rewrites it with -y.
    await both([],'one.bmp',['-frames:v','1']);const update=await both(['-y'],'one.bmp',['-update','1']);expect(update.outputs).toEqual(['/port/one.bmp']);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
