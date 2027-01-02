import {it,expect,describe} from 'vitest';
import {pinnedReference} from '../helpers/reference-identity.js';
import {ffvhuffFormats,huffyuvFormats,rawFrames,runNative} from '../helpers/huffyuv-cases.js';
import {apiRun} from '../helpers/huffyuv-cli.js';
pinnedReference();

interface CliCase {readonly name:string;readonly input:Uint8Array;readonly before:readonly string[];readonly after:readonly string[];readonly extension:string}
async function compare(row:CliCase){
 const native=runNative(row.input,row.before,row.after,row.extension),actual=await apiRun(row.input,row.before,row.after,undefined,undefined,row.extension==='avi'?'/output.avi':'/output');
 expect(native.status,row.name+native.stderr).toBe(0);
 expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(0);
 expect(Buffer.from(actual.output),row.name).toEqual(Buffer.from(native.output));
 expect(actual.commits).toBe(1);expect(actual.aborts).toBe(0);
}
const raw=(pixelFormat:string,width:number,height:number)=>['-f','rawvideo','-pix_fmt',pixelFormat,'-s',`${width}x${height}`];
function encodeCases(codec:'huffyuv'|'ffvhuff',pixelFormat:string):CliCase[]{
 const rows:CliCase[]=[],legacy=pixelFormat==='yuv420p'||pixelFormat==='yuv422p',rgb=pixelFormat==='rgb24'||pixelFormat==='bgra';
 for(const [w,h]of legacy?[[64,48],[10,7]] as const:[[64,48],[9,7]] as const)for(const pred of rgb?['left','plane']:['left','plane','median'])for(const container of [['-f','avi'],['-f','framecrc'],['-f','rawvideo'],[]] as const)for(const bitexact of [true,false]){
  if(pred==='median'&&legacy&&h<4)continue;
  const extra=codec==='ffvhuff'&&pred==='plane'?['-context','1']:[],flags=bitexact?['-fflags','+bitexact']:[],extension=container.length?container[1]==='avi'?'avi':'txt':'avi';
  rows.push({name:`${codec} ${pixelFormat} ${w}x${h} ${pred} ${container.join(' ')||'.avi'} bitexact${Number(bitexact)} ${extra.join(' ')}`,input:rawFrames(pixelFormat,w,h,3,'smooth'),before:raw(pixelFormat,w,h),after:['-c:v',codec,'-pred',pred,...extra,...flags,...container],extension});
 }
 return rows;
}
describe('HuffYUV/FFVHuff CLI encoding matches Native AVI, framecrc and rawvideo outputs',()=>{
 for(const pixelFormat of huffyuvFormats)it(`huffyuv ${pixelFormat}`,async()=>{const rows=encodeCases('huffyuv',pixelFormat);expect(rows.length).toBeGreaterThan(20);for(const row of rows)await compare(row);});
 for(const pixelFormat of ffvhuffFormats)it(`ffvhuff ${pixelFormat}`,async()=>{const rows=encodeCases('ffvhuff',pixelFormat);expect(rows.length).toBeGreaterThan(20);for(const row of rows)await compare(row);});
 it('matches Native frame rates, frame limits, interlaced motion flags, option spellings and non_deterministic default',async()=>{
  const input=rawFrames('yuv422p',32,24,5,'noise'),before=raw('yuv422p',32,24);
  const rows:[string[],string[]][]=[
   [['-framerate','30000/1001'],['-c:v','ffvhuff','-f','avi']],
   [['-framerate','51/2'],['-c:v','huffyuv','-f','avi']],
   [['-framerate','2'],['-c:v','ffvhuff','-f','avi']],
   [['-framerate','0.5'],['-c:v','ffvhuff','-f','framecrc']],
   [['-framerate','120'],['-c:v','ffvhuff','-f','avi']],
   [['-framerate','1000'],['-c:v','huffyuv','-f','framecrc']],
   [['-framerate','24000/1001'],['-c:v','ffvhuff','-f','framecrc']],
   [[],['-c:v','ffvhuff','-frames:v','2','-f','avi']],
   [[],['-vcodec','huffyuv','-vframes','4','-f','avi']],
   [[],['-codec:v','ffvhuff','-flags','+ilme','-f','avi']],
   [[],['-c:v','huffyuv','-flags','+ilme','-pred','median','-f','avi']],
   [[],['-c:v','ffvhuff','-flags','+ilme+bitexact','-pred','plane','-context','1','-f','avi']],
   [[],['-c:v','ffvhuff','-pred','1.4','-f','framecrc']],
   [[],['-c:v','ffvhuff','-pred','max','-f','framecrc']],
   [[],['-c:v','ffvhuff','-pred:v','median','-pred','plane','-f','framecrc']],
   [[],['-c:v','ffvhuff','-context','1','-non_deterministic','0','-f','avi']],
   [[],['-c:v','ffvhuff','-non_deterministic','1','-f','avi']],
   [[],['-c:v','huffyuv','-context','1','-f','avi']],
   [[],['-c:v','ffvhuff','-threads','1','-pix_fmt','yuv422p','-map','0:v','-f','avi']],
   [[],['-c:v','ffvhuff','-bitexact','-f','avi']],
   [[],['-c:v','ffvhuff','-threads','65','-context','1','-f','avi']],
   [[],['-c:v','huffyuv','-threads','65','-thread_type','slice','-f','avi']],
  ];
  for(const [pre,after]of rows)await compare({name:[...pre,...after].join(' '),input,before:[...before,...pre],after,extension:after.at(-1)==='avi'?'avi':'txt'});
 });
});

describe('AVI HuffYUV/FFVHuff CLI decoding matches Native rawvideo and framecrc outputs',()=>{
 const cases:[string,string,string[]][]=[];
 for(const pixelFormat of huffyuvFormats)cases.push(['huffyuv',pixelFormat,[]],['huffyuv',pixelFormat,['-pred','plane','-flags','+ilme']]);
 for(const pixelFormat of ffvhuffFormats)cases.push(['ffvhuff',pixelFormat,[]],['ffvhuff',pixelFormat,['-pred',pixelFormat==='rgb24'||pixelFormat==='bgra'?'plane':'median','-context','1']]);
 for(const [codec,pixelFormat,options]of cases)it(`decodes Native-encoded ${codec} ${pixelFormat} ${options.join(' ')}`,async()=>{
  const [w,h]=pixelFormat==='yuva420p'?[40,30]:[40,31],encoded=runNative(rawFrames(pixelFormat,w,h,4,'smooth',9),[...raw(pixelFormat,w,h),'-framerate','30000/1001'],['-c:v',codec,...options,'-f','avi'],'avi');
  expect(encoded.status,encoded.stderr).toBe(0);
  for(const before of [[],['-f','avi'],['-c:v',codec]])for(const after of [['-f','rawvideo'],['-f','framecrc'],['-f','framecrc','-bitexact'],['-frames:v','2','-f','framecrc'],['-c:v','rawvideo','-pix_fmt',pixelFormat==='rgb24'?'bgr0':pixelFormat,'-f','rawvideo']])
   await compare({name:`${codec} ${pixelFormat} ${before.join(' ')} ${after.join(' ')}`,input:encoded.output,before,after,extension:'txt'});
 });
 it('decodes Edge-encoded AVI identically to Native decoding the same bytes',async()=>{
  for(const pixelFormat of ffvhuffFormats){
   const input=rawFrames(pixelFormat,24,16,3,'noise',3),edge=await apiRun(input,raw(pixelFormat,24,16),['-c:v','ffvhuff','-f','avi']);
   expect(edge.exitCode).toBe(0);
   await compare({name:'edge avi '+pixelFormat,input:edge.output,before:[],after:['-f','framecrc'],extension:'txt'});
  }
 });
});

describe('HuffYUV/FFVHuff refusals',()=>{
 const input=rawFrames('yuv422p',32,24,2,'smooth');
 it('matches Native option and encoder-init failure statuses without opening output',async()=>{
  const rows:[string[],string[],number][]=[
   [raw('yuv422p',32,24),['-c:v','huffyuv','-pred','3','-f','avi'],222],
   [raw('yuv422p',32,24),['-c:v','huffyuv','-pred','-0.6','-f','avi'],222],
   [raw('yuv422p',32,24),['-c:v','ffvhuff','-pred','foo','-f','avi'],234],
   [raw('yuv422p',32,24),['-c:v','ffvhuff','-context','2','-f','avi'],222],
   [raw('yuv422p',32,24),['-c:v','ffvhuff','-non_deterministic','maybe','-f','avi'],234],
   [raw('yuv422p',32,24),['-c:v','ffvhuff','-non_deterministic','2','-f','avi'],234],
   [raw('rgb24',32,24),['-c:v','huffyuv','-pred','median','-f','avi'],234],
   [raw('bgra',32,24),['-c:v','ffvhuff','-pred','2','-f','framecrc'],234],
   [raw('yuv422p',31,24),['-c:v','huffyuv','-f','avi'],234],
   [raw('yuv420p',31,24),['-c:v','ffvhuff','-f','avi'],234],
   [raw('yuv422p',32,24),['-c:v','huffyuv','-threads','65','-f','avi'],234],
  ];
  for(const [before,after,status]of rows){
   const name=[...before,...after].join(' '),native=runNative(input,before,after,'avi'),actual=await apiRun(input,before,after);
   expect(native.status,name+native.stderr).toBe(status);expect(actual.exitCode,name+JSON.stringify(actual.diagnostics)).toBe(status);expect(actual.opens,name).toBe(0);
  }
 });
 it('refuses scope limits explicitly before opening output where Native would convert, thread or use high depth',async()=>{
  const rows:[string[],string[],RegExp][]=[
   [raw('yuv420p',32,24),['-c:v','huffyuv','-f','avi'],/does not accept pixel format yuv420p/],
   [raw('yuv422p',32,24),['-c:v','ffvhuff','-pix_fmt','yuv444p','-f','avi'],/conversion is not implemented/],
   [raw('yuv422p',32,24),['-c:v','ffvhuff','-context','1','-non_deterministic','1','-f','avi'],/Non-deterministic/],
   [raw('gray16le',32,24),['-c:v','ffvhuff','-f','avi'],/./],
   [raw('yuv422p',32,24),['-c:v','ffvhuff','-f','nut'],/avi, framecrc or rawvideo/],
   [raw('yuv422p',32,24),['-c:v','ffvhuff','-b:v','1M','-f','avi'],/Unsupported/],
   [raw('yuv422p',32,24),['-c:v','ffvhuff','-flags','+pass1','-f','avi'],/Unsupported HuffYUV codec flag/],
   [raw('yuv422p',32,24),['-c:v','ffvhuff','-vf','null','-f','avi'],/Unsupported/],
   [[...raw('yuv422p',32,24),'-framerate','1001'],['-c:v','ffvhuff','-f','avi'],/1000 fps/],
  ];
  for(const [before,after,message]of rows){
   const name=[...before,...after].join(' '),actual=await apiRun(input,before,after);
   expect(actual.exitCode,name).not.toBe(0);expect(JSON.stringify(actual.diagnostics),name).toMatch(message);expect(actual.opens,name).toBe(0);
  }
  // High bit depth layouts are refused by the codec layer directly.
  const {createHuffyuvEncoder}=await import('@edge-ffmpeg/avcodec');
  expect(()=>createHuffyuvEncoder({codec:'ffvhuff',width:8,height:8,pixelFormat:'yuv420p10le',maxPacketBytes:1<<20})).toThrow(/High bit depth/);
 });
 it('refuses unsupported AVI inputs before opening output',async()=>{
  const encoded=runNative(input,raw('yuv422p',32,24),['-c:v','ffvhuff','-f','avi'],'avi');expect(encoded.status).toBe(0);
  const retag=Uint8Array.from(encoded.output),at=Buffer.from(retag).indexOf('strf')+8+16;retag.set([77,74,80,71],at);
  const hdrlOnly=encoded.output.slice(0,200);
  const high=runNative(rawFrames('yuv422p',32,24,1,'smooth'),raw('yuv422p',32,24),['-c:v','ffvhuff','-pix_fmt','yuv422p10le','-f','avi'],'avi');expect(high.status).toBe(0);
  // A non-HFYU/FFVH tag stays on the shared rawvideo/PCM AVI route, which refuses the codec by name.
  for(const [bytes,message]of [[retag,/AVI video codec .*MJPG.* is not implemented/],[hdrlOnly,/./],[high.output,/High bit depth/]] as const){
   const actual=await apiRun(bytes,[],['-f','framecrc']);
   expect(actual.exitCode).not.toBe(0);expect(JSON.stringify(actual.diagnostics)).toMatch(message);expect(actual.opens).toBe(0);
  }
 });
});
