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
import {noise} from '../helpers/tiff-synth.js';
import {writePcx,writeSgi,writeSunrast,writeTarga} from '../helpers/image-codec-synth.js';
pinnedReference();
// Targa, SGI, Sun Raster and PCX decoding (targa.c, sgidec.c, sunrast.c, pcx.c) through sgi_pipe, sunrast_pipe,
// pcx_pipe, probed names and the image2 demuxer, against the pinned Native ffmpeg: frame listings byte for byte.
const native=resolve('.build/reference/ffmpeg');
const root=mkdtempSync(join(tmpdir(),'edge-imgdec-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
const isInput=(arg:string)=>/\.(tga|sgi|rgb|bw|ras|sun|rs|im1|im8|im24|im32|sunras|pcx|bin|TGA|PCX)$/.test(arg)&&!arg.startsWith('/')&&!arg.includes('/');
const inputArg=(arg:string,base:string)=>isInput(arg)||/%0?\d*d\.\w+$/.test(arg)&&!arg.startsWith('/')?join(base,arg):arg;
const put=(name:string,data:Uint8Array)=>{writeFileSync(join(root,name),data);return name;};
let serial=0;
/** Runs one command through Native and the port with the same output name; status, files and bytes must match. */
async function compare(args:readonly string[],output:string,global:readonly string[]=[]):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=`${global.join(' ')} ${args.join(' ')} ${output}`;
 mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
 const run=spawnSync(native,['-v','error','-nostdin','-y','-filter_threads','1',...global,...args.map(arg=>inputArg(arg,root)),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
 const result:ExecResult=await api.exec(['-y','-filter_threads','1',...global,...args.map(arg=>inputArg(arg,'/')),`/port/${id}/${output}`]);
 const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
 expect(listing(portDirectory),label).toEqual(listing(nativeDirectory));
 for(const file of listing(nativeDirectory))expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
}
/** Native exits with `status`; the port refuses before writing anything, with an explicit message. */
async function refused(args:readonly string[],output:string,message:RegExp,status=0):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','quiet','-nostdin','-y',...args.map(arg=>inputArg(arg,root)),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(status);
 const result=await api.exec(['-y',...args.map(arg=>inputArg(arg,'/')),`/port/${id}/${output}`]);
 expect(result.exitCode,args.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
 expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
 expect(readdirSync(join(root,'port',String(id)))).toEqual([]);
}
const md5=(name:string,extra:readonly string[]=[])=>compare([...extra,'-i',name,'-f','framemd5'],'out.md5');
/** Smooth and flat content (runs for the RLE coders) or noise. */
const pixels=(bytes:number,seed:number,kind:'bands'|'noise'='bands')=>kind==='noise'?noise(bytes,seed):Uint8Array.from({length:bytes},(_,i)=>(((i+seed)>>3)*29+seed)&0xff);

it('decodes Targa in every pixel format, orientation, interleave, colormap and RLE layout like Native',async()=>{
 let n=0;
 for(const [bpp,type] of [[8,3],[8,1],[15,2],[16,2],[24,2],[32,2]] as const)for(const rle of [false,true])for(const flags of [0,0x20,0x10,0x30,0x40,0x60,0x80,0xa0,0xc0,0x38])for(const [w,h] of [[13,7],[1,1],[64,5]] as const){
  const depth=(bpp+1)>>3,palette=type===1;
  const spec={width:w,height:h,bpp,imageType:type,rle,flags,pixels:pixels(w*h*depth,w+flags,n%3===0?'noise':'bands'),footer:n%2===0,maxRun:n%4===0?5:128,...(palette?{colors:256,csize:24,colormap:pixels(768,7,'noise')}:{})};
  await md5(put(`t${n++}.tga`,writeTarga(spec)),['-f','image2','-c:v','targa']);
 }
 // Colormaps: 32-bit (with alpha), 16/15-bit (left bit replication), offsets and partial ranges, an identifier.
 for(const [csize,first,colors] of [[32,0,256],[16,0,256],[15,3,20],[24,200,56],[24,0,1],[32,255,1]] as const){
  const entry=csize===32?4:csize===24?3:2;
  for(const rle of [false,true])await md5(put(`tp${n++}.tga`,writeTarga({width:9,height:5,bpp:8,imageType:1,rle,firstColor:first,colors,csize,colormap:pixels(colors*entry,csize,'noise'),pixels:pixels(45,first,'noise'),id:Uint8Array.of(1,2,3)})),['-f','image2']);
 }
 // A colormap on a true-colour or grey picture is skipped; colormap fields without a colormap type are ignored.
 await md5(put(`tc${n++}.tga`,writeTarga({width:6,height:4,bpp:24,imageType:2,colors:4,csize:24,colormap:pixels(12,1),pixels:pixels(72,2)})),['-f','image2']);
 await md5(put(`tc${n++}.tga`,writeTarga({width:6,height:4,bpp:8,imageType:3,colors:4,csize:16,colormap:pixels(8,1),pixels:pixels(24,2)})),['-f','image2']);
 await md5(put(`tc${n++}.tga`,writeTarga({width:6,height:4,bpp:24,imageType:2,colormapType:0,firstColor:9,colors:9,csize:9,pixels:pixels(72,3)})),['-f','image2']);
 // A pal8 picture without a colormap: every entry stays zero in the first (fresh) buffer.
 await md5(put(`tz${n++}.tga`,writeTarga({width:6,height:4,bpp:8,imageType:1,pixels:pixels(24,4)})),['-f','image2']);
 // The last raw packet cut short: the image ends with pixels of the fresh (zeroed) buffer.
 const cut=writeTarga({width:8,height:4,bpp:24,imageType:2,rle:true,pixels:pixels(96,5,'noise'),maxRun:32});
 await md5(put(`tt${n++}.tga`,cut.subarray(0,cut.length-7)),['-f','image2']);
},1800000);

it('reports Targa decoding errors with Native statuses, -xerror and the codec parameters of failed pictures',async()=>{
 const good=writeTarga({width:8,height:4,bpp:24,imageType:2,pixels:pixels(96,1)});
 const cases:Record<string,Uint8Array>={
  short:good.subarray(0,10),bpp7:writeTarga({width:4,height:2,bpp:7,imageType:2,pixels:pixels(8,1)}),
  raw:good.subarray(0,good.length-5),rlerun:writeTarga({width:8,height:4,bpp:24,imageType:2,rle:true,pixels:pixels(96,1)}).subarray(0,30),
  palette:writeTarga({width:4,height:2,bpp:8,imageType:1,firstColor:250,colors:10,csize:24,colormap:pixels(30,1),pixels:pixels(8,1)}),
  csize:writeTarga({width:4,height:2,bpp:8,imageType:1,colors:4,csize:8,colormap:pixels(8,1),pixels:pixels(8,1)}),
  mapshort:writeTarga({width:4,height:2,bpp:8,imageType:1,colors:200,csize:32,colormap:pixels(400,1),pixels:pixels(0,1)}),
  zero:writeTarga({width:0,height:2,bpp:24,imageType:2,pixels:new Uint8Array(0)}),
  // An RLE packet longer than the rest of the picture.
  overrun:Uint8Array.from([...writeTarga({width:2,height:1,bpp:8,imageType:3,pixels:new Uint8Array(0)}),0x83,9]),
 };
 for(const [name,data] of Object.entries(cases)){
  put(`e-${name}.tga`,data);
  await md5(`e-${name}.tga`,['-f','image2']);
  await compare(['-xerror','-f','image2','-i',`e-${name}.tga`,'-f','framecrc'],'out.crc');
 }
 // A sequence whose first picture fails: the parameters it left describe the stream.
 put('q1.tga',cases.raw!);put('q2.tga',good);put('q3.tga',cases.bpp7!);
 await compare(['-f','image2','-start_number','1','-i','q%d.tga','-f','framemd5'],'out.md5');
 await compare(['-f','image2','-start_number','1','-i','q%d.tga','-c','copy','-f','framecrc'],'out.crc');
 await compare(['-max_error_rate','0.1','-f','image2','-start_number','1','-i','q%d.tga','-f','framecrc'],'out.crc');
},600000);

it('decodes SGI grey, RGB and RGBA at 8 and 16 bits, verbatim and RLE, like Native',async()=>{
 let n=0;
 for(const channels of [1,3,4])for(const bytes of [1,2] as const)for(const rle of [false,true])for(const [w,h] of [[13,7],[1,1],[130,3]] as const){
  const planes=Array.from({length:channels},(_,c)=>pixels(w*h*bytes,c*11+w,(n+c)%3===0?'noise':'bands'));
  const data=writeSgi({width:w,height:h,channels,bytesPerChannel:bytes,rle,planes,maxRun:n%2?127:6});
  await md5(put(`s${n}.sgi`,data));
  await compare(['-f','sgi_pipe','-i',`s${n}.sgi`,'-f','rawvideo'],'out.raw');
  n++;
 }
 // Dimension 3 for grey and 2 for colour are accepted as they are.
 await md5(put('sd1.sgi',writeSgi({width:5,height:3,channels:1,bytesPerChannel:1,rle:false,dimension:3,planes:[pixels(15,1)]})));
 await md5(put('sd2.sgi',writeSgi({width:5,height:3,channels:3,bytesPerChannel:1,rle:true,dimension:2,planes:[pixels(15,1),pixels(15,2),pixels(15,3)]})));
},1800000);

it('reports SGI decoding errors with Native statuses',async()=>{
 const good=writeSgi({width:6,height:4,channels:3,bytesPerChannel:1,rle:true,planes:[pixels(24,1),pixels(24,2),pixels(24,3)]});
 const raw=writeSgi({width:6,height:4,channels:1,bytesPerChannel:2,rle:false,planes:[pixels(48,1)]});
 const mutate=(data:Uint8Array,at:number,bytes:readonly number[])=>{const copy=data.slice();copy.set(bytes,at);return copy;};
 const cases:Record<string,Uint8Array>={
  short:good.subarray(0,400),magic:mutate(good,0,[1,0xdb]),bpc:mutate(good,3,[3]),dimension:mutate(good,4,[0,1]),channels:mutate(good,10,[0,2]),
  zero:mutate(good,6,[0,0]),raw:raw.subarray(0,raw.length-1),table:good.subarray(0,512+40),rowcount:mutate(good,512+96,[0x7f]),
  // An offset past the end (clamped), an early zero count and a row offset of 2^31 (an int: clamped to 0).
  offset:mutate(good,512,[0,0,0xff,0xff]),early:mutate(good,512+96,[0]),negative:mutate(good,512,[0x80,0,0,0]),
 };
 for(const [name,data] of Object.entries(cases)){
  put(`e-${name}.sgi`,data);
  await md5(`e-${name}.sgi`,['-f','image2']);
  await compare(['-xerror','-f','sgi_pipe','-i',`e-${name}.sgi`,'-f','framecrc'],'out.crc');
 }
},600000);

it('decodes Sun Raster depths, colormaps, RGB order and byte encoding like Native',async()=>{
 let n=0;
 const rows=(w:number,h:number,depth:number,seed:number)=>{const len=(depth*w+7)>>3,alen=len+(len&1);return pixels(alen*h,seed,seed%2?'noise':'bands');};
 for(const type of [1,2,3,0])for(const [w,h] of [[13,7],[1,1],[66,4],[8,3]] as const){
  for(const depth of [1,8,24,32])await md5(put(`r${n++}.ras`,writeSunrast({width:w,height:h,depth,type,rows:rows(w,h,depth,n)})));
  for(const [depth,entries] of [[1,2],[4,16],[8,256],[8,100],[1,256],[4,3]] as const){
   const map=pixels(3*entries,depth+entries,'noise');
   await md5(put(`rm${n++}.ras`,writeSunrast({width:w,height:h,depth,type,colormap:map,rows:rows(w,h,depth,n)})));
  }
  // A useless colormap on a true-colour picture.
  await md5(put(`ru${n++}.ras`,writeSunrast({width:w,height:h,depth:24,type,colormap:pixels(30,3),rows:rows(w,h,24,n)})));
 }
 // Byte encoding: runs across scanlines, the padding byte, literal escapes and an escape at the very end (padding reads).
 const encoded=(body:readonly number[],w:number,h:number,depth=8)=>Uint8Array.from([...writeSunrast({width:w,height:h,depth,type:2,rows:new Uint8Array(0)}).subarray(0,32),...body]);
 await md5(put('rb1.ras',encoded([0x80,20,7,0x80,0,1,2,3,0x80,255,9],5,3)));
 await md5(put('rb2.ras',encoded([1,2,3,4,5,6,0x80],3,3)));
 await md5(put('rb3.ras',encoded([1,2,3,4,5,6,0x80,4],3,3)));
 await md5(put('rb4.ras',encoded([0x80,100,0x11],6,4)));
 // Truncated data: the first (fresh, zeroed) buffer shows the rows never written.
 const full=writeSunrast({width:10,height:6,depth:24,type:1,rows:rows(10,6,24,9)});
 await md5(put('rt1.ras',full.subarray(0,full.length-40)));
 const rle=writeSunrast({width:10,height:6,depth:8,type:2,rows:rows(10,6,8,4)});
 await md5(put('rt2.ras',rle.subarray(0,rle.length-10)));
 // Probed under any name, through the declared pipe, and stream copied.
 await md5('r0.ras');await compare(['-f','sunrast_pipe','-i','rm5.ras','-f','rawvideo'],'out.raw');
 put('raster.bin',readFileSync(join(root,'rm6.ras')));await md5('raster.bin');
 await compare(['-i','r3.ras','-c','copy','-f','framecrc'],'out.crc');
},1800000);

it('reports Sun Raster decoding errors with Native statuses',async()=>{
 const good=writeSunrast({width:6,height:4,depth:8,type:1,rows:pixels(24,1)});
 const header=(fields:Partial<Record<'w'|'h'|'depth'|'type'|'maptype'|'maplength',number>>,body:Uint8Array=pixels(64,2))=>{
  const copy=Uint8Array.from([...good.subarray(0,32),...body]);const view=new DataView(copy.buffer);
  const at={w:4,h:8,depth:12,type:20,maptype:24,maplength:28} as const;for(const [key,value] of Object.entries(fields))view.setUint32(at[key as keyof typeof at],value>>>0);
  return copy;
 };
 const cases:Record<string,Uint8Array>={
  short:good.subarray(0,31),magic:header({}).map((v,i)=>i===0?0x58:v),experimental:header({type:0xffff}),tiff:header({type:4}),iff:header({type:5}),type6:header({type:6}),
  rawmap:header({maptype:2}),map3:header({maptype:3}),maplength:header({maplength:769}),mapmod:header({maptype:1,maplength:10}),
  depth:header({depth:16}),depth4:header({depth:4}),zero:header({w:0}),huge:header({w:0x80000000}),data:header({w:60,h:60}),
 };
 for(const [name,data] of Object.entries(cases)){
  put(`e-${name}.ras`,data);
  await md5(`e-${name}.ras`,['-f','image2']);
  await compare(['-xerror','-f','sunrast_pipe','-i',`e-${name}.ras`,'-f','framecrc'],'out.crc');
 }
},600000);

it('decodes PCX packed, planar, 8-bit and 24-bit pictures, compressed and not, like Native',async()=>{
 let n=0;
 const vga=pixels(768,77,'noise'),ega=pixels(48,5,'noise');
 for(const [bits,planes] of [[8,3],[8,1],[1,1],[2,1],[4,1],[1,2],[1,3],[1,4]] as const)for(const compressed of [true,false])for(const [w,h] of [[13,7],[1,1],[70,3]] as const)for(const pad of [0,2]){
  const bytesPerLine=((w*bits+7)>>3)+pad;
  const spec={width:w,height:h,bitsPerPixel:bits,planes,bytesPerLine,compressed,scanlines:pixels(bytesPerLine*planes*h,n,n%2?'noise':'bands'),headerPalette:ega,hdpi:[72,300,0,1][n%4]!,vdpi:[72,150,1,0][n%4]!,version:n%6,...(bits===8&&planes===1?{palette:vga}:{})};
  await md5(put(`p${n}.pcx`,writePcx(spec)));
  n++;
 }
 // Origins, a short VGA palette tail, image data longer than its scanlines (the palette is found from the end).
 await md5(put('po.pcx',writePcx({width:5,height:3,xmin:7,ymin:100,bitsPerPixel:8,planes:3,bytesPerLine:6,scanlines:pixels(54,1)})));
 const vgaFile=writePcx({width:6,height:3,bitsPerPixel:8,planes:1,bytesPerLine:6,scanlines:pixels(18,2),palette:vga});
 await md5(put('pv.pcx',Uint8Array.from([...vgaFile.subarray(0,vgaFile.length-769),9,9,9,...vgaFile.subarray(vgaFile.length-769)])));
 // A reserved byte drops pcx_probe to 12: a .pcx name is read by image2 (its head probe picks pcx again).
 await md5(put('pr.pcx',writePcx({width:6,height:3,bitsPerPixel:8,planes:3,bytesPerLine:6,reservedByte:5,scanlines:pixels(54,3)})));
 // A scanline cut short reuses bytes of the previous row.
 const cut=writePcx({width:8,height:3,bitsPerPixel:8,planes:3,bytesPerLine:8,compressed:false,scanlines:pixels(72,4,'noise')});
 await md5(put('pc.pcx',cut.subarray(0,cut.length-5)));
 await compare(['-f','pcx_pipe','-i','p0.pcx','-f','rawvideo'],'out.raw');
 put('paint.bin',readFileSync(join(root,'p3.pcx')));await md5('paint.bin');
 await compare(['-i','p5.pcx','-c','copy','-f','framemd5'],'out.md5');
 await compare(['-i','p6.pcx','-c','copy','-f','image2pipe'],'out.bin');
},1800000);

it('reports PCX decoding errors with Native statuses',async()=>{
 const good=writePcx({width:6,height:4,bitsPerPixel:8,planes:3,bytesPerLine:6,scanlines:pixels(72,1)});
 const mutate=(data:Uint8Array,at:number,bytes:readonly number[])=>{const copy=data.slice();copy.set(bytes,at);return copy;};
 const cases:Record<string,Uint8Array>={
  short:good.subarray(0,127),magic:mutate(good,0,[11]),version:mutate(good,1,[6]),dims:mutate(good,8,[0,0,0,0]).map((v,i)=>i===4?5:v),
  corrupt:mutate(good,66,[2,0]),raw:mutate(good,2,[0]).subarray(0,140),rawrow:mutate(good,2,[0]).subarray(0,128+18+10),format:mutate(good,65,[2]),bits:mutate(good,3,[16]),
  truncated:good.subarray(0,131),empty:good.subarray(0,128),
 };
 for(const [name,data] of Object.entries(cases)){
  put(`e-${name}.pcx`,data);
  await md5(`e-${name}.pcx`,['-f','image2']);
  await compare(['-xerror','-f','pcx_pipe','-i',`e-${name}.pcx`,'-f','framecrc'],'out.crc');
 }
},600000);

it('reads image2 sequences of every codec, probed and declared names, and stream copies like Native',async()=>{
 for(let i=1;i<=3;i++){
  put(`seq${i}.tga`,writeTarga({width:7,height:5,bpp:32,imageType:2,rle:i%2===1,pixels:pixels(140,i)}));
  put(`seq${i}.sgi`,writeSgi({width:7,height:5,channels:4,bytesPerChannel:1,rle:i%2===0,planes:[0,1,2,3].map(c=>pixels(35,i+c))}));
  put(`seq${i}.ras`,writeSunrast({width:7,height:5,depth:8,type:i,colormap:pixels(768,9),rows:pixels(40,i)}));
  put(`seq${i}.pcx`,writePcx({width:8,height:5,bitsPerPixel:8,planes:1,bytesPerLine:8,scanlines:pixels(40,i),palette:pixels(768,9)}));
 }
 for(const ext of ['tga','sgi','ras','pcx']){
  await compare(['-start_number','1','-i',`seq%d.${ext}`,'-f','framemd5'],'out.md5');
  await compare(['-framerate','7','-start_number','1','-i',`seq%d.${ext}`,'-f','framecrc'],'out.crc');
  await compare(['-start_number','1','-i',`seq%d.${ext}`,'-c','copy','-f','framecrc'],'out.crc');
  await compare(['-start_number','1','-i',`seq%d.${ext}`,'-c','copy','-f','image2pipe'],'out.bin');
  await compare(['-start_number','1','-i',`seq%d.${ext}`,'-frames:v','2','-f','rawvideo'],'out.raw');
 }
 // Undeclared single files: .tga through image2 (no probe), the others through their pipe probes.
 for(const ext of ['tga','sgi','ras','pcx'])await md5(`seq2.${ext}`);
 put('upper.TGA',readFileSync(join(root,'seq1.tga')));await md5('upper.TGA');
 put('seq1.sun',readFileSync(join(root,'seq1.ras')));await md5('seq1.sun');
 await compare(['-f','sgi_pipe','-framerate','10','-i','seq1.sgi','-f','framemd5'],'out.md5');
 await compare(['-f','pcx_pipe','-c:v','pcx','-i','seq1.pcx','-c:v','rawvideo','-f','rawvideo'],'out.raw');
 // A concatenation through a pipe demuxer is one packet: the first picture decodes.
 put('two.sgi',Uint8Array.from([...readFileSync(join(root,'seq1.sgi')),...readFileSync(join(root,'seq2.sgi'))]));
 await md5('two.sgi');
 await compare(['-i','two.sgi','-c','copy','-f','framecrc'],'out.crc');
},900000);

it('refuses pictures whose Native output shows uninitialised or reused memory, and unported options',async()=>{
 // A truncated repeat packet repeats stack bytes; a later truncated picture shows a reused buffer.
 const repeat=writeTarga({width:4,height:1,bpp:24,imageType:2,rle:true,pixels:new Uint8Array(0)});
 put('u1.tga',Uint8Array.from([...repeat,0x83,1]));
 await refused(['-f','image2','-i','u1.tga','-f','framecrc'],'out.crc',/uninitialised stack/);
 put('u2.tga',writeTarga({width:4,height:2,bpp:24,imageType:0,pixels:new Uint8Array(0)}));
 await refused(['-f','image2','-i','u2.tga','-f','framecrc'],'out.crc',/without image data/);
 const full=writeSunrast({width:10,height:6,depth:24,type:1,rows:pixels(180,1)});
 put('v1.ras',full);put('v2.ras',full.subarray(0,full.length-40));
 await refused(['-start_number','1','-i','v%d.ras','-f','framecrc'],'out.crc',/after the first with pixels it does not write/);
 put('w1.ras',writeSunrast({width:10,height:6,depth:1,type:1,colormap:pixels(6,1),rows:pixels(8,1)}));
 await refused(['-i','w1.ras','-f','framecrc'],'out.crc',/uninitialised temporary/);
 // pcx: a 1-bit palette after a 256-entry one leaves 254 entries of the reused palette buffer.
 put('x1.pcx',writePcx({width:8,height:2,bitsPerPixel:8,planes:1,bytesPerLine:8,scanlines:pixels(16,1),palette:pixels(768,2)}));
 put('x2.pcx',writePcx({width:8,height:2,bitsPerPixel:1,planes:1,bytesPerLine:2,scanlines:pixels(4,1)}));
 await refused(['-start_number','1','-i','x%d.pcx','-f','framecrc'],'out.crc',/palette entries of earlier packets/);
 const vga=writePcx({width:8,height:2,bitsPerPixel:8,planes:1,bytesPerLine:8,scanlines:pixels(16,1),palette:pixels(768,2)});
 put('y1.pcx',vga.subarray(0,700));
 await refused(['-i','y1.pcx','-f','framecrc'],'out.crc',/too short for its 256-colour palette/);
 put('y2.pcx',Uint8Array.from([...vga.subarray(0,vga.length-769),13,...vga.subarray(vga.length-768)]));
 await refused(['-i','y2.pcx','-f','framecrc'],'out.crc',/palette marker/);
 put('y3.pcx',writePcx({width:8,height:1,bitsPerPixel:8,planes:3,bytesPerLine:8,compressed:false,scanlines:pixels(24,1)}).subarray(0,140));
 await refused(['-i','y3.pcx','-f','framecrc'],'out.crc',/uninitialised scanline/);
 put('z.tga',Uint8Array.from([0,7,99,...new Uint8Array(40)]));
 await refused(['-i','z.tga','-f','framecrc'],'out.crc',/\.tga input whose header/,69);
 put('o.sgi',writeSgi({width:7,height:5,channels:1,bytesPerChannel:1,rle:false,planes:[pixels(35,1)]}));
 put('o.pcx',writePcx({width:8,height:5,bitsPerPixel:8,planes:3,bytesPerLine:8,scanlines:pixels(120,1)}));
 for(const option of ['-pixel_format','-video_size','-frame_size'])await refused(['-f','sgi_pipe',option,'1','-i','o.sgi','-f','framecrc'],'out.crc',new RegExp(`sgi_pipe ${option}`),option==='-frame_size'?69:234);
 await refused(['-f','pcx_pipe','-c:v','targa','-i','o.pcx','-f','framecrc'],'out.crc',/pcx_pipe input with the targa decoder/,69);
},600000);
