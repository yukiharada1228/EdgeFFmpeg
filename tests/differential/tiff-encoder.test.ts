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
import {noise} from '../helpers/tiff-synth.js';
pinnedReference();
const native=resolve('.build/reference/ffmpeg');
const root=mkdtempSync(join(tmpdir(),'edge-tiffenc-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
// Raw inputs: noise (incompressible), flat bands (long PackBits runs and LZW chains) and a smooth gradient.
const frameBytes=(format:string,width:number,height:number)=>{
 const half=(n:number)=>Math.ceil(n/2);
 const table:Record<string,number>={rgb24:3*width*height,bgr24:3*width*height,rgba:4*width*height,bgra:4*width*height,argb:4*width*height,abgr:4*width*height,rgb0:4*width*height,bgr0:4*width*height,'0rgb':4*width*height,'0bgr':4*width*height,
  rgb48be:6*width*height,rgba64be:8*width*height,gray:width*height,gray16le:2*width*height,gray16be:2*width*height,gray10le:2*width*height,ya8:2*width*height,ya16be:4*width*height,
  monob:Math.ceil(width/8)*height,monow:Math.ceil(width/8)*height,pal8:width*height+1024,rgb8:width*height,bgr8:width*height,rgb4_byte:width*height,bgr4_byte:width*height,rgb565le:2*width*height,rgb555le:2*width*height,
  yuv420p:width*height+2*half(width)*half(height),yuv422p:width*height+2*half(width)*height,yuv444p:3*width*height,nv12:width*height+2*half(width)*half(height),nv21:width*height+2*half(width)*half(height),
  yuva420p:2*width*height+2*half(width)*half(height),gbrp:3*width*height};
 return table[format]!;
};
const content=(kind:'noise'|'bands'|'gradient',bytes:number,seed:number)=>kind==='noise'?noise(bytes,seed):Uint8Array.from({length:bytes},(_,i)=>kind==='bands'?((i>>6)*37)&0xff:(i*3+(i>>8))&0xff);
const input=(name:string,format:string,width:number,height:number,frames:number,kind:'noise'|'bands'|'gradient')=>{
 const frame=frameBytes(format,width,height),data=new Uint8Array(frame*frames);
 for(let f=0;f<frames;f++)data.set(content(kind,frame,f+width*31+height),f*frame);
 // A 10-bit layout keeps its samples below 1024.
 if(format==='gray10le')for(let i=1;i<data.length;i+=2)data[i]!&=3;
 writeFileSync(join(root,name),data);
 return ['-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i',name];
};
const inputArg=(arg:string,base:string)=>/^in[\w.-]*\.(raw|tif)$/.test(arg)?join(base,arg):arg;
let serial=0;
/** Runs one command through Native and the port with the same output name; status, files and bytes must match. */
async function compare(args:readonly string[],output:string,global:readonly string[]=[]):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=`${global.join(' ')} ${args.join(' ')} ${output}`;
 mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
 // -filter_threads 1: the scaler of a converting filter graph runs on one slice, as the port does.
 const run=spawnSync(native,['-v','error','-nostdin','-y','-filter_threads','1',...global,...args.map(arg=>inputArg(arg,root)),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
 const result:ExecResult=await api.exec(['-y','-filter_threads','1',...global,...args.map(arg=>inputArg(arg,'/')),`/port/${id}/${output}`]);
 const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
 expect(listing(portDirectory),label).toEqual(listing(nativeDirectory));
 for(const file of listing(nativeDirectory))expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
}
/** Native exits with `status`; the port refuses before writing anything, with an explicit message. */
async function refused(args:readonly string[],output:string,message:RegExp,status:number):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','quiet','-nostdin','-y',...args.map(arg=>inputArg(arg,root)),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(status);
 const result=await api.exec(['-y',...args.map(arg=>inputArg(arg,'/')),`/port/${id}/${output}`]);
 expect(result.exitCode,args.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
 expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
 expect(readdirSync(join(root,'port',String(id)))).toEqual([]);
}

it('encodes every direct encoder format with each compression byte for byte like Native',async()=>{
 const formats=['rgb24','rgba','gray','ya8','gray16le','monob','monow','pal8','yuv420p','yuv422p','yuv444p'];
 for(const format of formats)for(const [width,height] of [[37,21],[1,1],[300,31]] as const)for(const kind of ['noise','bands'] as const){
  const args=input(`in-${format}-${width}-${kind}.raw`,format,width,height,1,kind);
  for(const algo of ['packbits','raw','lzw'])await compare([...args,'-compression_algo',algo,'-frames:v','1'],'out.tif');
 }
},1800000);

it('negotiates the encoder format like Native: scaler picks and the byte-swapped 16-bit picks',async()=>{
 for(const format of ['bgr24','bgra','argb','abgr','rgb0','bgr0','0rgb','0bgr','rgb48be','rgba64be','gray16be','ya16be','rgb8','bgr8','rgb4_byte','bgr4_byte','rgb565le','rgb555le','nv12','nv21','yuva420p','gbrp','gray10le']){
  const args=input(`in-n-${format}.raw`,format,23,11,2,'gradient');
  await compare([...args,'-c:v','tiff','-f','framemd5'],'out.md5');
  await compare([...args,'-compression_algo','lzw','-c:v','tiff','-f','image2pipe'],'out.bin');
 }
},1800000);

it('writes image2 files and sequences, image2pipe, framecrc and framemd5 with the encoder options',async()=>{
 const args=input('in-seq.raw','rgb24',33,17,4,'gradient'),gray=input('in-gray.raw','gray',19,9,3,'noise');
 await compare(args,'out%03d.tif');
 await compare([...args,'-c:v','tiff','-frames:v','2'],'f_%d.tiff');
 await compare([...args,'-update','1'],'one.tif');
 await compare([...args,'-c:v','tiff','-f','image2pipe'],'out.bin');
 await compare([...args,'-c:v','tiff','-f','framecrc'],'out.crc');
 await compare([...gray,'-c:v','tiff','-compression_algo','raw','-f','framemd5'],'out.md5');
 await compare([...args,'-compression_algo','5','-frames:v','1'],'a.tif');
 await compare([...args,'-compression_algo','lzw*0+1','-frames:v','1'],'b.tif');
 await compare([...args,'-compression_algo','max*0+32773','-dpi','300','-frames:v','1'],'c.tif');
 await compare([...args,'-dpi','1','-aspect','16:9','-frames:v','1'],'d.tif');
 await compare([...args,'-dpi','65536','-aspect','3:7','-frames:v','1','-bitexact'],'e.tif');
 await compare([...args,'-vf','vflip','-frames:v','1'],'f.tif');
 await compare([...args,'-pix_fmt','gray','-frames:v','1'],'g.tif');
 await compare([...args,'-pix_fmt','pal8','-frames:v','1'],'h.tif');
 await compare([...args,'-r','10','-c:v','tiff','-f','framecrc'],'out.crc');
 await compare([...args,'-c:v','tiff','-frames:v','3','-start_number','5','-frame_pts','0'],'s%02d.tif');
 // Out-of-range AVOptions fail before any output (ERANGE).
 await compare([...args,'-dpi','0','-frames:v','1'],'x.tif');
 await compare([...args,'-compression_algo','40000','-frames:v','1'],'y.tif');
},900000);

it('refuses deflate, unsupported compression values and unported routes before writing',async()=>{
 const args=input('in-r.raw','rgb24',8,4,1,'noise');
 await refused([...args,'-c:v','tiff','-compression_algo','deflate','-f','framecrc'],'out.crc',/deflate/,178);
 await refused([...args,'-c:v','tiff','-compression_algo','2','-f','framecrc'],'out.crc',/compression_algo 2/,234);
 await refused([...args,'-c:v','bmp','-compression_algo','lzw','-f','framecrc'],'out.crc',/-compression_algo/,0);
 const yuv10=input('in-10.raw','yuv420p10le',8,4,1,'noise');
 await refused([...yuv10,'-c:v','tiff','-f','framecrc'],'out.crc',/tiff encoder with yuv420p10le/,0);
 // Native fails these when it opens the encoder (after creating the output); the port reports the same status first.
 for(const [options,status] of [[['-threads','65'],234],[['-threads','65','-thread_type','slice'],0]] as const){
  const id=serial++,directory=join(root,'errors',String(id));mkdirSync(directory,{recursive:true});
  const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(arg=>inputArg(arg,root)),'-c:v','tiff',...options,'-f','framecrc',join(directory,'out.crc')],{encoding:'utf8'});
  expect(run.status,options.join(' ')).toBe(status);
  const result=await api.exec(['-y',...args.map(arg=>inputArg(arg,'/')),'-c:v','tiff',...options,'-f','framecrc',`/errors-${id}.crc`]);
  expect(result.exitCode,`${options.join(' ')} ${JSON.stringify(result.diagnostics.at(-1))}`).toBe(status);
  if(status===0)expect(readFileSync(join(root,`errors-${id}.crc`)).equals(readFileSync(join(directory,'out.crc')))).toBe(true);else expect(result.outputs).toEqual([]);
 }
 writeFileSync(join(root,'in.tif'),readFileSync(resolve('tests/fixtures/tiff/rgb24-native.tif')));
 await refused(['-i','in.tif'],'out.tif',/framecrc, framemd5 or rawvideo|image2/,0);
},300000);

it('round-trips through the port decoder and Native for every encoded layout',async()=>{
 // The port's TIFF decoder reads what the port's encoder wrote exactly as Native reads it.
 for(const format of ['rgb24','rgba','gray','ya8','gray16le','monob','monow','pal8','rgba64be','rgb48be','ya16be']){
  const args=input(`in-rt-${format}.raw`,format,21,13,1,'noise');
  const id=serial++,directory=join(root,'rt',String(id));mkdirSync(directory,{recursive:true});
  const encoded=await api.exec(['-y',...args.map(arg=>inputArg(arg,'/')),'-compression_algo','lzw','-frames:v','1',`/rt/${id}/p.tif`]);
  expect(encoded.exitCode,JSON.stringify(encoded.diagnostics.at(-1))).toBe(0);
  copyFileSync(join(directory,'p.tif'),join(root,`rt-${format}.tif`));
  const reference=spawnSync(native,['-v','error','-i',join(directory,'p.tif'),'-f','rawvideo','-'],{maxBuffer:1<<24});
  const port=await api.exec(['-y','-i',`/rt-${format}.tif`,'-f','rawvideo',`/rt/${id}/p.raw`]);
  expect(port.exitCode).toBe(0);
  expect(readFileSync(join(directory,'p.raw')).equals(reference.stdout),format).toBe(true);
 }
},300000);

it('encodes through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 writeFileSync(join(cli,'in.raw'),content('gradient',frameBytes('rgba',29,17)*2,5));
 const commands=[['-f','rawvideo','-pix_fmt','rgba','-s','29x17','-i','in.raw','-compression_algo','lzw','-frames:v','1','out.tif'],['-f','rawvideo','-pix_fmt','rgba','-s','29x17','-i','in.raw','-c:v','tiff','-f','framemd5','out.md5']];
 for(const [index,command] of commands.entries()){
  const name=command.at(-1)!,nativeName=`native-${index}-${name}`,edgeName=`edge-${index}-${name}`;
  const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>arg==='in.raw'?join(cli,arg):arg),join(cli,nativeName)]);
  expect(reference.status).toBe(0);
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>arg==='in.raw'?'/'+arg:arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
  expect(run.status,run.stderr+run.stdout).toBe(0);
  expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
 }
},300000);
