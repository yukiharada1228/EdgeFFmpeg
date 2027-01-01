import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
const native=resolve('.build/reference/ffmpeg'),nativeProbe=resolve('.build/reference/ffprobe');
pinnedReference();const arithmetic=referencePixelArithmetic();
const bytes=(length:number,salt:number)=>Uint8Array.from({length},(_,i)=>(i*37+salt*11+(i>>5))&255);
/** YUV4MPEG2 inputs written by Native from raw bytes; Native and the real Node launchers then read them alike. */
const sources:readonly {readonly name:string;readonly raw:Uint8Array;readonly make:readonly string[]}[]=[
 {name:'420mpeg2 interlaced',raw:bytes(36*6,1),make:['-f','rawvideo','-pixel_format','yuv420p','-s','6x4','-i','RAW','-vf','setfield=tff','-chroma_sample_location','left']},
 {name:'mono aspect',raw:bytes(35*5,2),make:['-f','rawvideo','-pixel_format','gray','-s','7x5','-r','30000/1001','-i','RAW','-aspect','7:5']},
 {name:'444 limited',raw:bytes(45*4,3),make:['-f','rawvideo','-pixel_format','yuv444p','-s','5x3','-i','RAW','-color_range','tv']},
];
const runs:readonly (readonly string[])[]=[['-f','framemd5'],['-f','yuv4mpegpipe'],['-c','copy','-f','framecrc'],['-ss','0.08','-c','copy','-f','yuv4mpegpipe'],['-pix_fmt','yuv422p','-f','rawvideo']];
for(const source of sources)it('runs the real Node launchers on a Native YUV4MPEG2 file: '+source.name,()=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-y4m-cli-'));
 try{
  writeFileSync(join(directory,'raw'),source.raw);
  const made=spawnSync(native,['-v','error','-y',...source.make.map(value=>value==='RAW'?join(directory,'raw'):value),'-f','yuv4mpegpipe',join(directory,'input.y4m')],{encoding:'utf8'});
  expect(made.status,made.stderr).toBe(0);
  for(const [index,run] of runs.entries()){
   const seek=run[0]==='-ss'?run.slice(0,2):[],rest=run[0]==='-ss'?run.slice(2):run,output=`/output-${index}.out`;
   const reference=spawnSync(native,['-v','error','-nostdin','-y','-cpuflags','0',...seek,'-i',join(directory,'input.y4m'),...rest,join(directory,'native'+output.slice(1))],{encoding:'utf8',timeout:20000});
   const actual=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--','-y',...seek,'-i','/input.y4m',...rest,output],{timeout:30000,maxBuffer:1<<22,env:{...process.env,EDGEFFMPEG_PIXEL_ARITHMETIC:arithmetic},encoding:'utf8'});
   expect(reference.status,reference.stderr).toBe(0);expect(actual.status,actual.stderr+actual.stdout).toBe(0);
   expect(readFileSync(join(directory,output.slice(1))).equals(readFileSync(join(directory,'native'+output.slice(1)))),run.join(' ')).toBe(true);
  }
  for(const options of [[],['-of','json']]){
   const reference=spawnSync(nativeProbe,['-v','error',...options,'-show_streams','-show_format','input.y4m'],{cwd:directory,encoding:'utf8',timeout:20000});
   const actual=spawnSync(process.execPath,[resolve('tools/cli/ffprobe.mjs'),'--root',directory,'--','-v','error',...options,'-show_streams','-show_format','input.y4m'],{timeout:30000,encoding:'utf8'});
   expect(reference.status,reference.stderr).toBe(0);expect(actual.status,actual.stderr).toBe(0);expect(actual.stdout).toBe(reference.stdout);
  }
 }finally{rmSync(directory,{recursive:true,force:true});}
},120000);
it('refuses a YUV4MPEG2 pixel format without a frame pipeline before creating output',()=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-y4m-cli-'));
 try{
  writeFileSync(join(directory,'input.y4m'),Buffer.concat([Buffer.from('YUV4MPEG2 W6 H4 C420p10\nFRAME\n'),Buffer.from(bytes(72,4))]));
  const actual=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--','-y','-i','/input.y4m','-f','framemd5','/output.md5'],{timeout:30000,encoding:'utf8',env:{...process.env,EDGEFFMPEG_PIXEL_ARITHMETIC:arithmetic}});
  expect(actual.status).not.toBe(0);expect(actual.stderr+actual.stdout).toMatch(/yuv420p10le pixel format is not implemented/);expect(existsSync(join(directory,'output.md5'))).toBe(false);
 }finally{rmSync(directory,{recursive:true,force:true});}
},60000);
