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
import {ASCII,BYTE,LONG,RATIONAL,SHORT,baseline,lzwTiff,noise,packBits,writeTiff} from '../helpers/tiff-synth.js';
import type {TiffEntry} from '../helpers/tiff-synth.js';
pinnedReference();
const native=resolve('.build/reference/ffmpeg');
const fixtures=resolve('tests/fixtures/tiff');
const root=mkdtempSync(join(tmpdir(),'edge-tiff-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
for(const file of readdirSync(fixtures))if(file.endsWith('.tif'))copyFileSync(join(fixtures,file),join(root,file));
const manifest=JSON.parse(readFileSync(join(fixtures,'manifest.json'),'utf8')) as {files:Record<string,{description:string}>};
const FIXTURES=Object.keys(manifest.files).sort();
const isInput=(arg:string)=>/\.(tiff?|bin)$/i.test(arg)&&!arg.startsWith('/')&&!arg.includes('/');
const inputArg=(arg:string,base:string)=>isInput(arg)||/%0?\d*d\.tiff?$/.test(arg)&&!arg.startsWith('/')?join(base,arg):arg;
const put=(name:string,data:Uint8Array)=>writeFileSync(join(root,name),data);
let serial=0;
/** Runs one command through Native and the port with the same output name; status, files and bytes must match. */
async function compare(args:readonly string[],output:string,global:readonly string[]=[]):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=`${global.join(' ')} ${args.join(' ')} ${output}`;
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
/** Sub-byte samples packed MSB first, rows padded to a byte. */
const pack=(values:readonly number[],width:number,bits:number)=>{const rowBytes=(width*bits+7)>>3,rows=values.length/width,out=new Uint8Array(rowBytes*rows);for(let y=0;y<rows;y++)for(let x=0;x<width;x++){const bit=x*bits;out[y*rowBytes+(bit>>3)]!|=values[y*width+x]!<<(8-bits-(bit&7));}return out;};
const ramp=(count:number,modulo:number,seed=0)=>Array.from({length:count},(_,i)=>(i*7+seed+(i>>3))%modulo);
const palette=(entries:number)=>{const values:number[]=[];for(let c=0;c<3;c++)for(let i=0;i<entries;i++)values.push(((i*(c*37+11)+c*4000)*257)&0xffff);return values;};

it('decodes every libtiff-written and reference-written fixture to framemd5 like Native',async()=>{
 for(const file of FIXTURES)await compare(['-i',file,'-f','framemd5'],'out.md5');
 expect(FIXTURES.length).toBe(118);
},1800000);

it('decodes through the probed and the declared tiff_pipe demuxer to rawvideo, framecrc and stream copy',async()=>{
 for(const file of ['rgb24-lzw2.tif','rgba64le-be.tif','gray16le-be-lzw2.tif','pal8-fo2-pb.tif','monob-lzw.tif','rgb24-sep-lzw2.tif','ya16le-pb.tif','rgb48le-be-lzw2.tif'])await compare(['-i',file,'-f','rawvideo'],'out.raw');
 for(const file of ['rgba-r3.tif','ya8-lzw.tif','gray-fo2-raw.tif'])await compare(['-i',file,'-f','framecrc'],'out.crc');
 for(const file of ['rgb24-pb.tif','gray-tile.tif','rgba-sep.tif'])await compare(['-f','tiff_pipe','-i',file,'-f','framemd5'],'out.md5');
 await compare(['-f','tiff_pipe','-framerate','10','-i','rgb24-lzw.tif','-f','framemd5'],'out.md5');
 await compare(['-f','tiff_pipe','-c:v','tiff','-i','rgba-be.tif','-c:v','rawvideo','-f','rawvideo'],'out.raw');
 await compare(['-i','gray16le-lzw2.tif','-map','0:v','-bitexact','-f','framemd5'],'out.md5');
 await compare(['-i','rgb24-r3.tif','-frames:v','1','-f','framecrc'],'out.crc');
 await compare(['-i','rgb24-lzw.tif','-c','copy','-f','framemd5'],'out.md5');
 await compare(['-i','pal8-be.tif','-c','copy','-f','image2pipe'],'out.bin');
 await compare(['-f','tiff_pipe','-i','rgba64le-lzw2.tif','-c','copy','-f','rawvideo'],'out.bin');
 // Content probing does not depend on the name; a concatenation is one packet (the first file decodes).
 copyFileSync(join(fixtures,'rgba-lzw2.tif'),join(root,'picture.bin'));
 await compare(['-i','picture.bin','-f','framemd5'],'out.md5');
 put('two.tif',Buffer.concat([readFileSync(join(fixtures,'rgb24-pb.tif')),readFileSync(join(fixtures,'gray-lzw.tif'))]));
 await compare(['-i','two.tif','-f','framemd5'],'out.md5');
 await compare(['-i','two.tif','-c','copy','-f','framecrc'],'out.crc');
 copyFileSync(join(fixtures,'ya8-be.tif'),join(root,'upper.TIFF'));
 await compare(['-i','upper.TIFF','-f','framemd5'],'out.md5');
},600000);

it('decodes TIFF through the image2 demuxer: single files, numbered sequences and stream copy',async()=>{
 const sequence=['rgb24-pb.tif','rgb24-lzw2.tif','rgb24-be.tif','rgb24-r3.tif','rgb24-fo2-lzw.tif'];
 sequence.forEach((file,index)=>copyFileSync(join(fixtures,file),join(root,`seq${String(index+1).padStart(3,'0')}.tif`)));
 ['gray-pb.tif','gray-lzw2.tif'].forEach((file,index)=>copyFileSync(join(fixtures,file),join(root,`g${index}.tiff`)));
 await compare(['-f','image2','-i','rgba-lzw2.tif','-f','framemd5'],'out.md5');
 await compare(['-f','image2','-i','monob-pb.tif','-f','rawvideo'],'out.raw');
 await compare(['-i','seq%03d.tif','-f','framemd5'],'out.md5');
 await compare(['-f','image2','-framerate','12','-i','seq%03d.tif','-f','rawvideo'],'out.raw');
 await compare(['-f','image2','-c:v','tiff','-i','rgb48le-lzw.tif','-f','framecrc'],'out.crc');
 await compare(['-i','seq%03d.tif','-c','copy','-f','framemd5'],'out.md5');
 await compare(['-i','seq%03d.tif','-c','copy','-f','image2pipe'],'out.bin');
 await compare(['-i','g%d.tiff','-f','framemd5'],'out.md5');
 await compare(['-start_number','2','-i','seq%03d.tif','-frames:v','2','-f','framecrc'],'out.crc');
},600000);

it('decodes synthesized layouts: sub-byte palettes and grey, WhiteIsZero, 12-bit grey, planar 16-bit, predictors',async()=>{
 const files:Record<string,Uint8Array>={};
 for(const bits of [1,2,4,8])for(const le of [true,false]){
  const width=13,height=5,values=ramp(width*height,1<<bits,bits),data=bits===8?Uint8Array.from(values):pack(values,width,bits),rowBytes=(width*bits+7)>>3;
  files[`pal${bits}-${le?'le':'be'}.tif`]=writeTiff(le,[{entries:baseline({width,height,bits:[bits],photometric:3,palette:palette(1<<bits)}),strips:[data]}]);
  files[`grey${bits}-${le?'le':'be'}-pb.tif`]=writeTiff(le,[{entries:baseline({width,height,bits:[bits],photometric:1,compression:0x8005}),strips:[packBits(data,rowBytes)]}]);
  files[`white${bits}-${le?'le':'be'}-lzw.tif`]=writeTiff(le,[{entries:baseline({width,height,bits:[bits],photometric:0,compression:5}),strips:[lzwTiff(data)]}]);
  files[`palwhite${bits}-${le?'le':'be'}.tif`]=writeTiff(le,[{entries:baseline({width,height,bits:[bits],photometric:0,palette:palette(1<<bits),rowsPerStrip:2}),strips:[data.subarray(0,rowBytes*2),data.subarray(rowBytes*2,rowBytes*4),data.subarray(rowBytes*4)]}]);
  files[`palfo2-${bits}-${le?'le':'be'}-pb.tif`]=writeTiff(le,[{entries:baseline({width,height,bits:[bits],photometric:3,palette:palette(1<<bits),compression:0x8005,fillOrder:2}),strips:[packBits(data,rowBytes)]}]);
  files[`palfo2-${bits}-${le?'le':'be'}-lzw.tif`]=writeTiff(le,[{entries:baseline({width,height,bits:[bits],photometric:3,palette:palette(1<<bits),compression:5,fillOrder:2}),strips:[lzwTiff(data.map(byte=>{let r=0;for(let b=0;b<8;b++)if(byte&(1<<b))r|=0x80>>b;return r;}))]}]);
 }
 // A short palette (entries past it keep the decoder's zeroed palette) and BYTE/LONG palette types.
 files['pal8-short.tif']=writeTiff(true,[{entries:baseline({width:9,height:4,bits:[8],photometric:3,palette:palette(16)}),strips:[Uint8Array.from(ramp(36,20))]}]);
 files['pal4-byte.tif']=writeTiff(false,[{entries:[...baseline({width:9,height:4,bits:[4],photometric:3}),{tag:0x140,type:BYTE,value:palette(16).map(v=>v>>8)}],strips:[pack(ramp(36,16),9,4)]}]);
 files['pal4-long.tif']=writeTiff(true,[{entries:[...baseline({width:9,height:4,bits:[4],photometric:3}),{tag:0x140,type:LONG,value:palette(16).map(v=>v*65536+v)}],strips:[pack(ramp(36,16),9,4)]}]);
 // 12-bit grey (unpack_gray), WhiteIsZero 16-bit and RGB, planar 16-bit with and without alpha, predictors on 16-bit samples.
 for(const le of [true,false]){
  const tag=le?'le':'be',w=11,h=6,samples=noise(w*h*8,le?3:4);
  files[`grey12-${tag}.tif`]=writeTiff(le,[{entries:baseline({width:w,height:h,bits:[12],photometric:1,rowsPerStrip:4}),strips:[samples.subarray(0,((w*12+7)>>3)*4),samples.subarray(100,100+((w*12+7)>>3)*2)]}]);
  files[`grey12-${tag}-lzw2.tif`]=writeTiff(le,[{entries:baseline({width:w,height:h,bits:[12],photometric:1,compression:5,predictor:2}),strips:[lzwTiff(samples.subarray(0,((w*12+7)>>3)*h))]}]);
  files[`white16-${tag}.tif`]=writeTiff(le,[{entries:baseline({width:w,height:h,bits:[16],photometric:0}),strips:[samples.subarray(0,w*h*2)]}]);
  files[`whitergb-${tag}-pb.tif`]=writeTiff(le,[{entries:baseline({width:w,height:h,bits:[8,8,8],photometric:0,compression:0x8005}),strips:[packBits(samples.subarray(0,w*h*3),w*3)]}]);
  files[`planar16-${tag}.tif`]=writeTiff(le,[{entries:baseline({width:w,height:h,bits:[16,16,16],photometric:2,planar:true}),strips:[0,1,2].map(p=>samples.subarray(p*w*h*2,(p+1)*w*h*2))}]);
  files[`planar16a-${tag}-lzw2.tif`]=writeTiff(le,[{entries:baseline({width:w,height:h,bits:[16,16,16,16],photometric:2,planar:true,compression:5,predictor:2,rowsPerStrip:3}),strips:[0,1,2,3,4,5,6,7].map(p=>lzwTiff(samples.subarray(p*w*3*2,(p+1)*w*3*2)))}]);
  files[`planar8a-${tag}.tif`]=writeTiff(le,[{entries:baseline({width:w,height:h,bits:[8,8,8,8],photometric:2,planar:true,predictor:2}),strips:[0,1,2,3].map(p=>samples.subarray(p*w*h,(p+1)*w*h))}]);
  files[`rgba64-${tag}-pred.tif`]=writeTiff(le,[{entries:baseline({width:w,height:h,bits:[16,16,16,16],photometric:2,predictor:2}),strips:[samples.subarray(0,w*h*8)]}]);
  files[`ya16-${tag}-pred3.tif`]=writeTiff(le,[{entries:baseline({width:w,height:h,bits:[16,16],photometric:1,predictor:3}),strips:[samples.subarray(0,w*h*4)]}]);
 }
 // Resolution tags give the sample aspect ratio (set_sar); unknown photometric absent; the 8 KiB strip default.
 files['sar.tif']=writeTiff(true,[{entries:baseline({width:10,height:3,bits:[8],photometric:1,extra:[{tag:0x11a,type:RATIONAL,value:[300,1]},{tag:0x11b,type:RATIONAL,value:[150,2]}]}),strips:[noise(30,9)]}]);
 files['sar-zero-den.tif']=writeTiff(false,[{entries:baseline({width:10,height:3,bits:[8,8,8],extra:[{tag:0x11a,type:RATIONAL,value:[72,0]},{tag:0x11b,type:RATIONAL,value:[4000000000,3]}]}),strips:[noise(90,9)]}]);
 files['nophotometric.tif']=writeTiff(true,[{entries:baseline({width:6,height:2,bits:[8,8]}),strips:[noise(24,5)]}]);
 files['onestrip-nosize.tif']=writeTiff(true,[{entries:[...baseline({width:7,height:3,bits:[8],photometric:1}),{tag:0x111,type:LONG,value:[8]}],strips:[noise(21,6)],stripTags:false}]);
 files['rps-zero.tif']=writeTiff(false,[{entries:baseline({width:7,height:3,bits:[8],photometric:1,rowsPerStrip:0}),strips:[noise(21,6)]}]);
 files['short-strip-types.tif']=writeTiff(true,[{entries:baseline({width:7,height:4,bits:[8],photometric:1,rowsPerStrip:2}),strips:[noise(14,1),noise(14,2)],stripTags:{offsets:0x111,sizes:0x117,type:SHORT}}]);
 files['ascii-and-unknown.tif']=writeTiff(true,[{entries:baseline({width:5,height:2,bits:[8],photometric:1,extra:[{tag:0x10e,type:ASCII,value:{bytes:new TextEncoder().encode('description text\0')}},{tag:0x131,type:ASCII,value:{bytes:Uint8Array.from([65,66,0])}},{tag:0x9999,type:SHORT,value:[1,2,3]},{tag:0x8769,type:LONG,value:[8]},{tag:0x8773,type:7,value:{bytes:noise(20,3)}}]}),strips:[noise(10,4)]}]);
 // A thumbnail IFD0 whose SubIFD holds the picture (decoded instead, as no subimage/thumbnail option is set).
 files['subifd.tif']=writeTiff(true,[{entries:[...baseline({width:4,height:2,bits:[8],photometric:1}),{tag:0xfe,type:LONG,value:[1]},{tag:0x14a,type:LONG,value:{ifd:1}}],strips:[noise(8,1)]},{entries:baseline({width:9,height:5,bits:[8,8,8],photometric:2}),strips:[noise(135,2)]}]);
 files['subifd-not-thumbnail.tif']=writeTiff(true,[{entries:[...baseline({width:4,height:2,bits:[8],photometric:1}),{tag:0x14a,type:LONG,value:{ifd:1}}],strips:[noise(8,1)]},{entries:baseline({width:9,height:5,bits:[8,8,8],photometric:2}),strips:[noise(135,2)]}]);
 files['multipage.tif']=writeTiff(false,[{entries:baseline({width:6,height:3,bits:[8],photometric:1}),strips:[noise(18,1)],next:1},{entries:baseline({width:5,height:2,bits:[8],photometric:1}),strips:[noise(10,2)]}]);
 for(const [name,data] of Object.entries(files)){put(name,data);await compare(['-i',name,'-f','framemd5'],'out.md5');}
 for(const name of ['pal2-be.tif','grey12-le.tif','planar16a-be-lzw2.tif','white16-le.tif','sar.tif'])await compare(['-f','image2','-i',name,'-f','rawvideo'],'out.raw');
},900000);

it('follows Native for broken files: decode errors, partial first pictures, tiles, error rate and -xerror',async()=>{
 const w=9,h=6,data=noise(w*h,77);
 const broken:Record<string,Uint8Array>={
  'bad-magic.tif':Uint8Array.from([0x49,0x49,43,0,8,0,0,0,0,0,0,0,0,0,0,0]),
  'ifd-past-end.tif':Uint8Array.from([0x4d,0x4d,0,42,0,0,1,0,0,0,0,0,0,0,0,0]),
  'tags-out-of-order.tif':writeTiff(true,[{entries:[{tag:0x101,type:LONG,value:[h]},{tag:0x100,type:LONG,value:[w]},{tag:0x106,type:SHORT,value:[1]}],strips:[data],unsorted:true}]),
  'bad-type-skipped.tif':writeTiff(true,[{entries:[...baseline({width:w,height:h,bits:[8],photometric:1}),{tag:0x140,type:0,value:[1,2,3]},{tag:0x141,type:99,value:[1]}],strips:[data]}]),
  'no-data.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:1})}]),
  'zero-width.tif':writeTiff(true,[{entries:baseline({width:0,height:h,bits:[8],photometric:1}),strips:[data]}]),
  'huge.tif':writeTiff(true,[{entries:baseline({width:70000,height:70000,bits:[8],photometric:1}),strips:[data]}]),
  'bpp-unsupported.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[10],photometric:1}),strips:[data]}]),
  'bpp-too-big.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[200],photometric:1}),strips:[data]}]),
  'spp-many.tif':writeTiff(true,[{entries:[...baseline({width:w,height:h,bits:[8],photometric:1}).filter(e=>e.tag!==0x115),{tag:0x115,type:SHORT,value:[6]}],strips:[data]}]),
  'unknown-compression.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:1,compression:9}),strips:[data]}]),
  'deflate.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:1,compression:32946}),strips:[data]}]),
  'adobe-deflate.tif':writeTiff(false,[{entries:baseline({width:w,height:h,bits:[8],photometric:1,compression:8}),strips:[data]}]),
  'lzma.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:1,compression:34925}),strips:[data]}]),
  'alpha-mask.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:4}),strips:[data]}]),
  'lab.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8,8,8],photometric:8}),strips:[noise(w*h*3,1)]}]),
  'photometric-unknown.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:77}),strips:[data]}]),
  'strip-past-end.tif':writeTiff(true,[{entries:[...baseline({width:w,height:h,bits:[8],photometric:1,rowsPerStrip:3}),{tag:0x111,type:LONG,value:[8,100000]},{tag:0x117,type:LONG,value:[27,27]}],strips:[data],stripTags:false}]),
  'tiled-and-strips.tif':writeTiff(true,[{entries:[...baseline({width:w,height:h,bits:[8],photometric:1}),{tag:0x142,type:LONG,value:[16]}],strips:[data]}]),
  'tiles-only.tif':writeTiff(false,[{entries:[...baseline({width:w,height:h,bits:[8,8,8],photometric:2}),{tag:0x142,type:LONG,value:[16]},{tag:0x143,type:LONG,value:[16]}],strips:[noise(16*16*3,4)],stripTags:{offsets:0x144,sizes:0x145}}]),
  'rps-subsampled.tif':writeTiff(true,[{entries:[...baseline({width:w,height:h,bits:[8],photometric:1,rowsPerStrip:3}),{tag:0x212,type:SHORT,value:[1,2]}],strips:[data.subarray(0,27),data.subarray(27)]}]),
  'subsampling-zero.tif':writeTiff(true,[{entries:[...baseline({width:w,height:h,bits:[8],photometric:1}),{tag:0x212,type:SHORT,value:[1,0]}],strips:[data]}]),
  'subifd-missing.tif':writeTiff(true,[{entries:[...baseline({width:4,height:2,bits:[8],photometric:1}),{tag:0xfe,type:LONG,value:[1]},{tag:0x14a,type:LONG,value:[4]}],strips:[noise(8,1)]}]),
  'icc-past-end.tif':writeTiff(true,[{entries:[...baseline({width:w,height:h,bits:[8],photometric:1}),{tag:0x8773,type:7,value:{bytes:noise(12,1)},count:100000}],strips:[data]}]),
  'palette-too-long.tif':writeTiff(true,[{entries:[...baseline({width:w,height:h,bits:[8],photometric:3}),{tag:0x140,type:SHORT,value:palette(300)}],strips:[data]}]),
  'palette-rational.tif':writeTiff(true,[{entries:[...baseline({width:w,height:h,bits:[8],photometric:3}),{tag:0x140,type:RATIONAL,value:Array.from({length:6},()=>1)}],strips:[data]}]),
  // Strips that fail to decode: the rows after them keep the zeroed frame buffer of the first picture.
  'raw-short-strip.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:1,rowsPerStrip:2}),strips:[data.subarray(0,18),data.subarray(18,30),data.subarray(36)]}]),
  'pb-overrun.tif':writeTiff(false,[{entries:baseline({width:w,height:h,bits:[8,8,8],photometric:2,compression:0x8005,rowsPerStrip:3}),strips:[packBits(noise(w*3*3,5),w*3),Uint8Array.from([127,1,2,3])]}]),
  'pb-short-run.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:0,compression:0x8005}),strips:[Uint8Array.from([0xfc,9,0x80,0x02,1,2,3,0xf0])]}]),
  'lzw-short.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:1,compression:5,predictor:2}),strips:[lzwTiff(data).subarray(0,20)]}]),
  'lzw-old-style.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:1,compression:5}),strips:[Uint8Array.from([0,1,2,3,4,5,6,7])]}]),
  'zero-strip.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[4],photometric:0,rowsPerStrip:3}),strips:[pack(ramp(27,16),w,4),new Uint8Array(0)]}]),
  'pal-fo2-raw.tif':writeTiff(true,[{entries:baseline({width:w,height:h,bits:[2],photometric:3,palette:palette(4),fillOrder:2}),strips:[pack(ramp(w*h,4),w,2)]}]),
 };
 for(const [name,file] of Object.entries(broken)){put(name,file);await compare([...name==='bad-magic.tif'?['-f','image2']:[],'-i',name,'-f','framemd5'],'out.md5');}
 // An undeclared .tif whose content tiff_probe does not claim: Native tries image2 with the tiff decoder.
 await refused(['-i','bad-magic.tif','-f','framemd5'],'out.md5',/tiff_probe does not claim/,69);
 for(const name of ['deflate.tif','raw-short-strip.tif','alpha-mask.tif','strip-past-end.tif','zero-width.tif']){
  await compare(['-f','image2','-i',name,'-f','rawvideo'],'out.raw');
  await compare(['-i',name,'-f','framecrc'],'out.crc',['-xerror']);
  await compare(['-i',name,'-f','framecrc'],'out.crc',['-max_error_rate','1']);
 }
 await compare(['-i','strip-past-end.tif','-c','copy','-f','framecrc'],'out.crc');
 // Failed pictures in a sequence: the first completed codec parameters describe the stream.
 put('fail1.tif',broken['strip-past-end.tif']!);put('fail2.tif',broken['deflate.tif']!);put('fail3.tif',writeTiff(false,[{entries:baseline({width:w,height:h,bits:[8],photometric:1}),strips:[noise(w*h,5)]}]));
 await compare(['-i','fail%d.tif','-f','framemd5'],'out.md5');
 await compare(['-i','fail%d.tif','-f','framemd5'],'out.md5',['-xerror']);
 put('only1.tif',broken['strip-past-end.tif']!);put('only2.tif',broken['bad-magic.tif']!);
 await compare(['-i','only%d.tif','-f','framemd5'],'out.md5');
 await compare(['-i','only%d.tif','-f','framemd5'],'out.md5',['-max_error_rate','1']);
},900000);

it('refuses JPEG, fax, YCbCr, CMYK, DNG, GeoTIFF, floats, orientation and state-dependent sequences before writing',async()=>{
 const w=8,h=4,data=noise(w*h*4,3);
 const make=(name:string,entries:TiffEntry[],strips:Uint8Array[]=[data])=>put(name,writeTiff(true,[{entries,strips}]));
 make('jpeg.tif',baseline({width:w,height:h,bits:[8,8,8],photometric:2,compression:7,rowsPerStrip:h}));
 make('ojpeg.tif',baseline({width:w,height:h,bits:[8,8,8],photometric:2,compression:6,rowsPerStrip:h}));
 make('g3.tif',baseline({width:w,height:h,bits:[1],photometric:0,compression:3}));
 make('g4.tif',baseline({width:w,height:h,bits:[1],photometric:0,compression:4}));
 make('rle.tif',baseline({width:w,height:h,bits:[1],photometric:0,compression:2}));
 make('ycbcr.tif',[...baseline({width:w,height:h,bits:[8,8,8],photometric:6,rowsPerStrip:h}),{tag:0x212,type:SHORT,value:[2,2]}]);
 make('cmyk.tif',baseline({width:w,height:h,bits:[8,8,8,8],photometric:5,rowsPerStrip:h}));
 make('cfa.tif',[...baseline({width:w,height:h,bits:[8],photometric:32803}),{tag:0x828e,type:BYTE,value:[0,1,1,2]}]);
 make('dng.tif',[...baseline({width:w,height:h,bits:[16],photometric:34892}),{tag:0xc612,type:BYTE,value:[1,4,0,0]}]);
 make('geotiff.tif',[...baseline({width:w,height:h,bits:[8],photometric:1}),{tag:0x87af,type:SHORT,value:[1,1,0,1,1024,0,1,1]}]);
 make('float.tif',baseline({width:w,height:h,bits:[32,32,32],photometric:2,rowsPerStrip:h}),[noise(w*h*12,1)]);
 make('orientation.tif',[...baseline({width:w,height:h,bits:[8],photometric:1}),{tag:0x112,type:SHORT,value:[6]}]);
 for(const [file,message] of [['jpeg.tif',/JPEG/],['ojpeg.tif',/JPEG/],['g3.tif',/fax/],['g4.tif',/fax/],['rle.tif',/fax/],['ycbcr.tif',/YCbCr/],['cmyk.tif',/CMYK/],['cfa.tif',/CFA/],['dng.tif',/DNG/],['geotiff.tif',/GeoTIFF/],['float.tif',/Floating point/],['orientation.tif',/Orientation/]] as const)
  await refused(['-i',file,'-f','framemd5'],'out.md5',message);
 // Without autorotation the stored orientation is decoded as it is.
 await compare(['-noautorotate','-i','orientation.tif','-f','framemd5'],'out.md5');
 // TiffContext keeps the palette of an earlier picture (a later 8-bit picture without one becomes pal8), and a
 // failed strip after the first picture shows the reused frame buffer: both depend on Native's frame threads.
 put('state1.tif',writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:3,palette:palette(256)}),strips:[noise(w*h,1)]}]));
 put('state2.tif',writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:1}),strips:[noise(w*h,2)]}]));
 await refused(['-i','state%d.tif','-f','framemd5'],'out.md5',/earlier pictures/);
 put('part1.tif',writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:1}),strips:[noise(w*h,1)]}]));
 put('part2.tif',writeTiff(true,[{entries:baseline({width:w,height:h,bits:[8],photometric:1,rowsPerStrip:2}),strips:[noise(w*2,1),noise(3,1)]}]));
 await refused(['-i','part%d.tif','-f','framemd5'],'out.md5',/does not write/);
 await refused(['-page','2','-i','multipage.tif','-f','framemd5'],'out.md5',/Unsupported/,69);
 await refused(['-f','tiff_pipe','-loop','1','-i','rgb24-pb.tif','-frames:v','2','-f','framemd5'],'out.md5',/-loop/);
 await refused(['-i','rgb24-pb.tif','-vf','vflip','-f','rawvideo'],'out.raw',/Unsupported output option/);
 await refused(['-i','rgb24-pb.tif','-f','tiff'],'out.tif',/explicit -f framecrc, framemd5 or rawvideo/,234);
},600000);

it('runs through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 copyFileSync(join(fixtures,'rgba-lzw2.tif'),join(cli,'in.tif'));copyFileSync(join(fixtures,'rgb48le-be-lzw2.tif'),join(cli,'in2.tiff'));
 for(const [index,command] of [['-i','in.tif','-f','framemd5','out.md5'],['-i','in2.tiff','-f','rawvideo','out.raw']].entries()){
  const name=command.at(-1)!,nativeName=`native-${index}-${name}`,edgeName=`edge-${index}-${name}`;
  const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>arg.startsWith('in')?join(cli,arg):arg),join(cli,nativeName)]);
  expect(reference.status).toBe(0);
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>arg.startsWith('in')?'/'+arg:arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
  expect(run.status,run.stderr+run.stdout).toBe(0);
  expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
 }
},300000);
