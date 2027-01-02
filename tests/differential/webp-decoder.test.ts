import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterAll,expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecResult} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {Vp8lBitWriter,packedPredictorFile} from '../helpers/webp-synth.js';
pinnedReference();
const native=resolve('.build/reference/ffmpeg');
const fixtures=resolve('tests/fixtures/webp');
const root=mkdtempSync(join(tmpdir(),'edge-webp-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
for(const file of readdirSync(fixtures))if(file.endsWith('.webp'))copyFileSync(join(fixtures,file),join(root,file));
const manifest=JSON.parse(readFileSync(join(fixtures,'manifest.json'),'utf8')) as {files:Record<string,{description:string}>};
/** Fixtures the port refuses or Native rejects; every other fixture decodes to one picture. */
const SPECIAL=new Set(['animated.webp','synth-exif.webp','synth-truncated.webp','synth-truncated-chunk.webp','synth-no-image.webp','synth-bad-signature.webp']);
const STILL=Object.keys(manifest.files).filter(file=>!SPECIAL.has(file)&&!file.startsWith('pipe-')&&!file.startsWith('seq')).sort();
const isInput=(arg:string)=>/\.webp$/.test(arg)&&!arg.startsWith('/')&&!arg.includes('/')&&!arg.includes('%');
const inputArg=(arg:string,base:string)=>isInput(arg)||/^[a-z]+%03d\.webp$/.test(arg)?join(base,arg):['/picture.bin','/image'].includes(arg)?join(base,arg.slice(1)):arg;
let serial=0;
/** Runs one command through Native and the port with the same output name; status, files and bytes must match. */
async function compare(args:readonly string[],output:string,global:readonly string[]=[]):Promise<void>{
  const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=`${args.join(' ')} ${output}`;
  mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
  // Native decodes with its default frame threads; -filter_threads 1 keeps the (unused) filter graph single threaded.
  const run=spawnSync(native,['-v','error','-nostdin','-y','-filter_threads','1',...global,...args.map(arg=>inputArg(arg,root)),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
  const result:ExecResult=await api.exec(['-y','-filter_threads','1',...global,...args.map(arg=>inputArg(arg,'/')),`/port/${id}/${output}`]);
  const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
  expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
  expect(listing(portDirectory),label).toEqual(listing(nativeDirectory));
  for(const file of listing(nativeDirectory))expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
}
/** Native exits with `status` (0: it succeeds); the port refuses before writing anything, with an explicit message. */
async function refused(args:readonly string[],output:string,message:RegExp,status=0):Promise<void>{
  const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
  const run=spawnSync(native,['-v','quiet','-nostdin','-y',...args.map(arg=>inputArg(arg,root)),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
  expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(status);
  const result=await api.exec(['-y',...args.map(arg=>inputArg(arg,'/')),`/port/${id}/${output}`]);
  expect(result.exitCode,args.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
  expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
  expect(readdirSync(join(root,'port',String(id)))).toEqual([]);
}

it('decodes every still WebP fixture (VP8, VP8X with ALPH, VP8L) to framemd5 like Native',async()=>{
  for(const file of STILL)await compare(['-i',file,'-f','framemd5'],'out.md5');
  expect(STILL.length).toBe(59);
},1800000);

it('decodes to rawvideo and framecrc through the probed and the declared webp_pipe demuxer',async()=>{
  for(const file of ['lossy-odd.webp','alpha-photo.webp','synth-alpha-vp8l-gradient.webp','synth-alpha-raw-vertical.webp','lossless-pal11-z9.webp','lossless-big.webp','synth-canvas-mismatch.webp'])await compare(['-i',file,'-f','rawvideo'],'out.raw');
  for(const file of ['lossy-tiny.webp','alpha-odd.webp','lossless-pal2.webp'])await compare(['-i',file,'-f','framecrc'],'out.crc');
  for(const file of ['lossy.webp','alpha.webp','lossless.webp'])await compare(['-f','webp_pipe','-i',file,'-f','framemd5'],'out.md5');
  await compare(['-f','webp_pipe','-framerate','10','-i','alpha.webp','-f','framemd5'],'out.md5');
  await compare(['-f','webp_pipe','-c:v','webp','-i','lossless-odd.webp','-c:v','rawvideo','-f','rawvideo'],'out.raw');
  await compare(['-i','lossless-gray.webp','-map','0:v','-bitexact','-f','framemd5'],'out.md5');
  await compare(['-i','lossy-big.webp','-frames:v','1','-f','framecrc'],'out.crc');
  // Content probing does not depend on the name (the dispatcher's generic magic probe claims other names).
  copyFileSync(join(fixtures,'alpha-odd.webp'),join(root,'picture.bin'));copyFileSync(join(fixtures,'lossless-pal4.webp'),join(root,'image'));
  await compare(['-i','/picture.bin','-f','framemd5'],'out.md5');
  await compare(['-i','/image','-f','rawvideo'],'out.raw');
},600000);

it('splits pipes with the webp parser: several pictures, junk inside packets and leading junk',async()=>{
  for(const file of ['pipe-lossless.webp','pipe-lossy.webp','pipe-junk.webp']){
    await compare(['-i',file,'-f','framemd5'],'out.md5');
    await compare(['-i',file,'-f','rawvideo'],'out.raw');
    await compare(['-i',file,'-c','copy','-f','framemd5'],'out.md5');
  }
  await compare(['-f','webp_pipe','-framerate','5','-i','pipe-lossy.webp','-frames:v','2','-f','framecrc'],'out.crc');
  await compare(['-i','pipe-lossless.webp','-c','copy','-f','image2pipe'],'out.bin');
  // Bytes before the first picture form a packet of their own (a decoding error), as does a RIFF header split across reads.
  writeFileSync(join(root,'leading.webp'),Buffer.concat([Buffer.from('leading junk, not a picture'),readFileSync(join(fixtures,'lossy-q0.webp')),readFileSync(join(fixtures,'lossy-simple.webp'))]));
  await compare(['-f','webp_pipe','-i','leading.webp','-f','framemd5'],'out.md5');
  await compare(['-f','webp_pipe','-i','leading.webp','-c','copy','-f','framemd5'],'out.md5');
  for(const shift of [4085,4090,4096,4100]){
    const name=`split-${shift}.webp`,big=readFileSync(join(fixtures,'lossless-photo-z3.webp')),filler=readFileSync(join(fixtures,'lossless-photo-z6.webp'));
    // A first picture padded (inside its RIFF size) so that the second RIFF header straddles the 4096-byte read boundary.
    const first=Buffer.concat([big.subarray(0,big.length),Buffer.alloc(0)]),gap=(shift-(first.length%4096)+4096)%4096,pad=Buffer.alloc(gap&~1);
    const padded=Buffer.concat([first,pad]);padded.writeUInt32LE(padded.length-8,4);
    writeFileSync(join(root,name),Buffer.concat([padded,filler,padded]));
    await compare(['-i',name,'-c','copy','-f','framemd5'],'out.md5');
    await compare(['-i',name,'-f','framemd5'],'out.md5');
  }
},900000);

it('decodes WebP through the image2 demuxer: single files and numbered sequences',async()=>{
  await compare(['-f','image2','-i','alpha-raw.webp','-f','framemd5'],'out.md5');
  await compare(['-f','image2','-i','lossless-pal4.webp','-f','rawvideo'],'out.raw');
  await compare(['-i','seq%03d.webp','-f','framemd5'],'out.md5');
  await compare(['-f','image2','-framerate','12','-i','seq%03d.webp','-f','rawvideo'],'out.raw');
  await compare(['-f','image2','-c:v','webp','-i','lossy-odd.webp','-f','framecrc'],'out.crc');
  await compare(['-i','seq%03d.webp','-c','copy','-f','framemd5'],'out.md5');
},600000);

it('follows Native for truncated and invalid pictures (decode errors, error rate, -xerror)',async()=>{
  for(const file of ['synth-truncated.webp','synth-truncated-chunk.webp','synth-no-image.webp','synth-bad-signature.webp']){
    await compare(['-i',file,'-f','framemd5'],'out.md5');
    await compare(['-f','image2','-i',file,'-f','rawvideo'],'out.raw');
  }
  await compare(['-i','synth-truncated-chunk.webp','-c','copy','-f','framecrc'],'out.crc');
  await compare(['-i','synth-truncated-chunk.webp','-f','framecrc'],'out.crc',['-max_error_rate','1']);
  await compare(['-i','synth-truncated-chunk.webp','-f','framecrc'],'out.crc',['-xerror']);
  writeFileSync(join(root,'bad-then-good.webp'),Buffer.concat([readFileSync(join(fixtures,'synth-bad-signature.webp')),readFileSync(join(fixtures,'lossless.webp')),readFileSync(join(fixtures,'lossless.webp'))]));
  await compare(['-i','bad-then-good.webp','-f','framemd5'],'out.md5');
  await compare(['-i','bad-then-good.webp','-f','framemd5'],'out.md5',['-xerror']);
  await compare(['-i','synth-truncated.webp','-f','framemd5'],'out.md5',['-xerror']);
},600000);

it('decodes a predictor transform over colour-index-packed pixels when no top-right pixel is read',async()=>{
  for(const mode of [1,2,4,7,11,13]){
    writeFileSync(join(root,`packed-${mode}.webp`),packedPredictorFile(21,7,mode));
    await compare(['-i',`packed-${mode}.webp`,'-f','framemd5'],'out.md5');
  }
},300000);

/** The chunks of a fixture (type, payload). */
const chunksOf=(name:string)=>{const data=readFileSync(join(fixtures,name)),list:{type:string;data:Buffer}[]=[];for(let at=12;at+8<=data.length;){const size=data.readUInt32LE(at+4);list.push({type:data.toString('latin1',at,at+4),data:data.subarray(at+8,at+8+size)});at+=8+size+(size&1);}return list;};
const chunk=(type:string,data:Buffer)=>{const head=Buffer.alloc(8);head.write(type,0,'latin1');head.writeUInt32LE(data.length,4);return Buffer.concat([head,data,Buffer.alloc(data.length&1)]);};
const riff=(parts:readonly Buffer[])=>{const body=Buffer.concat([Buffer.from('WEBP'),...parts]),head=Buffer.alloc(8);head.write('RIFF',0);head.writeUInt32LE(body.length,4);return Buffer.concat([head,body]);};
/** A fixture's chunks with its ALPH chunk replaced by `alphas` (header byte, payload). */
const withAlphas=(name:string,alphas:readonly (readonly [number,Buffer])[])=>riff(chunksOf(name).flatMap(entry=>entry.type==='ALPH'?alphas.map(([header,payload])=>chunk('ALPH',Buffer.concat([Buffer.from([header]),payload]))):[chunk(entry.type,entry.data)]));
const alphaOf=(name:string)=>{const data=chunksOf(name).find(entry=>entry.type==='ALPH')!.data;return [data[0]!,data.subarray(1)] as const;};

it('takes the data of every ALPH chunk but the compression and filter of the last supported one',async()=>{
  // webp.c sets s->alpha_data/alpha_data_size from each ALPH chunk; only compression > 1 leaves has_alpha, the
  // compression and the filter of an earlier chunk.
  const [rawHeader,raw]=alphaOf('synth-alpha-raw-none.webp'),[horizontalHeader,horizontal]=alphaOf('synth-alpha-raw-horizontal.webp');
  const [vp8lHeader,vp8l]=alphaOf('synth-alpha-vp8l-none.webp'),[,vp8lGradient]=alphaOf('synth-alpha-vp8l-gradient.webp');
  const reversed=Buffer.from(raw).reverse();
  const cases:Record<string,Buffer>={
    'alph-raw-then-skipped.webp':withAlphas('synth-alpha-raw-none.webp',[[rawHeader,raw],[0x02,reversed]]),
    'alph-filter-then-skipped.webp':withAlphas('synth-alpha-raw-horizontal.webp',[[horizontalHeader,horizontal],[0x0f,raw]]),
    'alph-skipped-then-raw.webp':withAlphas('synth-alpha-raw-none.webp',[[0x02,reversed],[rawHeader,raw]]),
    'alph-vp8l-then-skipped.webp':withAlphas('synth-alpha-vp8l-none.webp',[[vp8lHeader,vp8l],[0x03,vp8lGradient]]),
    'alph-raw-then-two-skipped.webp':withAlphas('synth-alpha-raw-none.webp',[[rawHeader,raw],[0x02,horizontal],[0x03,reversed]]),
  };
  for(const [name,data] of Object.entries(cases)){
    writeFileSync(join(root,name),data);
    await compare(['-i',name,'-f','framemd5'],'out.md5');
    await compare(['-f','image2','-i',name,'-f','rawvideo'],'out.raw');
  }
  // The skipped chunk is what a short raw plane is read from: Native then reads uninitialised frame memory.
  writeFileSync(join(root,'alph-raw-then-short.webp'),withAlphas('synth-alpha-raw-none.webp',[[rawHeader,raw],[0x02,raw.subarray(0,100)]]));
  await refused(['-i','alph-raw-then-short.webp','-f','framemd5'],'out.md5',/raw WebP alpha chunk shorter than the picture/);
},300000);

it('describes a sequence of failed pictures by the codec parameters of the first one',async()=>{
  // VP8L headers with a bad version: ff_set_dimensions has run (argb) when the picture is rejected.
  const badVersion=(width:number,height:number)=>riff([chunk('VP8L',Buffer.from(new Vp8lBitWriter().put(0x2f,8).put(width-1,14).put(height-1,14).put(0,1).put(1,3).put(0,32).bytes()))]);
  writeFileSync(join(root,'failed001.webp'),badVersion(8,4));writeFileSync(join(root,'failed002.webp'),badVersion(5,3));
  writeFileSync(join(root,'failed-only.webp'),badVersion(5,3));
  await compare(['-i','failed%03d.webp','-f','framemd5'],'out.md5');
  await compare(['-i','failed%03d.webp','-f','framecrc'],'out.crc',['-max_error_rate','1']);
  await compare(['-f','image2','-i','failed-only.webp','-f','framemd5'],'out.md5');
  await compare(['-i','failed-only.webp','-f','framemd5'],'out.md5');
},300000);

it('refuses animated WebP, EXIF, uninitialised reads and unported outputs before writing',async()=>{
  await refused(['-i','animated.webp','-f','framemd5'],'out.md5',/Animated WebP/);
  await refused(['-f','webp_anim','-i','animated.webp','-f','framemd5'],'out.md5',/Animated WebP/);
  await refused(['-i','synth-exif.webp','-f','framemd5'],'out.md5',/EXIF/);
  writeFileSync(join(root,'packed-tr.webp'),packedPredictorFile(21,7,3));
  await refused(['-i','packed-tr.webp','-f','framemd5'],'out.md5',/uninitialised/);
  await refused(['-i','pipe-mixed.webp','-f','framemd5'],'out.md5',/change dimensions or pixel format/);
  await refused(['-i','lossy.webp','-vf','scale=32:32','-f','rawvideo'],'out.raw',/Unsupported output option/);
  await refused(['-i','lossy.webp','-pix_fmt','rgb24','-f','rawvideo'],'out.raw',/Unsupported output option/);
  await refused(['-i','lossy.webp','-f','webp'],'out.webp',/explicit -f framecrc, framemd5 or rawvideo/,8);
  await refused(['-f','webp_pipe','-frame_size','100','-i','lossy.webp','-f','framemd5'],'out.md5',/-frame_size/);
},300000);

it('runs through the Node CLI launcher like Native',()=>{
  const cli=mkdtempSync(join(root,'cli-'));
  copyFileSync(join(fixtures,'alpha-photo.webp'),join(cli,'in.webp'));copyFileSync(join(fixtures,'lossless-big.webp'),join(cli,'in2.webp'));
  for(const [index,command] of [['-i','in.webp','-f','framemd5','out.md5'],['-i','in2.webp','-f','rawvideo','out.raw']].entries()){
    const name=command.at(-1)!,nativeName=`native-${index}-${name}`,edgeName=`edge-${index}-${name}`;
    const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>arg.startsWith('in')?join(cli,arg):arg),join(cli,nativeName)]);
    expect(reference.status).toBe(0);
    const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>arg.startsWith('in')?'/'+arg:arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
    expect(run.status,run.stderr+run.stdout).toBe(0);
    expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
  }
},300000);
