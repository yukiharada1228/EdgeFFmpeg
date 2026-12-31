import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
const native=resolve('.build/reference/ffmpeg');
pinnedReference();const arithmetic=referencePixelArithmetic();
const bytes=(length:number,salt:number)=>Uint8Array.from({length},(_,i)=>(i*37+salt*11+(i>>5))&255);
/** Native and the real Node launcher run the same argv on the same files; outputs are compared byte for byte. */
const cases:readonly {readonly name:string;readonly input:Uint8Array;readonly source?:readonly string[];readonly args:readonly string[];readonly output:string}[]=[
  {name:'s16le audio to AVI',input:bytes(4000,1),args:['-f','s16le','-ar','8000','-ac','2','-i','/input','-c:a','pcm_s16le','-fflags','+bitexact'],output:'/output.avi'},
  {name:'u8 audio to AVI with ISFT',input:bytes(3002,2),args:['-f','s16le','-ar','11025','-ac','1','-i','/input','-c:a','pcm_u8'],output:'/output.avi'},
  {name:'adpcm_ima_wav to AVI',input:bytes(9000,3),args:['-f','s16le','-ar','22050','-ac','2','-i','/input','-c:a','adpcm_ima_wav','-fflags','+bitexact'],output:'/output.avi'},
  {name:'yuv420p rawvideo to AVI',input:bytes(59*5,4),args:['-f','rawvideo','-pixel_format','yuv420p','-s','7x5','-i','/input','-c:v','rawvideo','-fflags','+bitexact'],output:'/output.avi'},
  {name:'bgr24 rawvideo to AVI with -r',input:bytes(105*3,5),args:['-f','rawvideo','-pixel_format','bgr24','-s','7x5','-i','/input','-c:v','rawvideo','-r','50'],output:'/output.avi'},
  {name:'AVI video copy to framemd5',input:bytes(59*4,6),source:['-f','rawvideo','-pixel_format','yuv420p','-s','7x5','-c:v','rawvideo'],args:['-i','/input','-c','copy','-f','framemd5'],output:'/output.framemd5'},
  {name:'AVI video decode to framecrc',input:bytes(105*4,7),source:['-f','rawvideo','-pixel_format','bgr24','-s','7x5','-c:v','rawvideo'],args:['-i','/input','-f','framecrc'],output:'/output.framecrc'},
  {name:'AVI audio copy to framemd5',input:bytes(8000,8),source:['-f','s16le','-ar','8000','-ac','1','-c:a','pcm_s16le'],args:['-i','/input','-c','copy','-f','framemd5'],output:'/output.framemd5'},
  {name:'AVI audio to WAV',input:bytes(6000,9),source:['-f','s16le','-ar','44100','-ac','2','-c:a','pcm_u8'],args:['-i','/input','-c:a','pcm_s16le'],output:'/output.wav'},
];
for(const row of cases)it('runs the real Node launcher with Native AVI bytes: '+row.name,()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-avi-cli-'));
  try{
    writeFileSync(join(directory,'raw'),row.input);
    if(row.source){
      // Inputs that are AVI files are made by native from the raw bytes; the input options precede -i, the codec follows.
      const split=row.source.findIndex(value=>value.startsWith('-c'));
      const made=spawnSync(native,['-v','error','-y',...row.source.slice(0,split),'-i',join(directory,'raw'),...row.source.slice(split),join(directory,'input.avi')],{encoding:'utf8'});
      expect(made.status,made.stderr).toBe(0);writeFileSync(join(directory,'input'),readFileSync(join(directory,'input.avi')));
    }else writeFileSync(join(directory,'input'),row.input);
    const reference=spawnSync(native,['-v','error','-nostdin','-y','-cpuflags','0',...row.args.map(value=>value==='/input'?join(directory,'input'):value),join(directory,'native'+row.output.slice(1))],{encoding:'utf8',timeout:20000});
    const actual=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--','-y',...row.args,row.output],{timeout:20000,maxBuffer:1<<22,env:{...process.env,EDGEFFMPEG_PIXEL_ARITHMETIC:arithmetic},encoding:'utf8'});
    expect(reference.status,reference.stderr).toBe(0);expect(actual.status,actual.stderr).toBe(0);
    expect(existsSync(join(directory,row.output.slice(1)))).toBe(true);
    expect(readFileSync(join(directory,row.output.slice(1))).equals(readFileSync(join(directory,'native'+row.output.slice(1))))).toBe(true);
  }finally{rmSync(directory,{recursive:true,force:true});}
},60000);
it('refuses AVI outputs native would write with unported codecs before creating output',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-avi-cli-'));
  try{
    writeFileSync(join(directory,'input'),bytes(4000,10));
    for(const args of [['-f','s16le','-ar','8000','-ac','1','-i','/input'],['-f','rawvideo','-pixel_format','yuv420p','-s','7x5','-i','/input']]){
      const actual=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--','-y',...args,'/output.avi'],{timeout:20000,encoding:'utf8',env:{...process.env,EDGEFFMPEG_PIXEL_ARITHMETIC:arithmetic}});
      expect(actual.status).not.toBe(0);expect(actual.stderr+actual.stdout).toMatch(/default (audio|video) codec (ac3|mpeg4) is not implemented/);
      expect(existsSync(join(directory,'output.avi'))).toBe(false);
    }
  }finally{rmSync(directory,{recursive:true,force:true});}
},60000);
