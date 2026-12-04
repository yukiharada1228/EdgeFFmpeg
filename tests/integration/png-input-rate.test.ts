import {pngInputRates} from '../helpers/png-input-rate-cases.js';
import {it,expect} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pngCase} from '../helpers/png-cases.js';
import {hasPngCliReferencePin,pinnedPngCliReference} from '../helpers/png-reference.js';
const binary=hasPngCliReferencePin?pinnedPngCliReference():'';
for(const setting of pngInputRates)for(const route of ['image2pipe','auto','png_pipe'])for(const codec of ['rawvideo','copy'])it.skipIf(!hasPngCliReferencePin)(`runs real Node PNG rate ${setting.name} ${route} ${codec} launcher against Native image2pipe bytes`,()=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-png-probe-'));try{
  const input=Buffer.concat([0,1,2].map(seed=>pngCase(3,5,8,6,1,seed,false,7,false,seed).data));writeFileSync(join(directory,'input.bin'),input);
  const before=[...(route==='auto'?[]:route==='png_pipe'?['-f','png_pipe']:['-f','image2pipe','-c:v','png']),'-framerate','25',...setting.options],after=['-frames:v','2','-c:v',codec,'-bitexact','-f','framecrc'];
  const native=spawnSync(binary,['-v','error','-f','image2pipe','-c:v','png','-framerate',route==='auto'?(codec==='copy'?setting.generic:setting.decoded):'25',...(route==='auto'?[]:setting.options),'-i','pipe:0',...(route==='auto'&&codec==='copy'&&setting.decoded!=='25'?['-r',setting.decoded]:[]),...after,'pipe:1'],{input,timeout:5000});
  const edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--',...before,'-i','/input.bin',...after,'/output'],{timeout:10000});
  expect(native.status,String(native.stderr)).toBe(0);expect(edge.status,String(edge.stderr)).toBe(0);expect(JSON.parse(String(edge.stdout))).toMatchObject({exitCode:0,outputs:['/output']});expect(readFileSync(join(directory,'output'))).toEqual(native.stdout);
 }finally{rmSync(directory,{recursive:true,force:true});}
});
