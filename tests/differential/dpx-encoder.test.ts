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
// DPX encoding (dpxenc.c) from declared rawvideo, against the pinned Native ffmpeg: image2 files and sequences,
// image2pipe, rawvideo and frame listings byte for byte, with and without the creator field (-bitexact,
// -flags +bitexact), the 8-bit formats with their row padding, the negotiated conversions and gbrp10le words.
const native=resolve('.build/reference/ffmpeg');
const root=mkdtempSync(join(tmpdir(),'edge-dpxenc-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
const frameBytes=(format:string,width:number,height:number)=>{
 const half=(n:number)=>Math.ceil(n/2);
 const table:Record<string,number>={rgb24:3,bgr24:3,rgba:4,bgra:4,argb:4,abgr:4,rgb0:4,bgr0:4,'0rgb':4,'0bgr':4,gray:1,ya8:2,rgb8:1,bgr8:1,rgb4_byte:1,bgr4_byte:1,rgb565le:2,rgb555le:2,bgr565le:2,rgb444le:2,bgr555le:2,rgb555be:2,
  gray16le:2,gray16be:2,gray10le:2,rgb48be:6,rgb48le:6,rgba64be:8,gbrp:3,gbrp10le:6,yuv444p:3,yuv422p10le:4};
 if(format in table)return table[format]!*width*height;
 if(format==='monob'||format==='monow')return Math.ceil(width/8)*height;
 if(format==='pal8')return width*height+1024;
 if(format==='yuv422p')return width*height+2*half(width)*height;
 if(format==='yuva420p')return 2*width*height+2*half(width)*half(height);
 return width*height+2*half(width)*half(height);
};
type Kind='noise'|'gradient';
const input=(name:string,format:string,width:number,height:number,frames:number,kind:Kind,wild=false)=>{
 const frame=frameBytes(format,width,height),data=new Uint8Array(frame*frames);
 for(let f=0;f<frames;f++)data.set(kind==='noise'?noise(frame,f+width*31+height):Uint8Array.from({length:frame},(_,i)=>(i*3+(i>>8)+f*17)&0xff),f*frame);
 // Ten-bit samples keep their high bits clear unless the test wants garbage above bit 9.
 if((format==='gbrp10le'||format==='gray10le'||format==='yuv422p10le')&&!wild)for(let i=1;i<data.length;i+=2)data[i]!&=3;
 if(format==='pal8')for(let f=0;f<frames;f++)for(let i=0;i<256;i++)data[f*frame+width*height+4*i+3]=0xff;
 writeFileSync(join(root,name),data);
 return ['-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i',name];
};
const inputArg=(arg:string,base:string)=>/^in[\w.-]*\.(raw|dpx)$/.test(arg)?join(base,arg):arg;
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
const SIZES=[[37,21],[1,1],[300,31],[16,8],[5,3],[2,2]] as const;

it('encodes every direct 8-bit format with its row padding and the creator field like Native',async()=>{
 for(const format of ['gray','rgb24','rgba','abgr'])for(const [width,height] of SIZES)for(const kind of ['noise','gradient'] as const){
  const args=input(`in-${format}-${width}-${kind}.raw`,format,width,height,1,kind);
  await compare([...args,'-frames:v','1'],'out.dpx');
  await compare([...args,'-frames:v','1','-bitexact'],'out.dpx');
  if(kind==='noise')await compare([...args,'-frames:v','1','-flags','+bitexact'],'out.dpx');
 }
},1800000);

it('encodes gbrp10le into 10-bit method A words like Native, including samples with bits above the tenth',async()=>{
 for(const [width,height] of SIZES)for(const wild of [false,true]){
  const args=input(`in-g10-${width}-${wild?'w':'n'}.raw`,'gbrp10le',width,height,2,'noise',wild);
  await compare([...args,'-frames:v','1'],'out.dpx');
  await compare([...args,'-frames:v','1','-bitexact'],'out.dpx');
  await compare([...args,'-c:v','dpx','-f','framecrc'],'out.crc');
  await compare([...args,'-c:v','dpx','-f','rawvideo'],'out.raw');
 }
 const args=input('in-g10-seq.raw','gbrp10le',19,7,3,'noise');
 await compare(args,'out%03d.dpx');
 await compare([...args,'-c:v','dpx','-f','image2pipe'],'out.bin');
 await compare([...args,'-flags','+bitexact','-c:v','dpx','-f','image2pipe'],'out.bin');
 await compare([...args,'-c:v','dpx','-frames:v','2','-start_number','4'],'s%02d.dpx');
 await compare([...args,'-update','1'],'one.dpx');
 await compare([...args,'-pix_fmt','gbrp10le','-c:v','dpx','-f','framecrc','-bitexact'],'out.crc');
},1800000);

it('negotiates the encoder format like Native through the scaler and palettes',async()=>{
 const SOURCES=['rgb24','bgr24','rgba','bgra','argb','abgr','rgb0','bgr0','0rgb','0bgr','gray','ya8','pal8','monob','monow','rgb555le','rgb565le','bgr565le','rgb444le','bgr555le','rgb555be','rgb8','bgr8','rgb4_byte','bgr4_byte','yuv420p','yuv422p','yuv444p','gbrp','nv12','nv21','yuva420p'];
 const failures:string[]=[];
 for(const format of SOURCES){
  const args=input(`in-n-${format}.raw`,format,32,11,2,'gradient');
  try{await compare([...args,'-c:v','dpx','-f','framemd5'],'out.md5');await compare([...args,'-frames:v','1'],'n.dpx');}catch(error){failures.push(`${format}: ${String(error).slice(0,200)}`);}
 }
 expect(failures).toEqual([]);
},1800000);

it('writes image2 sequences, image2pipe, frame listings, the aspect ratio and filtered pictures like Native',async()=>{
 const rgb=input('in-seq.raw','rgb24',34,17,4,'gradient'),gray=input('in-gray.raw','gray',21,9,3,'noise');
 await compare(rgb,'out%03d.dpx');
 await compare([...rgb,'-c:v','dpx','-frames:v','2'],'f_%d.dpx');
 await compare([...rgb,'-update','1'],'one.dpx');
 await compare([...rgb,'-c:v','dpx','-f','image2pipe'],'out.bin');
 await compare([...rgb,'-c:v','dpx','-f','framecrc'],'out.crc');
 await compare([...rgb,'-c:v','dpx','-f','rawvideo'],'out.raw');
 await compare([...gray,'-c:v','dpx','-f','framemd5'],'out.md5');
 await compare([...rgb,'-vf','vflip','-frames:v','1'],'v.dpx');
 await compare([...rgb,'-vf','hflip','-frames:v','1'],'h.dpx');
 await compare([...rgb,'-pix_fmt','gray','-frames:v','1'],'g.dpx');
 await compare([...rgb,'-pix_fmt','rgba','-frames:v','1'],'a.dpx');
 await compare([...rgb,'-r','10','-c:v','dpx','-f','framecrc'],'out.crc');
 await compare([...rgb,'-s','20x10','-c:v','dpx','-f','framemd5'],'out.md5');
 for(const aspect of ['16:9','4:3','1:1','100000:3'])await compare([...rgb,'-aspect',aspect,'-frames:v','1'],'a.dpx');
 // dpxenc.c has no private options: -rle is left unused (a warning).
 await compare([...rgb,'-rle','1','-frames:v','1'],'r.dpx');
 for(const flags of ['bitexact','+bitexact','-bitexact','+bitexact-bitexact','0'])await compare([...rgb,'-flags',flags,'-frames:v','1'],'b.dpx');
},900000);

it('refuses the 16-bit and 12-bit encoder formats, 10-bit conversions and unported flags before writing',async()=>{
 for(const format of ['gray16le','gray16be','rgb48be','rgb48le','rgba64be'])await refused([...input(`in-r-${format}.raw`,format,8,4,1,'noise'),'-c:v','dpx','-f','framecrc'],'out.crc',new RegExp(`dpx encoder with ${format} input`),0);
 await refused([...input('in-r-gray10.raw','gray10le',8,4,1,'noise'),'-c:v','dpx','-f','framecrc'],'out.crc',/dpx encoder with gray10le input/,0);
 await refused([...input('in-r-y10.raw','yuv422p10le',8,4,1,'noise'),'-c:v','dpx','-f','framecrc'],'out.crc',/dpx encoding from yuv422p10le needs a conversion to gbrp10be/,0);
 await refused([...input('in-r-g10.raw','gbrp10le',8,4,1,'noise'),'-c:v','dpx','-pix_fmt','rgb48le','-f','framecrc'],'out.crc',/dpx output pixel format rgb48le/,0);
 await refused([...input('in-r-rgb.raw','rgb24',8,4,1,'noise'),'-c:v','dpx','-pix_fmt','rgb48be','-f','framecrc'],'out.crc',/dpx encoder with rgb48be input|rgb48be/,0);
 await refused([...input('in-r-rgb2.raw','rgb24',8,4,1,'noise'),'-c:v','dpx','-flags','+gray','-f','framecrc'],'out.crc',/codec flags other than bitexact/,0);
 await refused([...input('in-r-rgb3.raw','rgb24',8,4,1,'noise'),'-c:v','dpx','-f','matroska'],'out.mkv',/dpx encoder is implemented for image2/,0);
},300000);

it('round-trips every encoded layout through the port decoder exactly as Native decodes it',async()=>{
 for(const format of ['gray','rgb24','rgba','abgr','gbrp10le']){
  const args=input(`in-rt-${format}.raw`,format,33,13,1,'noise');
  const id=serial++,directory=join(root,'rt',String(id));mkdirSync(directory,{recursive:true});
  const encoded=await api.exec(['-y',...args.map(arg=>inputArg(arg,'/')),'-frames:v','1',`/rt/${id}/p.dpx`]);
  expect(encoded.exitCode,JSON.stringify(encoded.diagnostics.at(-1))).toBe(0);
  copyFileSync(join(directory,'p.dpx'),join(root,`rt-${format}.dpx`));
  const reference=spawnSync(native,['-v','error','-i',join(directory,'p.dpx'),'-f','framemd5','-'],{maxBuffer:1<<24,encoding:'utf8'});
  expect(reference.status).toBe(0);
  const port=await api.exec(['-y','-i',`/rt-${format}.dpx`,'-f','framemd5',`/rt/${id}/p.md5`]);
  expect(port.exitCode,`${format} ${JSON.stringify(port.diagnostics.at(-1))}`).toBe(0);
  expect(readFileSync(join(directory,'p.md5'),'utf8').replace(/^#software.*\n/m,''),format).toBe(reference.stdout.replace(/^#software.*\n/m,''));
 }
},600000);

it('encodes and decodes through the Node CLI launcher like Native',()=>{
 const cli=mkdtempSync(join(root,'cli-'));
 writeFileSync(join(cli,'in.raw'),noise(frameBytes('rgba',30,17)*2,5));
 const g10=noise(frameBytes('gbrp10le',30,17),6);for(let i=1;i<g10.length;i+=2)g10[i]!&=3;writeFileSync(join(cli,'in10.raw'),g10);
 const commands=[['-f','rawvideo','-pix_fmt','rgba','-s','30x17','-i','in.raw','-frames:v','1','out.dpx'],['-f','rawvideo','-pix_fmt','gbrp10le','-s','30x17','-i','in10.raw','-bitexact','out10.dpx'],
  ['-f','rawvideo','-pix_fmt','rgba','-s','30x17','-i','in.raw','-c:v','dpx','-f','framemd5','out.md5']];
 const rename=(arg:string,prefix:string)=>arg==='in.raw'||arg==='in10.raw'?prefix+arg:arg;
 for(const [index,command] of commands.entries()){
  const name=command.at(-1)!,nativeName=`native-${index}-${name}`,edgeName=`edge-${index}-${name}`;
  const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>rename(arg,cli+'/')),join(cli,nativeName)]);
  expect(reference.status).toBe(0);
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>rename(arg,'/')),`/${edgeName}`],{encoding:'utf8',timeout:120000});
  expect(run.status,run.stderr+run.stdout).toBe(0);
  expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
 }
 // The DPX file decodes through the launcher too.
 const reference=spawnSync(native,['-v','error','-y','-i',join(cli,'native-1-out10.dpx'),'-f','framemd5',join(cli,'native.md5')]);
 expect(reference.status).toBe(0);
 const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y','-i','/native-1-out10.dpx','-f','framemd5','/edge.md5'],{encoding:'utf8',timeout:120000});
 expect(run.status,run.stderr+run.stdout).toBe(0);
 expect(readFileSync(join(cli,'edge.md5'),'utf8').replace(/^#software.*\n/m,'')).toBe(readFileSync(join(cli,'native.md5'),'utf8').replace(/^#software.*\n/m,''));
},300000);
