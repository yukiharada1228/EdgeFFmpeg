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
// Targa, SGI, Sun Raster and PCX encoding (targaenc.c, sgienc.c, sunrastenc.c, pcxenc.c) from declared rawvideo,
// against the pinned Native ffmpeg: output files, image2 sequences, image2pipe and frame listings byte for byte.
const native=resolve('.build/reference/ffmpeg');
const root=mkdtempSync(join(tmpdir(),'edge-imgenc-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
const frameBytes=(format:string,width:number,height:number)=>{
 const half=(n:number)=>Math.ceil(n/2);
 const table:Record<string,number>={rgb24:3*width*height,bgr24:3*width*height,rgba:4*width*height,bgra:4*width*height,argb:4*width*height,abgr:4*width*height,rgb0:4*width*height,bgr0:4*width*height,'0rgb':4*width*height,'0bgr':4*width*height,
  rgb48be:6*width*height,rgba64be:8*width*height,gray:width*height,gray16le:2*width*height,gray16be:2*width*height,gray10le:2*width*height,ya8:2*width*height,
  monob:Math.ceil(width/8)*height,monow:Math.ceil(width/8)*height,pal8:width*height+1024,rgb8:width*height,bgr8:width*height,rgb4_byte:width*height,bgr4_byte:width*height,rgb565le:2*width*height,rgb555le:2*width*height,bgr565le:2*width*height,
  yuv420p:width*height+2*half(width)*half(height),yuv422p:width*height+2*half(width)*height,yuv444p:3*width*height,nv12:width*height+2*half(width)*half(height),nv21:width*height+2*half(width)*half(height),
  yuva420p:2*width*height+2*half(width)*half(height),gbrp:3*width*height};
 return table[format]!;
};
// Noise (incompressible), flat bands (long runs), a smooth gradient and 0x80/0xc0 heavy bytes (the RLE escape values).
type Kind='noise'|'bands'|'gradient'|'escapes';
const content=(kind:Kind,bytes:number,seed:number)=>kind==='noise'?noise(bytes,seed):Uint8Array.from({length:bytes},(_,i)=>kind==='bands'?((i>>6)*37)&0xff:kind==='escapes'?[0x80,0x80,0xc1,0xff,0x80,0xc0,0xc0,0xc0,7][(i+seed)%9]!:(i*3+(i>>8))&0xff);
const input=(name:string,format:string,width:number,height:number,frames:number,kind:Kind)=>{
 const frame=frameBytes(format,width,height),data=new Uint8Array(frame*frames);
 for(let f=0;f<frames;f++)data.set(content(kind,frame,f+width*31+height),f*frame);
 if(format==='gray10le')for(let i=1;i<data.length;i+=2)data[i]!&=3;
 // Opaque palettes except for the noise inputs (a transparent entry selects the 32-bit Targa palette).
 if(format==='pal8'&&kind!=='noise')for(let f=0;f<frames;f++)for(let i=0;i<256;i++)data[f*frame+width*height+4*i+3]=0xff;
 writeFileSync(join(root,name),data);
 return ['-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i',name];
};
const inputArg=(arg:string,base:string)=>/^in[\w.-]*\.(raw|tga|sgi|ras|pcx)$/.test(arg)?join(base,arg):arg;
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
/** Native exits with `status` (or dies with that signal); the port refuses before writing anything, with an explicit message. */
async function refused(args:readonly string[],output:string,message:RegExp,status:number|NodeJS.Signals):Promise<void>{
 const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
 const run=spawnSync(native,['-v','quiet','-nostdin','-y',...args.map(arg=>inputArg(arg,root)),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
 expect(typeof status==='number'?run.status:run.signal,`${args.join(' ')} native ${run.stderr}`).toBe(status);
 const result=await api.exec(['-y',...args.map(arg=>inputArg(arg,'/')),`/port/${id}/${output}`]);
 expect(result.exitCode,args.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
 expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
 expect(readdirSync(join(root,'port',String(id)))).toEqual([]);
}
const EXTENSION={targa:'tga',sgi:'sgi',sunrast:'ras',pcx:'pcx'} as const;
/** The encoder formats of each encoder (CODEC_PIXFMTS with rawvideo storage here). */
const DIRECT={targa:['bgr24','bgra','rgb555le','gray','pal8'],sgi:['rgb24','rgba','rgb48be','rgba64be','gray16le','gray16be','gray'],sunrast:['bgr24','pal8','gray','monow'],pcx:['rgb24','rgb8','bgr8','rgb4_byte','bgr4_byte','gray','pal8','monob']} as const;
const SIZES=[[37,21],[1,1],[300,31],[16,8]] as const;

it('encodes every direct encoder format, verbatim and RLE, into image files byte for byte like Native',async()=>{
 for(const codec of ['targa','sgi','sunrast'] as const)for(const format of DIRECT[codec])for(const [width,height] of SIZES)for(const kind of ['noise','bands','escapes'] as const){
  const args=input(`in-${codec}-${format}-${width}-${kind}.raw`,format,width,height,1,kind);
  for(const rle of ['0','1'])await compare([...args,'-rle',rle,'-frames:v','1'],`out.${EXTENSION[codec]}`);
 }
},1800000);

it('encodes every direct pcx format with even rows, and odd rows of unconverted frames, like Native',async()=>{
 for(const format of DIRECT.pcx)for(const [width,height] of [...SIZES,[38,5],[40,3],[7,9],[17,2]] as const)for(const kind of ['noise','bands','escapes'] as const){
  const args=input(`in-pcx-${format}-${width}-${kind}.raw`,format,width,height,1,kind);
  const odd=(format==='monob'?Math.ceil(width/8):width)%2===1;
  if(odd&&(format==='pal8'||format==='monob'))continue;
  await compare([...args,'-frames:v','1'],'out.pcx');
  await compare([...args,'-c:v','pcx','-f','framemd5'],'out.md5');
 }
},1800000);

it('negotiates each encoder format like Native through the scaler and palettes',async()=>{
 const SOURCES=['rgb24','bgr24','rgba','bgra','argb','abgr','rgb0','bgr0','0rgb','0bgr','gray','gray16be','gray16le','gray10le','ya8','rgb48be','rgba64be','pal8','monob','monow','rgb555le','rgb565le','bgr565le','rgb444le','bgr555le','rgb555be','rgb8','bgr8','rgb4_byte','bgr4_byte','yuv420p','yuv422p','yuv444p','gbrp','nv12','nv21','yuva420p'];
 const failures:string[]=[];
 for(const codec of ['targa','sgi','sunrast','pcx'] as const)for(const format of SOURCES){
  // The scaler has no gray10le to gray16be conversion here (refused below).
  if(codec==='sgi'&&format==='gray10le')continue;
  const args=input(`in-n-${codec}-${format}.raw`,format,32,11,2,'gradient');
  try{await compare([...args,'-c:v',codec,'-f','framemd5'],'out.md5');}catch(error){failures.push(`${codec} ${format}: ${String(error).slice(0,200)}`);}
 }
 expect(failures).toEqual([]);
},1800000);

it('writes image2 files and sequences, image2pipe, framecrc and framemd5 with the encoder options',async()=>{
 const rgb=input('in-seq.raw','rgb24',34,17,4,'gradient'),gray=input('in-gray.raw','gray',20,9,3,'noise'),pal=input('in-pal.raw','pal8',18,6,2,'bands');
 for(const codec of ['targa','sgi','sunrast','pcx'] as const){
  const ext=EXTENSION[codec];
  await compare(rgb,`out%03d.${ext}`);
  await compare([...rgb,'-c:v',codec,'-frames:v','2'],`f_%d.${ext}`);
  await compare([...rgb,'-update','1'],`one.${ext}`);
  await compare([...rgb,'-c:v',codec,'-f','image2pipe'],'out.bin');
  await compare([...rgb,'-c:v',codec,'-f','framecrc'],'out.crc');
  await compare([...gray,'-c:v',codec,'-f','framemd5'],'out.md5');
  await compare([...pal,'-c:v',codec,'-f','framemd5'],'out.md5');
  // sgienc.c crashes Native (SIGBUS) on vflip's negative linesize: refused below.
  if(codec!=='sgi')await compare([...rgb,'-vf','vflip','-frames:v','1'],`v.${ext}`);
  await compare([...rgb,'-vf','hflip','-frames:v','1'],`h.${ext}`);
  await compare([...rgb,'-pix_fmt','gray','-frames:v','1'],`g.${ext}`);
  await compare([...rgb,'-r','10','-c:v',codec,'-f','framecrc'],'out.crc');
  await compare([...rgb,'-c:v',codec,'-frames:v','3','-start_number','5'],`s%02d.${ext}`);
  await compare([...rgb,'-s','20x10','-c:v',codec,'-f','framemd5'],'out.md5');
 }
 // The rle option: names, numbers and expressions over default/max/min/none, the ERANGE refusal of out-of-range values.
 for(const codec of ['targa','sgi','sunrast'] as const){
  const ext=EXTENSION[codec];
  for(const value of ['0','1','0.5','0.6','max','min','none','default','1+0*min','max*0'])await compare([...rgb,'-rle',value,'-frames:v','1'],`r.${ext}`);
  for(const value of ['2','-1','all'])await compare([...rgb,'-rle',value,'-frames:v','1'],`x.${ext}`);
 }
 // pcxenc.c has no rle option: Native leaves it unused (a warning), whatever its value.
 await compare([...rgb,'-rle','abc','-frames:v','1'],'u.pcx');
 // pcx writes the sample aspect ratio as its DPI fields (reduced into 16 bits when larger).
 for(const aspect of ['16:9','4:3','100000:3','1:1'])await compare([...rgb,'-aspect',aspect,'-c:v','pcx','-f','image2pipe'],'a.bin');
 await compare([...rgb,'-aspect','16:9','-frames:v','1'],'a.tga');
 await compare([...rgb,'-c:v','targa','-pix_fmt','rgb555le','-f','image2pipe'],'out.bin');
 await compare([...rgb,'-c:v','sunrast','-pix_fmt','monow','-rle','0','-f','image2pipe'],'out.bin');
 await compare([...rgb,'-c:v','sgi','-pix_fmt','rgba','-f','image2pipe'],'out.bin');
 await compare([...rgb,'-c:v','pcx','-pix_fmt','rgb8','-f','image2pipe'],'out.bin');
 await compare([...rgb,'-threads','65','-c:v','targa','-f','framecrc'],'out.crc');
 await compare([...rgb,'-bitexact','-c:v','sgi','-f','framemd5'],'out.md5');
},900000);

it('refuses unported encoder inputs and pcx odd rows of converted frames before writing',async()=>{
 const args=input('in-r.raw','rgb24',9,4,1,'noise'),even=input('in-re.raw','rgb24',10,4,1,'noise');
 await refused([...args,'-c:v','pcx','-pix_fmt','pal8','-f','framecrc'],'out.crc',/odd pal8 row size/,0);
 await refused([...input('in-rb.raw','bgr24',9,4,1,'noise'),'-c:v','pcx','-f','framecrc'],'out.crc',/odd rgb24 row size .* after conversion/,0);
 await refused([...args,'-vf','hflip','-c:v','pcx','-f','framecrc'],'out.crc',/odd rgb24 row size/,0);
 await refused([...input('in-rm.raw','monob',40,4,1,'noise'),'-c:v','pcx','-f','framecrc'],'out.crc',/odd monob row size/,0);
 await refused([...input('in-r10.raw','gray10le',8,4,1,'noise'),'-c:v','sgi','-f','framecrc'],'out.crc',/sgi encoder with gray10le|conversion/,0);
 await refused([...input('in-ry.raw','yuv420p10le',8,4,1,'noise'),'-c:v','targa','-f','framecrc'],'out.crc',/targa encoder with yuv420p10le/,0);
 await refused([...even,'-c:v','tiff','-rle','0','-f','framecrc'],'out.crc',/-rle/,0);
 await refused([...even,'-vf','vflip','-c:v','sgi','-f','framecrc'],'out.crc',/vflip/,'SIGBUS');
 await refused([...even,'-c:v','targa','-f','matroska'],'out.mkv',/targa encoder is implemented for image2/,0);
},300000);

it('round-trips every encoded layout through the port decoder exactly as Native decodes it',async()=>{
 for(const [codec,formats] of Object.entries(DIRECT) as [keyof typeof DIRECT,readonly string[]][])for(const format of formats)for(const rle of codec==='pcx'?['1']:['0','1']){
  const args=input(`in-rt-${codec}-${format}.raw`,format,32,13,1,'noise'),ext=EXTENSION[codec];
  const id=serial++,directory=join(root,'rt',String(id));mkdirSync(directory,{recursive:true});
  const encoded=await api.exec(['-y',...args.map(arg=>inputArg(arg,'/')),...(codec==='pcx'?[]:['-rle',rle]),'-frames:v','1',`/rt/${id}/p.${ext}`]);
  expect(encoded.exitCode,JSON.stringify(encoded.diagnostics.at(-1))).toBe(0);
  copyFileSync(join(directory,`p.${ext}`),join(root,`rt-${codec}-${format}.${ext}`));
  const reference=spawnSync(native,['-v','error','-i',join(directory,`p.${ext}`),'-f','framemd5','-'],{maxBuffer:1<<24,encoding:'utf8'});
  expect(reference.status).toBe(0);
  const port=await api.exec(['-y','-i',`/rt-${codec}-${format}.${ext}`,'-f','framemd5',`/rt/${id}/p.md5`]);
  expect(port.exitCode,`${codec} ${format} ${JSON.stringify(port.diagnostics.at(-1))}`).toBe(0);
  expect(readFileSync(join(directory,'p.md5'),'utf8').replace(/^#software.*\n/m,''),`${codec} ${format} rle ${rle}`).toBe(reference.stdout.replace(/^#software.*\n/m,''));
 }
},600000);

it('encodes through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 writeFileSync(join(cli,'in.raw'),content('gradient',frameBytes('rgba',30,17)*2,5));
 const commands=[['-f','rawvideo','-pix_fmt','rgba','-s','30x17','-i','in.raw','-frames:v','1','out.tga'],['-f','rawvideo','-pix_fmt','rgba','-s','30x17','-i','in.raw','-rle','0','-frames:v','1','out.sgi'],
  ['-f','rawvideo','-pix_fmt','rgba','-s','30x17','-i','in.raw','-c:v','sunrast','-f','framemd5','out.md5'],['-f','rawvideo','-pix_fmt','rgba','-s','30x17','-i','in.raw','-frames:v','1','out.pcx']];
 for(const [index,command] of commands.entries()){
  const name=command.at(-1)!,nativeName=`native-${index}-${name}`,edgeName=`edge-${index}-${name}`;
  const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>arg==='in.raw'?join(cli,arg):arg),join(cli,nativeName)]);
  expect(reference.status).toBe(0);
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--',  '-y',...command.slice(0,-1).map(arg=>arg==='in.raw'?'/'+arg:arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
  expect(run.status,run.stderr+run.stdout).toBe(0);
  expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
 }
},300000);
