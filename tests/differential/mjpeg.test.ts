import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {it,expect,afterAll} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pinnedReference} from '../helpers/reference-identity.js';
import {writeJpeg,noiseLevels,standardLuminanceQuant} from '../helpers/jpeg-writer.js';
pinnedReference();
const scratch=mkdtempSync(join(tmpdir(),'edge-mjpeg-'));
afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
const fixtureDir='tests/fixtures/mjpeg';
const manifest=JSON.parse(readFileSync(join(fixtureDir,'manifest.json'),'utf8')) as {fixtures:Record<string,{sha256:string}>};
const fixture=(name:string)=>{const data=new Uint8Array(readFileSync(join(fixtureDir,name+'.jpg')));expect(createHash('sha256').update(data).digest('hex'),name).toBe(manifest.fixtures[name]!.sha256);return data;};
const fixtureNames=Object.keys(manifest.fixtures);
interface Run {readonly exitCode:number;readonly output:Uint8Array|null;readonly diagnostics:unknown}
async function edge(input:Uint8Array,before:readonly string[],after:readonly string[],url:string):Promise<Run>{
 const chunks:Uint8Array[]=[];let committed=false;
 const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:67108864,maxBufferBytes:4194304,maxCpuTimeMs:60000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,4093));}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){committed=true;},async abort(){chunks.length=0;}};}}});
 const result=await api.exec([...before,'-i',url,...after,'/output']);
 return {exitCode:result.exitCode,output:committed?Buffer.concat(chunks):null,diagnostics:result.diagnostics};
}
/** Native reads a file named like the Edge URL (probing sees the same extension), or stdin when the URL is /pipe. */
function native(input:Uint8Array,before:readonly string[],after:readonly string[],url:string){
 let source='pipe:0';
 if(url!=='/pipe'){source=join(scratch,url.slice(1));writeFileSync(source,input);}
 return spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i',source,...after,'pipe:1'],{input:url==='/pipe'?input:undefined,timeout:20000,maxBuffer:1<<26});
}
interface Case {readonly name:string;readonly input:Uint8Array;readonly before:readonly string[];readonly after:readonly string[];readonly url?:string}
/** Byte-exact output and exit status against the pinned Native ffmpeg. */
async function compare(cases:readonly Case[]):Promise<number>{
 for(const row of cases){
  const url=row.url??'/input.jpg',reference=native(row.input,row.before,row.after,url),actual=await edge(row.input,row.before,row.after,url==='/pipe'?'/input':url);
  expect(actual.exitCode,row.name+' '+String(reference.stderr)+JSON.stringify(actual.diagnostics)).toBe(reference.status);
  expect(Buffer.from(actual.output??new Uint8Array()).equals(reference.stdout),row.name).toBe(true);
 }
 return cases.length;
}
const q=standardLuminanceQuant,q2=q.map(v=>Math.min(255,v*2));
const ycc=(h:number,v:number)=>[{id:1,h,v,tq:0},{id:2,h:1,v:1,tq:1},{id:3,h:1,v:1,tq:1}];
const jfif=(num:number,den:number)=>({marker:0xe0,payload:Uint8Array.of(0x4a,0x46,0x49,0x46,0,1,2,0,num>>8,num&255,den>>8,den&255,0,0)});
const crafted:Record<string,Uint8Array>={
 gray:writeJpeg({width:37,height:23,components:[{id:1,h:1,v:1,tq:0}],quant:[{index:0,values:q}],levels:noiseLevels(1)}),
 'gray-2x2-sar':writeJpeg({width:21,height:19,components:[{id:1,h:2,v:2,tq:0}],quant:[{index:0,values:q}],levels:noiseLevels(2),segments:[jfif(4,3)]}),
 'yuvj440p':writeJpeg({width:29,height:35,components:ycc(1,2),quant:[{index:0,values:q},{index:1,values:q2}],levels:noiseLevels(6)}),
 'yuvj411p':writeJpeg({width:45,height:19,components:ycc(4,1),quant:[{index:0,values:q},{index:1,values:q2}],levels:noiseLevels(7)}),
 'yuvj420p-2x2-all':writeJpeg({width:30,height:22,components:[{id:1,h:2,v:2,tq:0},{id:2,h:2,v:2,tq:1},{id:3,h:2,v:2,tq:1}],quant:[{index:0,values:q},{index:1,values:q2}],levels:noiseLevels(14)}),
 'restart-3-fill':writeJpeg({width:61,height:47,components:ycc(2,2),quant:[{index:0,values:q},{index:1,values:q}],levels:noiseLevels(8),restartInterval:3,fillBeforeRestart:2}),
 'restart-1':writeJpeg({width:40,height:24,components:ycc(2,1),quant:[{index:0,values:q},{index:1,values:q}],levels:noiseLevels(9),restartInterval:1}),
 'separate-scans':writeJpeg({width:33,height:21,components:ycc(2,1),quant:[{index:0,values:q},{index:1,values:q}],levels:noiseLevels(10),scans:[{components:[0]},{components:[1,2]}]}),
 'default-tables':writeJpeg({width:20,height:20,components:[{id:1,h:1,v:1,tq:0}],quant:[{index:0,values:q}],levels:noiseLevels(11,20,6),omitHuffmanTables:true}),
 'wrapping-16bit-quant':writeJpeg({width:16,height:16,components:[{id:1,h:1,v:1,tq:0}],quant:[{index:0,precision:1,values:Array.from({length:64},(_,i)=>i%3?65535:255)}],levels:noiseLevels(12,30000,40)}),
 'saturating':writeJpeg({width:24,height:16,components:ycc(1,1),quant:[{index:0,values:new Array(64).fill(255)},{index:1,values:new Array(64).fill(255)}],levels:noiseLevels(13,2000,60)}),
 'truncated-scan':writeJpeg({width:64,height:48,components:ycc(2,2),quant:[{index:0,values:q},{index:1,values:q}],levels:noiseLevels(15),truncateScan:500,omitEoi:true}),
 'itu601':writeJpeg({width:30,height:20,components:ycc(2,2),quant:[{index:0,values:q},{index:1,values:q}],levels:noiseLevels(16),segments:[{marker:0xfe,payload:new TextEncoder().encode('CS=ITU601')}]}),
};
const outputs=[['-f','framemd5'],['-bitexact','-f','framemd5'],['-f','framecrc'],['-f','rawvideo']] as const;

it('decodes every reference-encoded fixture like Native through the probed single-file route',async()=>{
 const cases:Case[]=[];
 for(const name of fixtureNames)for(const output of outputs)cases.push({name:`${name} ${output.join(' ')}`,input:fixture(name),before:[],after:[...output],url:`/${name}.jpg`});
 expect(await compare(cases)).toBe(44);
},120000);

it('matches the C simple IDCT selected by -idct simple and -cpuflags 0',async()=>{
 const cases:Case[]=[];
 for(const name of fixtureNames)for(const before of [['-idct','simple'],['-cpuflags','0'],['-idct','simpleneon']])cases.push({name:`${name} ${before.join(' ')}`,input:fixture(name),before,after:['-f','framemd5'],url:`/${name}.jpg`});
 expect(await compare(cases)).toBe(33);
},120000);

it('decodes crafted layouts, restart intervals, tables and truncated scans through jpeg_pipe like Native',async()=>{
 const cases:Case[]=[];
 for(const [name,input] of Object.entries(crafted))for(const output of [['-f','framemd5'],['-f','rawvideo']])for(const before of [['-f','jpeg_pipe'],['-f','jpeg_pipe','-idct','simple']])cases.push({name:`${name} ${before.join(' ')} ${output.join(' ')}`,input,before,after:[...output],url:'/pipe'});
 expect(await compare(cases)).toBe(52);
},120000);

it('filters, resizes and converts decoded pictures with Native sample aspect ratios',async()=>{
 const filters:readonly (readonly string[])[]=[
  ['-vf','scale=32:24'],['-vf','scale=40:30:flags=bicubic,format=rgb24'],['-vf','hflip'],['-vf','vflip'],['-vf','transpose'],['-vf','transpose=clock,scale=20:30'],
  ['-pix_fmt','rgb24'],['-pix_fmt','yuv420p'],['-pix_fmt','gray'],['-s','40x30'],['-vf','format=yuv420p'],
  ['-vf','crop=20:10:3:5'],['-vf','negate'],['-vf','unsharp'],['-vf','hue=s=0'],
 ];
 const inputs:[string,Uint8Array][]=[['yuvj420p-67x43',fixture('yuvj420p-67x43')],['yuvj422p-97x61-noise',fixture('yuvj422p-97x61-noise')],['yuvj444p-45x27',fixture('yuvj444p-45x27')],['yuvj420p-sar-3x2-40x30',fixture('yuvj420p-sar-3x2-40x30')],['yuv420p-itu601-45x27',fixture('yuv420p-itu601-45x27')],['gray-2x2-sar',crafted['gray-2x2-sar']!]];
 const cases:Case[]=[];
 // unsharp on gray negotiates yuvj444p, which the filter library refuses (checked in the unit suite).
 for(const [name,input] of inputs)for(const filter of filters)if(!(name.startsWith('gray')&&filter[1]==='unsharp'))cases.push({name:`${name} ${filter.join(' ')}`,input,before:['-f','jpeg_pipe'],after:[...filter,'-f','framemd5'],url:'/pipe'});
 // vf_scale passes an unchanged frame through with its unreduced ratio; a yuvj-to-yuv change of the same size reduces it.
 for(const filter of [['-vf','scale=40:30'],['-vf','scale=40:30,format=yuv420p'],['-s','40x30','-pix_fmt','yuv420p'],['-pix_fmt','yuvj420p']])cases.push({name:`sar same-size ${filter.join(' ')}`,input:fixture('yuvj420p-sar-3x2-40x30'),before:['-f','jpeg_pipe'],after:[...filter,'-f','framemd5'],url:'/pipe'});
 expect(await compare(cases)).toBe(93);
},180000);

it('parses multi-picture jpeg_pipe and image2pipe streams, frame limits, rates and decode errors like Native',async()=>{
 const same=(seed:number)=>writeJpeg({width:40,height:24,components:ycc(2,2),quant:[{index:0,values:q},{index:1,values:q2}],levels:noiseLevels(seed)});
 const concat=(...parts:Uint8Array[])=>{const out=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;};
 const three=concat(same(21),same(22),same(23));
 const corrupt=same(24);corrupt[corrupt.indexOf(0xdb,2)+3]=0x20;// DQT precision 2: the packet fails.
 const withError=concat(same(21),corrupt,same(23),same(25));
 const big=fixture('yuvj420p-320x240'),bigPair=concat(big,big,new TextEncoder().encode('trailing'));
 const cases:Case[]=[];
 for(const output of outputs)cases.push({name:`three ${output.join(' ')}`,input:three,before:['-f','jpeg_pipe'],after:[...output],url:'/pipe'});
 cases.push({name:'three image2pipe -c:v mjpeg',input:three,before:['-f','image2pipe','-c:v','mjpeg'],after:['-f','framecrc'],url:'/pipe'});
 cases.push({name:'three -framerate 10',input:three,before:['-framerate','10','-f','jpeg_pipe'],after:['-f','framemd5'],url:'/pipe'});
 cases.push({name:'three -frames:v 2',input:three,before:['-f','jpeg_pipe'],after:['-frames:v','2','-f','framemd5'],url:'/pipe'});
 cases.push({name:'three -vf scale',input:three,before:['-f','jpeg_pipe'],after:['-vf','scale=20:12','-f','framecrc'],url:'/pipe'});
 cases.push({name:'big pair image2pipe probed',input:bigPair,before:['-f','image2pipe'],after:['-f','framemd5'],url:'/pipe'});
 cases.push({name:'big pair jpeg_pipe rawvideo',input:bigPair,before:['-f','jpeg_pipe'],after:['-f','rawvideo'],url:'/pipe'});
 for(const output of [['-f','framemd5'],['-f','rawvideo'],['-f','framecrc']])cases.push({name:`decode error ${output.join(' ')}`,input:withError,before:['-f','jpeg_pipe'],after:[...output],url:'/pipe'});
 cases.push({name:'decode error -xerror',input:withError,before:['-xerror','-f','jpeg_pipe'],after:['-f','framemd5'],url:'/pipe'});
 cases.push({name:'decode error -max_error_rate 0.2',input:withError,before:['-max_error_rate','0.2','-f','jpeg_pipe'],after:['-f','framemd5'],url:'/pipe'});
 cases.push({name:'corrupt only',input:corrupt,before:['-f','jpeg_pipe'],after:['-f','framemd5'],url:'/pipe'});
 cases.push({name:'no SOI at all',input:new TextEncoder().encode('not a jpeg at all'),before:['-f','jpeg_pipe'],after:['-f','framemd5'],url:'/pipe'});
 cases.push({name:'empty',input:new Uint8Array(0),before:['-f','jpeg_pipe'],after:['-f','framemd5'],url:'/pipe'});
 expect(await compare(cases)).toBe(18);
},180000);

it('probes undeclared inputs like av_probe_input_buffer2 and honours EXIF orientation only with -noautorotate',async()=>{
 const big=fixture('yuvj420p-320x240'),small=fixture('yuvj420p-67x43'),tail=new TextEncoder().encode('junk after EOI');
 const withTail=(data:Uint8Array)=>{const out=new Uint8Array(data.length+tail.length);out.set(data);out.set(tail,data.length);return out;};
 const exif=(orientation:number)=>{const payload=new Uint8Array([0x45,0x78,0x69,0x66,0,0,0x49,0x49,42,0,8,0,0,0,1,0,0x12,1,3,0,1,0,0,0,orientation,0,0,0,0,0,0,0]);return new Uint8Array([...small.subarray(0,2),0xff,0xe1,0,payload.length+2,...payload,...small.subarray(2)]);};
 const cases:Case[]=[
  // EOI beyond the first 2048 bytes: image2 (score 50) wins over jpeg_pipe for a .jpg name; junk stays in the one packet.
  {name:'big .jpg image2 with junk',input:withTail(big),before:[],after:['-f','framemd5'],url:'/big.jpg'},
  {name:'big .JPEG image2',input:big,before:[],after:['-f','framecrc'],url:'/big.JPEG'},
  // Without an image2 extension jpeg_pipe wins once a probe round reaches EOI.
  {name:'big no extension jpeg_pipe',input:withTail(big),before:[],after:['-f','framemd5'],url:'/big'},
  {name:'small .jpg jpeg_pipe with junk',input:withTail(small),before:[],after:['-f','framemd5'],url:'/small.jpg'},
  {name:'small .png name jpeg_pipe',input:small,before:[],after:['-f','framemd5'],url:'/small.png'},
  {name:'declared image2',input:withTail(big),before:['-f','image2'],after:['-f','framemd5'],url:'/declared.jpg'},
  {name:'exif orientation 1',input:exif(1),before:[],after:['-f','framemd5'],url:'/exif1.jpg'},
  {name:'exif orientation 6 -noautorotate',input:exif(6),before:['-noautorotate'],after:['-f','framemd5'],url:'/exif6.jpg'},
  {name:'exif orientation 3 -noautorotate scaled',input:exif(3),before:['-noautorotate'],after:['-vf','scale=30:20','-f','framemd5'],url:'/exif3.jpg'},
 ];
 expect(await compare(cases)).toBe(9);
 // Native rotates these; Edge refuses before any output.
 const rotated=await edge(exif(6),[],['-f','framemd5'],'/exif6.jpg');
 expect([rotated.exitCode,rotated.output]).toEqual([1,null]);
 expect(native(exif(6),[],['-f','framemd5'],'/exif6n.jpg').status).toBe(0);
},120000);

it('falls back to the file name codec when the image2 codec probe rejects the data, like img_read_header',async()=>{
 const small=fixture('yuvj420p-67x43'),big=fixture('yuvj420p-320x240'),tail=new TextEncoder().encode('junk after EOI');
 const concat=(...parts:Uint8Array[])=>{const out=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;};
 // Two pictures: the second SOI inside the first 2048 bytes makes jpeg_probe return 0; junk before SOI makes it non-FFD8.
 const pair=concat(small,small),junkLead=concat(Uint8Array.of(1,2,3,0xff,0xff),small);
 const cases:Case[]=[
  {name:'image2pipe rejected pair .jpg',input:pair,before:['-f','image2pipe'],after:['-f','framemd5'],url:'/pair.jpg'},
  {name:'image2pipe rejected pair .jpeg rawvideo',input:pair,before:['-f','image2pipe'],after:['-f','rawvideo'],url:'/pair.jpeg'},
  {name:'image2pipe rejected pair .JPG framecrc',input:pair,before:['-f','image2pipe'],after:['-f','framecrc'],url:'/pair.JPG'},
  {name:'image2pipe rejected pair no extension',input:pair,before:['-f','image2pipe'],after:['-f','framemd5'],url:'/pair'},
  {name:'image2pipe rejected pair stdin',input:pair,before:['-f','image2pipe'],after:['-f','framemd5'],url:'/pipe'},
  {name:'image2pipe junk lead .jpg',input:junkLead,before:['-f','image2pipe'],after:['-f','framemd5'],url:'/junk-lead.jpg'},
 ];
 // The probed image2 demuxer takes its codec from jpeg_probe on the first 2048 bytes, not from a non-JPEG name.
 for(const extension of ['png','bmp','tif','webp','pgm'])cases.push({name:`big .${extension} image2 probed mjpeg`,input:extension==='png'?concat(big,tail):big,before:[],after:['-f','framemd5'],url:`/big.${extension}`});
 cases.push({name:'big .bmp image2 probed mjpeg rawvideo',input:big,before:[],after:['-f','rawvideo'],url:'/big-raw.bmp'});
 expect(await compare(cases)).toBe(12);
 // A rejected probe under a name for another codec: Native picks that decoder (none for png in the pinned build); Edge refuses.
 const refused=await edge(pair,['-f','image2pipe'],['-f','framemd5'],'/pair.png');
 expect([refused.exitCode,refused.output,JSON.stringify(refused.diagnostics)]).toEqual([1,null,expect.stringContaining('jpeg_probe rejects')]);
 expect(native(pair,['-f','image2pipe'],['-f','framemd5'],'/pair.png').status).not.toBe(0);
 // EOI past 2048 bytes (image2 wins) and a second SOI inside them (jpeg_probe rejects): the png name decides in Native.
 const bigRejected=concat(big.subarray(0,1000),small,big.subarray(1000));
 const refusedImage2=await edge(bigRejected,[],['-f','framemd5'],'/rejected.png');
 expect([refusedImage2.exitCode,refusedImage2.output,JSON.stringify(refusedImage2.diagnostics)]).toEqual([1,null,expect.stringContaining('jpeg_probe rejects')]);
 expect(native(bigRejected,[],['-f','framemd5'],'/rejected.png').status).not.toBe(0);
},120000);

it('runs through the Node CLI launcher like Native',()=>{
 const root=mkdtempSync(join(scratch,'cli-'));
 for(const name of ['yuvj422p-restart-160x120','yuvj420p-sar-3x2-40x30'])writeFileSync(join(root,name+'.jpg'),fixture(name));
 const small=fixture('yuvj420p-67x43'),pair=new Uint8Array(small.length*2);pair.set(small);pair.set(small,small.length);writeFileSync(join(root,'pair.jpg'),pair);
 const commands:[string[],string[]][]=[
  [['-i','yuvj422p-restart-160x120.jpg'],['-f','framemd5']],
  [['-i','yuvj420p-sar-3x2-40x30.jpg'],['-vf','scale=30:30','-pix_fmt','rgb24','-f','framecrc']],
  [['-f','jpeg_pipe','-i','yuvj422p-restart-160x120.jpg'],['-f','rawvideo']],
  [['-f','image2pipe','-i','pair.jpg'],['-f','framemd5']],
 ];
 let index=0;
 for(const [pre,post] of commands){
  const name=`cli-${index++}`,reference=spawnSync('.build/reference/ffmpeg',['-v','error','-y',...pre.map(arg=>arg.endsWith('.jpg')?join(root,arg):arg),...post,join(root,name+'.native')]);
  expect(reference.status).toBe(0);
  const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--',...pre.map(arg=>arg.endsWith('.jpg')?'/'+arg:arg),...post,`/${name}.edge`],{encoding:'utf8',timeout:60000});
  expect(run.status,run.stderr+run.stdout).toBe(0);
  expect(readFileSync(join(root,name+'.edge')).equals(readFileSync(join(root,name+'.native'))),post.join(' ')).toBe(true);
 }
},120000);
