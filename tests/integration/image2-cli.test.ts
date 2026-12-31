import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
const native=resolve('.build/reference/ffmpeg');
pinnedReference();const arithmetic=referencePixelArithmetic();
const bytes=(length:number,salt:number)=>Uint8Array.from({length},(_,i)=>(i*37+salt*11+(i>>5))&255);
/** Native and the real Node launcher run the same argv; the written file sets and bytes must be identical. */
const cases:readonly {readonly name:string;readonly frame:number;readonly args:readonly string[];readonly output:string;readonly status?:number}[]=[
  {name:'yuv420p to a numbered BMP sequence',frame:59,args:['-f','rawvideo','-pixel_format','yuv420p','-s','7x5','-i','/input'],output:'f_%03d.bmp'},
  {name:'rgb24 to PPM with start_number',frame:105,args:['-f','rawvideo','-pixel_format','rgb24','-s','7x5','-i','/input','-start_number','9'],output:'p%d.ppm'},
  {name:'rgba to QOI by pts at a doubled rate',frame:80,args:['-f','rawvideo','-pixel_format','rgba','-s','5x4','-i','/input','-frame_pts','1','-r','50'],output:'q%04d.qoi'},
  {name:'gray to one PGM with -update',frame:35,args:['-f','rawvideo','-pixel_format','gray','-s','7x5','-i','/input','-update','1'],output:'last.pgm'},
  {name:'bgr24 to a single name without a pattern (native fails on the second image)',frame:105,args:['-f','rawvideo','-pixel_format','bgr24','-s','7x5','-i','/input'],output:'one.bmp',status:234},
];
for(const row of cases)it('runs the real Node launcher with Native image2 files: '+row.name,()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-image2-cli-'));
  try{
    writeFileSync(join(directory,'input'),bytes(row.frame*4,row.frame));mkdirSync(join(directory,'native'));mkdirSync(join(directory,'port'));
    const reference=spawnSync(native,['-v','error','-nostdin','-y',...row.args.map(value=>value==='/input'?join(directory,'input'):value),join(directory,'native',row.output)],{encoding:'utf8',timeout:20000});
    const actual=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--','-y',...row.args,`/port/${row.output}`],{timeout:20000,maxBuffer:1<<22,env:{...process.env,EDGEFFMPEG_PIXEL_ARITHMETIC:arithmetic},encoding:'utf8'});
    expect(reference.status,reference.stderr).toBe(row.status??0);expect(actual.status,actual.stderr).toBe(row.status??0);
    const files=readdirSync(join(directory,'native')).sort();expect(files.length).toBeGreaterThan(0);
    expect(readdirSync(join(directory,'port')).sort()).toEqual(files);
    for(const file of files)expect(readFileSync(join(directory,'port',file)).equals(readFileSync(join(directory,'native',file))),file).toBe(true);
    const summary=JSON.parse((row.status?actual.stderr:actual.stdout).trim().split('\n').at(-1)!) as {outputs:string[]};
    expect([...summary.outputs].sort()).toEqual(files.map(file=>`/port/${file}`));
  }finally{rmSync(directory,{recursive:true,force:true});}
},60000);
it('refuses image2 requests outside the scope through the launcher without writing files',()=>{
  const directory=mkdtempSync(join(tmpdir(),'edge-image2-cli-'));
  try{
    writeFileSync(join(directory,'input'),bytes(300,3));mkdirSync(join(directory,'port'));
    for(const [extra,output,message] of [[[],'x%d.png',/png encoder/],[[],'x%d.jpg',/mjpeg/],[['-strftime','1'],'x%Y.bmp',/strftime/]] as const){
      const actual=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--','-y','-f','rawvideo','-pixel_format','rgb24','-s','10x10','-i','/input',...extra,`/port/${output}`],{timeout:20000,encoding:'utf8',env:{...process.env,EDGEFFMPEG_PIXEL_ARITHMETIC:arithmetic}});
      expect(actual.status).toBe(1);expect(actual.stderr).toMatch(message);
    }
    expect(readdirSync(join(directory,'port'))).toEqual([]);
  }finally{rmSync(directory,{recursive:true,force:true});}
},60000);
