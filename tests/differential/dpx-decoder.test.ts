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
import {dpx10RgbPayload,dpx8Payload,writeDpx} from '../helpers/dpx-synth.js';
import type {DpxSpec} from '../helpers/dpx-synth.js';
pinnedReference();
// DPX decoding (dpx.c) through dpx_pipe, probed names and the image2 demuxer, against the pinned Native ffmpeg: files
// the reference encoder writes, synthesized 8-bit and 10-bit packed files of both byte orders, Native's error statuses,
// and explicit refusals of the pictures dpx.c decodes to pixel formats this port does not store.
const native=resolve('.build/reference/ffmpeg');
const root=mkdtempSync(join(tmpdir(),'edge-dpxdec-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
const isInput=(arg:string)=>/\.(dpx|DPX|bin|raw)$/.test(arg)&&!arg.startsWith('/')&&!arg.includes('/');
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
/** A Native encode of declared rawvideo into a DPX file (the reference encoder's output). */
function nativeDpx(name:string,format:string,width:number,height:number,data:Uint8Array,extra:readonly string[]=[]):string{
 writeFileSync(join(root,`${name}.raw`),data);
 const run=spawnSync(native,['-v','error','-nostdin','-y','-f','rawvideo','-pix_fmt',format,'-s',`${width}x${height}`,'-i',join(root,`${name}.raw`),'-frames:v','1',...extra,join(root,`${name}.dpx`)],{encoding:'utf8',timeout:60000});
 expect(run.status,run.stderr).toBe(0);
 return `${name}.dpx`;
}
const BYTES:Record<string,number>={gray:1,rgb24:3,rgba:4,abgr:4,gbrp10le:6};
/** gbrp10le samples in range (0..1023) or with garbage high bits. */
function tenBit(pixels:number,seed:number,wild=false):Uint8Array{
 const data=noise(6*pixels,seed);if(!wild)for(let i=1;i<data.length;i+=2)data[i]!&=3;
 return data;
}
const rgb10=(pixels:number,seed:number)=>{const bytes=noise(6*pixels,seed),out=new Uint16Array(3*pixels);for(let i=0;i<out.length;i++)out[i]=(bytes[2*i]!|(bytes[2*i+1]!<<8))&1023;return out;};
const SIZES=[[5,3],[1,1],[37,21],[16,8],[300,7],[2,9]] as const;

it('decodes every picture the reference encoder writes, through probed names, dpx_pipe and image2, like Native',async()=>{
 let n=0;
 for(const format of ['gray','rgb24','rgba','abgr','gbrp10le'] as const)for(const [w,h] of SIZES){
  const data=format==='gbrp10le'?tenBit(w*h,w+h):noise(BYTES[format]!*w*h,w*7+h);
  const name=nativeDpx(`ref${n++}`,format,w,h,data,n%2?['-bitexact']:[]);
  await md5(name);
  await md5(name,['-f','dpx_pipe']);
  await md5(name,['-f','image2']);
  if(n%3===0)await compare(['-i',name,'-f','rawvideo'],'out.raw');
  if(n%3===1)await compare(['-i',name,'-f','framecrc'],'out.crc');
 }
 // gbrp10le samples with bits above the tenth wrap into the neighbouring components in the reference encoder's words.
 await md5(nativeDpx('wild','gbrp10le',7,5,tenBit(35,3,true)));
 // An aspect ratio, from -aspect, in the image source header.
 await md5(nativeDpx('aspect','rgb24',8,6,noise(144,4),['-aspect','16:9']));
},1800000);

it('decodes synthesized 8-bit files of both byte orders, aligned or not, every descriptor and header variant like Native',async()=>{
 let n=0;
 for(const [descriptor,components] of [[50,3],[51,4],[52,4],[1,1],[2,1],[3,1],[4,1],[6,1]] as const)for(const big of [true,false])for(const [w,h] of [[5,3],[7,4],[1,1]] as const)for(const aligned of [true,false]){
  const payload=dpx8Payload(w,h,components,noise(w*h*components,n),aligned);
  await md5(put(`s${n++}.dpx`,writeDpx({width:w,height:h,descriptor,bits:8,big,payload,packing:n%3})));
 }
 const base:DpxSpec={width:6,height:4,descriptor:50,bits:8,payload:dpx8Payload(6,4,3,noise(72,9))};
 const variants:Record<string,Partial<DpxSpec>>={
  // Aspect ratios: reduced to 16 bits, zero, negative (signed reads) and ones av_image_check_sar rejects.
  sar:{sar:[4,3]},sarbig:{sar:[1000000,999999]},sarzero:{sar:[0,0]},sarneg:{sar:[0xffffffff,1]},sartiny:{sar:[1,100000]},sarmax:{sar:[65537,65536]},sar16:{sar:[65536,3]},sarwide:{sar:[100000,1]},
  // Larger data offsets with the film and television frame rates, a time code and a colour range.
  offset:{offset:2048,filmRate:30,tvRate:29.97,timecode:0x01020304,range:[0,255]},offset2:{offset:4000,tvRate:24,range:[16,235]},
  // Header versions other than V1.0, an encryption key, transfer and colorimetric codes, a creator and a device.
  v2:{version:'V2.0'},vx:{version:'XXXX'},crypt:{encryption:7},codes:{transfer:6,colorimetric:6},codes2:{transfer:99,colorimetric:77},
  names:{creator:'Lasergraphics Inc.',device:'Scanity'},trailing:{trailing:333},
 };
 for(const [name,variant] of Object.entries(variants))for(const big of [true,false])await md5(put(`v-${name}-${big?'b':'l'}.dpx`,writeDpx({...base,big,...variant})));
 // A sample aspect ratio reaches the frame listing header.
 await compare(['-i','v-sar-b.dpx','-f','framecrc'],'out.crc');
},1800000);

it('decodes 10-bit packed RGB with methods A and B, both byte orders and padding bits like Native',async()=>{
 let n=0;
 for(const method of ['A','B'] as const)for(const big of [true,false])for(const [w,h] of SIZES)for(const pad of [0,3]){
  const payload=dpx10RgbPayload(rgb10(w*h,n),big,method,pad);
  await md5(put(`t${n++}.dpx`,writeDpx({width:w,height:h,descriptor:50,bits:10,big,packing:method==='A'?1:2,payload})));
 }
 // Packing values above 2 read like method B; unpadded writers (Scanity, Lasergraphics) and surplus data.
 for(const packing of [3,255])await md5(put(`tp${packing}.dpx`,writeDpx({width:9,height:3,descriptor:50,bits:10,packing,payload:dpx10RgbPayload(rgb10(27,packing),true,'B',1)})));
 for(const spec of [{device:'Scanity'},{creator:'Lasergraphics Inc.'},{trailing:100}])await md5(put(`tu${n++}.dpx`,writeDpx({width:11,height:5,descriptor:50,bits:10,payload:dpx10RgbPayload(rgb10(55,n),false,'A',2),...spec})));
 // Garbage words: every bit pattern of the padding and the component fields.
 await md5(put('tn.dpx',writeDpx({width:31,height:9,descriptor:50,bits:10,payload:noise(31*9*4,5)})));
 await md5(put('tnb.dpx',writeDpx({width:31,height:9,descriptor:50,bits:10,packing:2,big:false,payload:noise(31*9*4,6)})));
},1800000);

it('reports DPX decoding errors with Native statuses, -xerror and the codec parameters of failed pictures',async()=>{
 const good=writeDpx({width:6,height:4,descriptor:50,bits:8,payload:dpx8Payload(6,4,3,noise(72,1))});
 const spec={width:6,height:4,descriptor:50,bits:8,payload:dpx8Payload(6,4,3,noise(72,1))};
 const cases:Record<string,Uint8Array>={
  short:good.subarray(0,1634),edge:good.subarray(0,1635),magic:writeDpx({...spec,magic:'SDPY'}),offset:writeDpx({...spec,offset:5000}),
  zero:writeDpx({...spec,width:0}),negative:writeDpx({...spec,height:0xffffffff}),huge:writeDpx({...spec,width:100000,height:100000}),
  rle:writeDpx({...spec,encoding:1}),rle7:writeDpx({...spec,encoding:7,big:false}),descriptor:writeDpx({...spec,descriptor:7}),
  bits32big:writeDpx({...spec,bits:40}),
  // 32-bit float pictures fail the bits_per_raw_sample > 31 check before their pixel formats are chosen.
  float:writeDpx({width:2,height:2,descriptor:6,bits:32,payload:new Uint8Array(16)}),floatrgb:writeDpx({width:2,height:2,descriptor:50,bits:32,big:false,payload:new Uint8Array(48)}),bits1:writeDpx({...spec,bits:1}),bits64:writeDpx({...spec,bits:64}),bits9:writeDpx({...spec,bits:9}),
  packing:writeDpx({width:3,height:2,descriptor:50,bits:10,packing:0,payload:new Uint8Array(24)}),
  overread:good.subarray(0,good.length-10),format:writeDpx({width:4,height:2,descriptor:100,bits:10,payload:new Uint8Array(64)}),
  format2:writeDpx({width:4,height:2,descriptor:52,bits:16,payload:new Uint8Array(64)}),
  unpadded:writeDpx({width:5,height:3,descriptor:50,bits:10,device:'Scanity',payload:new Uint8Array(40)}),
 };
 for(const [name,data] of Object.entries(cases)){
  put(`e-${name}.dpx`,data);
  await md5(`e-${name}.dpx`,['-f','image2']);
  await compare(['-xerror','-f','image2','-i',`e-${name}.dpx`,'-f','framecrc'],'out.crc');
 }
 // Sequences mixing failed and decoded pictures: error rates, -xerror and the parameters failed packets leave.
 const seq=(prefix:string,files:readonly Uint8Array[])=>files.forEach((data,index)=>put(`${prefix}${index+1}.dpx`,data));
 seq('m',[cases.rle!,good,cases.descriptor!,good]);
 await compare(['-start_number','1','-i','m%d.dpx','-f','framemd5'],'out.md5');
 await compare(['-xerror','-start_number','1','-i','m%d.dpx','-f','framemd5'],'out.md5');
 await compare(['-max_error_rate','0.2','-start_number','1','-i','m%d.dpx','-f','framecrc'],'out.crc');
 seq('f',[cases.rle!,cases.overread!,cases.magic!]);
 await compare(['-start_number','1','-i','f%d.dpx','-f','framemd5'],'out.md5');
},1800000);

it('reads DPX image2 sequences, content under other names and stream copies like Native',async()=>{
 for(let i=1;i<=4;i++)put(`q${i}.dpx`,writeDpx({width:7,height:3,descriptor:51,bits:8,big:i%2===0,payload:dpx8Payload(7,3,4,noise(84,i))}));
 await compare(['-start_number','1','-i','q%d.dpx','-f','framemd5'],'out.md5');
 await compare(['-start_number','1','-i','q%d.dpx','-f','rawvideo'],'out.raw');
 await compare(['-framerate','7','-start_number','1','-i','q%d.dpx','-f','framecrc'],'out.crc');
 await compare(['-f','image2','-start_number','1','-i','q%d.dpx','-c','copy','-f','framecrc'],'out.crc');
 await compare(['-start_number','1','-i','q%d.dpx','-c','copy','-f','image2pipe'],'out.bin');
 await compare(['-start_number','2','-i','q%d.dpx','-frames:v','2','-f','framemd5'],'out.md5');
 // DPX content under another name: dpx_probe (51) claims it.
 put('picture.bin',readFileSync(join(root,'q2.dpx')));
 await md5('picture.bin');
 await compare(['-i','q3.dpx','-c','copy','-f','framemd5'],'out.md5');
 await compare(['-f','dpx_pipe','-framerate','5','-i','q1.dpx','-f','framecrc'],'out.crc');
 // A dpx_pipe input is one packet: a concatenation decodes as its first picture.
 put('two.dpx',Uint8Array.from([...readFileSync(join(root,'q1.dpx')),...readFileSync(join(root,'q2.dpx'))]));
 await md5('two.dpx',['-f','dpx_pipe']);
},1800000);

it('refuses pictures dpx.c decodes to pixel formats this port does not store, and unported options',async()=>{
 const refusals:Record<string,DpxSpec>={
  rgb48:{width:4,height:2,descriptor:50,bits:16,payload:new Uint8Array(48)},rgba64:{width:4,height:2,descriptor:51,bits:16,big:false,payload:new Uint8Array(64)},
  gray16:{width:4,height:2,descriptor:6,bits:16,payload:new Uint8Array(16)},gbrp12:{width:4,height:2,descriptor:50,bits:12,payload:new Uint8Array(48)},
  gbrap10:{width:3,height:2,descriptor:51,bits:10,payload:new Uint8Array(32)},gray10:{width:3,height:2,descriptor:6,bits:10,payload:new Uint8Array(8)},
  gray12:{width:4,height:2,descriptor:6,bits:12,payload:new Uint8Array(16)},
  uyvy:{width:4,height:2,descriptor:100,bits:8,payload:new Uint8Array(16)},yuv444:{width:4,height:2,descriptor:102,bits:8,payload:new Uint8Array(24)},
  yuva444:{width:4,height:2,descriptor:103,bits:8,payload:new Uint8Array(32)},
 };
 for(const [name,spec] of Object.entries(refusals)){
  put(`r-${name}.dpx`,writeDpx(spec));
  await refused(['-i',`r-${name}.dpx`,'-f','framemd5'],'out.md5',/DPX pictures decoded as \w+ .* are not implemented/);
 }
 // A later picture of a sequence is refused before the output opens too.
 put('rs1.dpx',writeDpx({width:4,height:2,descriptor:50,bits:8,payload:new Uint8Array(24)}));put('rs2.dpx',writeDpx(refusals.rgb48!));
 await refused(['-start_number','1','-i','rs%d.dpx','-f','framemd5'],'out.md5',/DPX pictures decoded as rgb48be/);
 // A .dpx name whose content dpx_probe rejects (Native probes other demuxers).
 put('junk.dpx',noise(4000,3));
 await refused(['-i','junk.dpx','-f','framecrc'],'out.crc',/\.dpx input whose content dpx_probe does not claim/,69);
 for(const option of ['-pixel_format','-video_size','-frame_size'])await refused(['-f','dpx_pipe',option,'1','-i','q1.dpx','-f','framecrc'],'out.crc',new RegExp(`dpx_pipe ${option}`),option==='-frame_size'?0:234);
},1800000);
