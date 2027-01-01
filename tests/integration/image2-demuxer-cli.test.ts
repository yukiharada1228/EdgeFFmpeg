import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
const native=resolve('.build/reference/ffmpeg'),nativeProbe=resolve('.build/reference/ffprobe');
pinnedReference();const arithmetic=referencePixelArithmetic();
/** Native writes the image sequence; Native and the real Node launchers then read it from the same directory. */
function withSequence(run:(directory:string)=>void){
 const directory=mkdtempSync(join(tmpdir(),'edge-image2-demux-cli-'));
 try{
  mkdirSync(join(directory,'seq'));mkdirSync(join(directory,'native'));mkdirSync(join(directory,'port'));
  for(const [pattern,args] of [['b%03d.bmp',['-pix_fmt','bgr24']],['p%d.ppm',[]],['j%d.jpg',['-q:v','4']]] as const){
   const made=spawnSync(native,['-v','error','-nostdin','-f','lavfi','-i','testsrc=size=21x13:rate=5','-frames:v','4',...args,'-start_number','1',join(directory,'seq',pattern)],{timeout:20000});
   expect(made.status,String(made.stderr)).toBe(0);
  }
  run(directory);
 }finally{rmSync(directory,{recursive:true,force:true});}
}
const cases:readonly {readonly name:string;readonly args:readonly string[];readonly output:string;readonly status?:number}[]=[
 {name:'a numbered BMP sequence at an explicit rate to framemd5',args:['-framerate','7','-i','/seq/b%03d.bmp','-f','framemd5'],output:'out.md5'},
 {name:'a PPM sequence stream copied to framecrc',args:['-i','/seq/p%d.ppm','-c','copy','-f','framecrc'],output:'copy.crc'},
 {name:'start_number and -loop with a frame limit to rawvideo',args:['-loop','1','-start_number','2','-i','/seq/p%d.ppm','-frames:v','7','-f','rawvideo'],output:'loop.raw'},
 {name:'a JPEG sequence decoded to framecrc',args:['-i','/seq/j%d.jpg','-f','framecrc'],output:'jpeg.crc'},
 {name:'the -f image2 single-file fallback',args:['-f','image2','-i','/seq/b002.bmp','-f','framecrc'],output:'single.crc'},
 {name:'a missing sequence (no output)',args:['-i','/seq/none%d.bmp','-f','framecrc'],output:'none.crc',status:254},
];
for(const row of cases)it('runs the real Node launcher like Native on image2 input: '+row.name,()=>withSequence(directory=>{
 const reference=spawnSync(native,['-v','error','-nostdin','-y',...row.args.map(value=>value.startsWith('/seq/')?join(directory,value):value),join(directory,'native',row.output)],{encoding:'utf8',timeout:20000});
 const actual=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--','-y',...row.args,`/port/${row.output}`],{timeout:30000,maxBuffer:1<<22,env:{...process.env,EDGEFFMPEG_PIXEL_ARITHMETIC:arithmetic},encoding:'utf8'});
 expect(reference.status,reference.stderr).toBe(row.status??0);expect(actual.status,actual.stderr).toBe(row.status??0);
 const files=readdirSync(join(directory,'native')).sort();
 expect(readdirSync(join(directory,'port')).sort()).toEqual(files);
 for(const file of files)expect(readFileSync(join(directory,'port',file)).equals(readFileSync(join(directory,'native',file))),file).toBe(true);
}),60000);
it('runs the real Node ffprobe launcher like Native on image2 sequences',()=>withSequence(directory=>{
 for(const args of [['-show_streams','-show_format','seq/b%03d.bmp'],['-framerate','12','-show_streams','-of','json','seq/j%d.jpg'],['-f','image2','-show_format','seq/p3.ppm']]){
  const reference=spawnSync(nativeProbe,['-v','error',...args],{cwd:directory,encoding:'utf8',timeout:20000});
  const actual=spawnSync(process.execPath,[resolve('tools/cli/ffprobe.mjs'),'--root',directory,'--','-v','error',...args],{timeout:30000,encoding:'utf8'});
  expect(reference.status,reference.stderr).toBe(0);expect(actual.status,actual.stderr).toBe(0);
  expect(actual.stdout,args.join(' ')).toBe(reference.stdout);
 }
}),60000);
it('refuses unported image2 requests through the launcher without writing files',()=>withSequence(directory=>{
 for(const [args,message] of [[['-i','/seq/x%d.png','-f','framecrc'],/png decoder/],[['-ts_from_file','1','-i','/seq/p%d.ppm','-f','framecrc'],/ts_from_file/],[['-f','image2','-pattern_type','glob','-i','/seq/*.ppm','-f','framecrc'],/glob/]] as const){
  const actual=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--','-y',...args,'/port/out'],{timeout:20000,encoding:'utf8',env:{...process.env,EDGEFFMPEG_PIXEL_ARITHMETIC:arithmetic}});
  expect(actual.status).toBe(1);expect(actual.stderr).toMatch(message);
 }
 expect(readdirSync(join(directory,'port'))).toEqual([]);
}),60000);
