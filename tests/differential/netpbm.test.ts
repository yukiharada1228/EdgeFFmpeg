import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect,afterAll} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {decoderFixtures,binaryPnm,asciiPnm,pam,pgmyuv,concat,bytes} from '../helpers/netpbm-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
const scratch=mkdtempSync(join(tmpdir(),'edge-netpbm-'));
afterAll(()=>rmSync(scratch,{recursive:true,force:true}));
interface Run {readonly exitCode:number;readonly output:Uint8Array|null;readonly diagnostics:unknown}
async function edge(input:Uint8Array,before:readonly string[],after:readonly string[],url='/input'):Promise<Run>{
 const chunks:Uint8Array[]=[];let committed=false;
 const api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:20000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(at,length){return input.subarray(Number(at),Number(at)+Math.min(length,13));}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){committed=true;},async abort(){chunks.length=0;}};}}});
 const result=await api.exec([...before,'-i',url,...after,'/output']);
 return {exitCode:result.exitCode,output:committed?Buffer.concat(chunks):null,diagnostics:result.diagnostics};
}
function native(input:Uint8Array,before:readonly string[],after:readonly string[],file?:string){
 let source='pipe:0';if(file){source=join(scratch,file);writeFileSync(source,input);}
 return spawnSync('.build/reference/ffmpeg',['-v','error','-threads','1',...before,'-i',source,...after,'pipe:1'],{input:file?undefined:input,timeout:10000,maxBuffer:8388608});
}
interface Case {readonly name:string;readonly input:Uint8Array;readonly before:readonly string[];readonly after:readonly string[];readonly file?:string;readonly url?:string}
/** Byte-exact output and exit status against the pinned Native ffmpeg. */
async function compare(cases:readonly Case[]):Promise<number>{
 for(const row of cases){
  const reference=native(row.input,row.before,row.after,row.file),actual=await edge(row.input,row.before,row.after,row.url);
  expect(actual.exitCode,row.name+' '+String(reference.stderr)+JSON.stringify(actual.diagnostics)).toBe(reference.status);
  expect(Buffer.from(actual.output??new Uint8Array()),row.name).toEqual(reference.stdout);
 }
 return cases.length;
}
const outputs=[['-f','rawvideo'],['-f','framecrc'],['-bitexact','-f','framemd5'],['-f','framemd5']] as const;
it('decodes every P2/P3/P5/P6/P7 and pgmyuv layout and maxval branch like Native on rawvideo, framecrc and framemd5',async()=>{
 const cases:Case[]=[];
 for(const fixture of decoderFixtures())for(const output of outputs)cases.push({name:`${fixture.name} ${output.join(' ')}`,input:fixture.data,before:['-f',fixture.codec+'_pipe'],after:[...output]});
 expect(await compare(cases)).toBe(160);
});
it('selects the decoder from image2pipe -c:v, the *_pipe probes and the pgmyuv extension like Native',async()=>{
 const cases:Case[]=[];
 for(const fixture of decoderFixtures()){
  cases.push({name:fixture.name+' image2pipe',input:fixture.data,before:['-f','image2pipe','-c:v',fixture.codec],after:['-f','framecrc']});
  // pnm_probe needs a digit or '#' after the magic line; P7 headers start with WIDTH and are never probed.
  if(fixture.codec!=='pam'&&fixture.codec!=='pgmyuv')cases.push({name:fixture.name+' probed',input:fixture.data,before:[],after:['-f','framecrc']},{name:fixture.name+' image2pipe probed',input:fixture.data,before:['-f','image2pipe'],after:['-f','framecrc']});
 }
 const yuv=pgmyuv(8,6,255,7);
 cases.push({name:'pgmyuv extension probe',input:yuv,before:[],after:['-f','framecrc'],file:'clip.pgmyuv',url:'/clip.PGMYUV'});
 cases.push({name:'pgmyuv extension image2pipe probe',input:yuv,before:['-f','image2pipe'],after:['-f','framecrc'],file:'clip.pgmyuv',url:'/clip.pgmyuv'});
 cases.push({name:'pgm without pgmyuv extension',input:yuv,before:[],after:['-f','framecrc'],file:'clip.pgm',url:'/clip.pgm'});
 cases.push({name:'probe CR before LF',input:concat(new TextEncoder().encode('P5\r\r\n2 2\n255\n'),bytes(4,3)),before:[],after:['-f','framecrc']});
 expect(await compare(cases)).toBe(78);
});
const encoders:readonly (readonly [string,string,readonly string[]])[]=[
 ['pgm','gray',[]],['pgm','gray16be',[]],['ppm','rgb24',[]],['ppm','rgb48be',[]],['pgmyuv','yuv420p',[]],
 ['pam','rgb24',[]],['pam','rgba',[]],['pam','rgb48be',[]],['pam','rgba64be',[]],['pam','gray',[]],['pam','ya8',[]],['pam','gray16be',[]],['pam','ya16be',[]],['pam','monob',[]],
];
const rawBytes:Readonly<Record<string,number>>={gray:1,gray16be:2,rgb24:3,rgb48be:6,yuv420p:1.5,rgba:4,rgba64be:8,ya8:2,ya16be:4,monob:0.125};
it('encodes rawvideo input with every encoder pixel format to image2pipe and framecrc like Native',async()=>{
 const cases:Case[]=[];
 for(const [codec,format] of encoders)for(const [width,height] of [[8,6],[7,5]] as const){
  if(codec==='pgmyuv'&&width&1)continue;
  const frame=format==='monob'?Math.ceil(width/8)*height:width*height*rawBytes[format]!,input=bytes(frame*3,width*31+format.length);
  const before=['-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`];
  cases.push({name:`${codec} ${format} ${width}x${height} image2pipe`,input,before,after:['-c:v',codec,'-f','image2pipe']});
  cases.push({name:`${codec} ${format} ${width}x${height} framecrc`,input,before,after:['-c:v',codec,'-frames:v','2','-f','framecrc']});
 }
 const rgb=bytes(8*6*3*2,77);
 for(const [codec,filter] of [['pgm','hflip'],['pam','vflip'],['ppm','negate'],['pgmyuv','hflip']] as const)cases.push({name:`rawvideo rgb24 -vf ${filter} -c:v ${codec}`,input:rgb,before:['-f','rawvideo','-pixel_format','rgb24','-video_size','8x6'],after:['-vf',filter,'-c:v',codec,'-f','framecrc']});
 expect(await compare(cases)).toBe(58);
});
it('re-encodes decoded PNM frames with negotiated, byte-swapped and converted encoder formats like Native',async()=>{
 const fixtures=decoderFixtures(),pick=(name:string)=>fixtures.find(fixture=>fixture.name===name)!;
 const rows:[string,string,readonly string[]][]=[
  ['p5-255','pgm',[]],['p5-100','pgm',[]],['p5-1000','pgm',[]],['p5-65535','pgm',[]],['p2-1000','pgm',[]],
  ['p6-255','ppm',[]],['p6-4095','ppm',[]],['p3-65535','ppm',[]],['p6-255','pgm',[]],['p5-255','ppm',[]],
  ['pgmyuv-255','pgmyuv',[]],['pgmyuv-65535','pgmyuv',[]],['pgmyuv-5000','pgmyuv',[]],
  ['p7-mono','pam',[]],['p7-gray-255','pam',[]],['p7-gray-65535','pam',[]],['p7-ya-255','pam',[]],['p7-ya-1000','pam',[]],
  ['p7-rgb-255','pam',[]],['p7-rgb-2000','pam',[]],['p7-rgba-255','pam',[]],['p7-rgba-65535','pam',[]],
  ['p5-255','pam',[]],['p6-255','pam',[]],['p6-65535','pam',[]],['p5-65535','pam',[]],
  ['p5-255','rawvideo',['-pix_fmt','gray']],['p5-1000','rawvideo',['-pix_fmt','gray16be']],['p6-65535','rawvideo',['-pix_fmt','rgb48be']],
  ['p6-255','pgm',['-pix_fmt','gray']],['p5-65535','pgm',['-pix_fmt','gray16be']],['p6-255','pam',['-pix_fmt','rgba']],['p7-rgba-255','pam',['-pix_fmt','rgb24']],
 ];
 const cases:Case[]=[];
 for(const [name,codec,extra] of rows){const fixture=pick(name);cases.push({name:`${name} -> ${codec} ${extra.join(' ')}`,input:fixture.data,before:['-f',fixture.codec+'_pipe'],after:['-c:v',codec,...extra,'-f','framecrc']});if(codec!=='rawvideo')cases.push({name:`${name} -> ${codec} image2pipe`,input:fixture.data,before:['-f',fixture.codec+'_pipe'],after:['-c:v',codec,...extra,'-f','image2pipe']});}
 expect(await compare(cases)).toBe(63);
});
it('chooses incompatible -pix_fmt requests and yuv4mpegpipe outputs like Native',async()=>{
 const fixtures=decoderFixtures(),pick=(name:string)=>fixtures.find(fixture=>fixture.name===name)!;
 const rows:[string,readonly string[]][]=[
  ['p6-255',['-c:v','pgm','-pix_fmt','rgb24','-f','framecrc']],['p6-255',['-c:v','pam','-pix_fmt','yuv420p','-f','framecrc']],
  ['p5-255',['-c:v','ppm','-pix_fmt','gray','-f','framecrc']],['p5-1000',['-c:v','pgm','-pix_fmt','gray16le','-f','framecrc']],
  ['p5-255',['-c:v','pbm','-f','framecrc']],['p6-255',['-c:v','ppm','-pix_fmt','yuv420p10le','-f','framecrc']],['p6-7',['-c:v','pgmyuv','-f','framecrc']],['p7-mono',['-c:v','pbm','-f','image2pipe']],
  ['pgmyuv-255',['-f','yuv4mpegpipe']],['p5-255',['-f','yuv4mpegpipe']],['p5-1000',['-f','yuv4mpegpipe']],
  ['p6-255',['-c:v','ppm','-f','yuv4mpegpipe']],['p5-255',['-c:v','pgm','-f','yuv4mpegpipe']],['pgmyuv-255',['-c:v','pgmyuv','-f','yuv4mpegpipe']],['p7-rgb-255',['-c:v','pam','-f','yuv4mpegpipe']],
 ];
 const cases:Case[]=rows.map(([name,after])=>{const fixture=pick(name);return {name:`${name} ${after.join(' ')}`,input:fixture.data,before:['-f',fixture.codec+'_pipe'],after};});
 expect(await compare(cases)).toBe(15);
});
it('matches Native frame limits, input frame rates and multi-frame streams',async()=>{
 const stream=concat(binaryPnm(6,5,4,255,1),binaryPnm(6,5,4,255,2),binaryPnm(6,5,4,255,3),binaryPnm(6,5,4,255,4));
 const cases:Case[]=[
  {name:'frames 2',input:stream,before:['-f','ppm_pipe'],after:['-frames:v','2','-f','framecrc']},
  {name:'frames 0',input:stream,before:['-f','ppm_pipe'],after:['-frames:v','0','-f','framecrc']},
  {name:'framerate 10',input:stream,before:['-f','ppm_pipe','-framerate','10'],after:['-f','framecrc']},
  {name:'framerate 30000/1001 framemd5',input:stream,before:['-f','ppm_pipe','-framerate','30000/1001'],after:['-f','framemd5']},
  {name:'vframes 3 image2pipe ppm',input:stream,before:['-f','ppm_pipe'],after:['-vframes','3','-c:v','ppm','-f','image2pipe']},
  {name:'map 0:v',input:stream,before:['-f','ppm_pipe'],after:['-map','0:v','-f','rawvideo']},
 ];
 expect(await compare(cases)).toBe(6);
});
it('recovers from malformed PNM data, maxval and parser resynchronisation like Native',async()=>{
 const text=(value:string)=>new TextEncoder().encode(value),good=binaryPnm(6,5,4,255,1);
 const cases:Case[]=[
  {name:'truncated last frame',input:concat(good,good.subarray(0,40)),before:['-f','ppm_pipe'],after:['-f','framecrc']},
  {name:'truncated only frame',input:good.subarray(0,40),before:['-f','ppm_pipe'],after:['-f','framecrc']},
  {name:'truncated only frame rawvideo',input:good.subarray(0,40),before:['-f','ppm_pipe'],after:['-f','rawvideo']},
  {name:'garbage between frames',input:concat(good,text('xyz\n'),good),before:['-f','ppm_pipe'],after:['-f','framecrc']},
  {name:'garbage between frames rawvideo',input:concat(good,text('xyz\n'),good,good),before:['-f','ppm_pipe'],after:['-f','rawvideo']},
  {name:'ascii value above maxval',input:concat(text('P2\n2 2\n10\n1 2 3 11\n'),asciiPnm(2,2,2,10,4)),before:['-f','pgm_pipe'],after:['-f','framecrc']},
  {name:'invalid maxval zero',input:binaryPnm(5,4,4,255,5,'P5\n4 4\n0\n'),before:['-f','pgm_pipe'],after:['-f','framecrc']},
  {name:'invalid maxval large',input:binaryPnm(5,4,4,255,6,'P5\n4 4\n70000\n'),before:['-f','pgm_pipe'],after:['-f','framecrc']},
  {name:'header comments',input:binaryPnm(5,4,4,255,7,'P5\n# a\n4 # b\n4\n#c\n255\n'),before:['-f','pgm_pipe'],after:['-f','framecrc']},
  {name:'lowercase magic',input:concat(text('p'),good.subarray(1)),before:['-f','ppm_pipe'],after:['-f','framecrc']},
  {name:'empty input',input:new Uint8Array(),before:['-f','pgm_pipe'],after:['-f','framecrc']},
  {name:'pgmyuv odd width header',input:binaryPnm(5,5,6,255,8),before:['-f','pgmyuv_pipe'],after:['-f','framecrc']},
  {name:'pam missing tuple',input:concat(text('P7\nWIDTH 2\nHEIGHT 2\nDEPTH 1\nMAXVAL 255\nENDHDR\n'),bytes(4,9)),before:['-f','pam_pipe'],after:['-f','framecrc']},
  {name:'pam unknown tag then good',input:concat(text('P7\nWIDTH 2\nFOO 1\nENDHDR\n'),pam(3,2,3,255,10,'RGB')),before:['-f','pam_pipe'],after:['-f','framecrc']},
  {name:'pam depth 5',input:concat(text('P7\nWIDTH 2\nHEIGHT 2\nDEPTH 5\nMAXVAL 255\nTUPLTYPE X\nENDHDR\n'),bytes(20,11)),before:['-f','pam_pipe'],after:['-f','framecrc']},
  {name:'large ppm across 4096 packets',input:concat(binaryPnm(6,40,30,255,12),binaryPnm(6,40,30,255,13)),before:['-f','ppm_pipe'],after:['-f','framecrc']},
  {name:'large ascii across 4096 packets',input:concat(asciiPnm(3,30,20,255,14),asciiPnm(3,30,20,255,15)),before:['-f','ppm_pipe'],after:['-f','framecrc']},
  {name:'zero dimensions only',input:concat(text('P5\n0 0\n255\n'),bytes(8,16)),before:['-f','pgm_pipe'],after:['-f','framecrc']},
  {name:'magic only',input:text('P6\nabc def'),before:['-f','ppm_pipe'],after:['-f','framecrc']},
  {name:'header at eof',input:text('P6\n4 4\n255\n'),before:['-f','ppm_pipe'],after:['-f','framecrc']},
  {name:'missing delimiter after maxval',input:text('P5\n2 2\n255'),before:['-f','pgm_pipe'],after:['-f','framecrc']},
  {name:'pam depth 5 only',input:concat(text('P7\nWIDTH 3\nHEIGHT 2\nDEPTH 5\nMAXVAL 255\nTUPLTYPE X\nENDHDR\n'),bytes(30,17)),before:['-f','pam_pipe'],after:['-f','framecrc']},
  {name:'p4 frames inside pgm_pipe',input:concat(text('P4\n9 2\n'),bytes(4,18),text('P4\n9 2\n'),bytes(4,19)),before:['-f','pgm_pipe'],after:['-f','framecrc']},
  {name:'p1 frames inside ppm_pipe',input:text('P1\n3 2\n1 0 1\n0 1 0\nP1\n3 2\n0 0 1 1 0 0\n'),before:['-f','ppm_pipe'],after:['-f','rawvideo']},
  {name:'two p5 frames rawvideo',input:concat(binaryPnm(5,4,4,255,20),binaryPnm(5,4,4,255,21)),before:['-f','pgm_pipe'],after:['-f','rawvideo']},
  {name:'xerror on truncated frame',input:concat(good,good.subarray(0,40)),before:['-xerror','-f','ppm_pipe'],after:['-f','framecrc']},
 ];
 expect(await compare(cases)).toBe(26);
});
it('refuses unported inputs and conversions before any output, and fails pgmyuv odd sizes with Native exit 234',async()=>{
 const pfm=concat(new TextEncoder().encode('PF\n2 2\n-1.0\n'),new Uint8Array(48)),noOutput=async(row:Case,code:string)=>{const result=await edge(row.input,row.before,row.after);expect(result.exitCode,row.name).not.toBe(0);expect(result.output,row.name).toBeNull();expect(JSON.stringify(result.diagnostics)+String(result.exitCode),row.name).toContain(code);};
 const refusals:[Case,string][]=[
  [{name:'pfm via ppm_pipe',input:pfm,before:['-f','ppm_pipe'],after:['-f','framecrc']},'PFM'],
  [{name:'phm via pgm_pipe',input:concat(new TextEncoder().encode('Ph\n2 2\n1.0\n'),new Uint8Array(8)),before:['-f','pgm_pipe'],after:['-f','framecrc']},'PFM'],
  [{name:'decoder override',input:binaryPnm(5,4,4,255,1),before:['-f','pgm_pipe','-c:v','ppm'],after:['-f','framecrc']},'decoder overrides'],
  [{name:'pgmyuv 10-bit to pgmyuv encoder',input:pgmyuv(6,4,1000,2),before:['-f','pgmyuv_pipe'],after:['-c:v','pgmyuv','-f','framecrc']},'not implemented'],
  [{name:'image2pipe default mjpeg',input:binaryPnm(5,4,4,255,3),before:['-f','pgm_pipe'],after:['-f','image2pipe']},'mjpeg'],
  [{name:'mid-stream format change',input:concat(binaryPnm(5,4,4,255,6),binaryPnm(6,4,4,255,7)),before:['-f','pgm_pipe'],after:['-f','framecrc']},'mid-stream'],
  [{name:'mid-stream size change',input:concat(binaryPnm(5,4,4,255,6),binaryPnm(5,5,4,255,7)),before:['-f','pgm_pipe'],after:['-f','rawvideo']},'mid-stream'],
  [{name:'seek',input:binaryPnm(5,4,4,255,4),before:['-f','pgm_pipe','-ss','1'],after:['-f','framecrc']},'-ss'],
  [{name:'filters',input:binaryPnm(5,4,4,255,5),before:['-f','pgm_pipe'],after:['-vf','null','-f','framecrc']},'-vf'],
 ];
 for(const [row,code] of refusals)await noOutput(row,code);
 // pnm_probe needs a digit or '#' after the magic line, so FFmpeg-written P7 files are never probed: Native fails to
 // open the input (183) or, through image2pipe, maps no stream (234). Edge refuses both without output.
 const p7=pam(4,3,3,255,8,'RGB');
 for(const before of [[],['-f','image2pipe']]){const reference=native(p7,before,['-f','framecrc']),actual=await edge(p7,before,['-f','framecrc']);expect(reference.status).toBe(before.length?234:183);expect(actual.exitCode).not.toBe(0);expect(actual.output).toBeNull();}
 const odd={name:'pgmyuv odd raw',input:bytes(43,1),before:['-f','rawvideo','-pixel_format','yuv420p','-video_size','5x5'],after:['-c:v','pgmyuv','-f','framecrc']};
 const reference=native(odd.input,odd.before,odd.after),actual=await edge(odd.input,odd.before,odd.after);
 expect(reference.status).toBe(234);expect(actual.exitCode).toBe(234);expect(actual.output).toBeNull();
 expect(String(reference.stderr)).toContain('pgmyuv needs even width and height');
});
