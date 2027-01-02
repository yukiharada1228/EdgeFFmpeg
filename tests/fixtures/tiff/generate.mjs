// Regenerates the libtiff-written TIFF fixtures and manifest.json. Run from the repository root:
//   node tests/fixtures/tiff/generate.mjs [path/to/tiffcp] [path/to/tiffinfo]
// The sources are raw pictures computed here and written by the pinned reference encoder (.build/reference/ffmpeg,
// -c:v tiff -compression_algo raw); libtiff's tiffcp (Homebrew libtiff 4.7.2 for the committed files) rewrites them
// with other byte orders, compressions, predictors, strip sizes, planar configurations, tiles and fill orders. Another
// libtiff can produce other bytes, which is why the files are committed and the manifest pins their SHA-256. The tests
// decode every file with the pinned reference at test time and compare the outputs byte for byte; layouts tiffcp does
// not write (2/4-bit palettes and grey, WhiteIsZero, broken strips, SubIFDs...) come from tests/helpers/tiff-synth.ts.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
const tiffcp=resolve(process.argv[2]??'/opt/homebrew/bin/tiffcp'),tiffinfo=resolve(process.argv[3]??'/opt/homebrew/bin/tiffinfo'),native=resolve('.build/reference/ffmpeg'),out=resolve('tests/fixtures/tiff');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
for(const file of readdirSync(out))if(/\.tiff?$/.test(file))rmSync(join(out,file));
const scratch=mkdtempSync(join(tmpdir(),'tiff-fixtures-'));
let version='';try{execFileSync(tiffcp,[],{encoding:'utf8',stdio:['ignore','pipe','pipe']});}catch(error){version=String(error.stderr).split('\n')[0]??'';}
const manifest={generator:'tests/fixtures/tiff/generate.mjs',encoder:version.trim()||'libtiff tiffcp',files:{}};
const width=31,height=19;
// 16-bit RGBA samples of a smooth picture with noise, reduced per format below.
let seed=0x2545f491;
const random=()=>{seed^=seed<<13;seed>>>=0;seed^=seed>>>17;seed^=seed<<5;seed>>>=0;return seed/4294967296;};
const sample=(x,y,c)=>{const base=[x/width,y/height,(x+y)/(width+height),1-x*y/(width*height)][c];return Math.max(0,Math.min(65535,Math.round(base*60000+random()*5000)));};
const pixels=[];for(let y=0;y<height;y++)for(let x=0;x<width;x++)pixels.push([0,1,2,3].map(c=>sample(x,y,c)));
function raw(format){
 const bytes=[];
 const w8=v=>bytes.push(v>>8),w16=v=>bytes.push(v&255,v>>8);
 if(format==='monob'){for(let y=0;y<height;y++)for(let x=0;x<width;x+=8){let b=0;for(let k=0;k<8;k++)if(x+k<width&&pixels[y*width+x+k][0]>32768)b|=0x80>>k;bytes.push(b);}return Buffer.from(bytes);}
 if(format==='pal8'){for(const p of pixels)bytes.push((p[0]>>13)*32+(p[1]>>13)*4+(p[2]>>14));for(let i=0;i<256;i++)bytes.push((i&3)*85,((i>>2)&7)*36,(i>>5)*36,255);return Buffer.from(bytes);}
 for(const p of pixels){
  switch(format){
   case 'rgb24':w8(p[0]);w8(p[1]);w8(p[2]);break;
   case 'rgba':w8(p[0]);w8(p[1]);w8(p[2]);w8(p[3]);break;
   case 'gray':w8(p[0]);break;
   case 'ya8':w8(p[0]);w8(p[3]);break;
   case 'gray16le':w16(p[0]);break;
   case 'ya16le':w16(p[0]);w16(p[3]);break;
   case 'rgb48le':w16(p[0]);w16(p[1]);w16(p[2]);break;
   case 'rgba64le':w16(p[0]);w16(p[1]);w16(p[2]);w16(p[3]);break;
  }
 }
 return Buffer.from(bytes);
}
const formats=['rgb24','rgba','gray','ya8','gray16le','ya16le','rgb48le','rgba64le','monob','pal8'];
const sources={};
for(const format of formats){
 const file=join(scratch,`${format}.tif`);
 execFileSync(native,['-v','error','-y','-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i','-','-c:v','tiff','-compression_algo','raw','-bitexact',file],{input:raw(format)});
 sources[format]=file;
}
const variants=[
 ['lzw',['-c','lzw'],'LZW, one strip per 8 KiB'],
 ['lzw2',['-c','lzw:2'],'LZW with horizontal predictor 2'],
 ['pb',['-c','packbits'],'PackBits'],
 ['be',['-B','-c','none'],'big-endian, uncompressed'],
 ['be-lzw2',['-B','-c','lzw:2'],'big-endian, LZW with predictor 2'],
 ['r3',['-c','none','-r','3'],'uncompressed, 3 rows per strip'],
 ['sep',['-p','separate','-c','none'],'planar (separate) configuration'],
 ['sep-lzw2',['-p','separate','-c','lzw:2','-r','5'],'planar, LZW with predictor 2, 5 rows per strip'],
 ['tile',['-c','none','-t','-w','16','-l','16'],'16x16 tiles (Native decodes no tile data)'],
 ['fo2-pb',['-f','lsb2msb','-c','packbits'],'FillOrder 2, PackBits'],
 ['fo2-lzw',['-f','lsb2msb','-c','lzw'],'FillOrder 2, LZW'],
 ['fo2-raw',['-f','lsb2msb','-c','none'],'FillOrder 2, uncompressed'],
];
for(const format of formats)for(const [suffix,args,description] of variants){
 const name=`${format}-${suffix}.tif`;
 // tiffcp leaves a partial file when it cannot write a layout (predictor 2 below 8 bits, planar 16-bit); tiffinfo rejects those.
 try{execFileSync(tiffcp,[...args,sources[format],join(out,name)],{stdio:['ignore','ignore','pipe']});execFileSync(tiffinfo,[join(out,name)],{stdio:['ignore','ignore','pipe']});}catch{rmSync(join(out,name),{force:true});continue;}
 manifest.files[name]={description:`${format} source: ${description}`};
}
for(const format of formats){const name=`${format}-native.tif`;writeFileSync(join(out,name),readFileSync(sources[format]));manifest.files[name]={description:`${format} written by the pinned reference encoder (raw, -bitexact)`};}
for(const name of Object.keys(manifest.files).sort()){const bytes=readFileSync(join(out,name));manifest.files[name]={...manifest.files[name],size:bytes.length,sha256:sha(bytes)};}
manifest.files=Object.fromEntries(Object.entries(manifest.files).sort(([a],[b])=>a<b?-1:1));
writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
rmSync(scratch,{recursive:true,force:true});
