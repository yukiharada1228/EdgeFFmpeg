import {it,expect} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {qoiCliCases,qoiRawCliCases} from '../helpers/qoi-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
pinnedReference();const arithmetic=referencePixelArithmetic(),rows=[...['rawvideo','copy','qoi'].flatMap(codec=>qoiCliCases('rgba',true,'qoi_pipe',codec).filter(r=>r.before.at(-1)==='25'&&r.after.at(-1)==='framecrc'&&r.name.includes('bitexacttrue')&&!r.name.includes('framesnull'))),...qoiRawCliCases('rgb24',true).filter(r=>r.before[r.before.indexOf('-framerate')+1]==='25'&&r.after.at(-1)==='image2pipe'&&r.name.includes('bitexacttrue')&&!r.name.includes('framesnull'))];
for(const row of rows)it('runs the real Node QOI launcher with Native bytes: '+row.name,()=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-qoi-'));try{writeFileSync(join(directory,'input'),row.bytes);const native=spawnSync(resolve('.build/reference/ffmpeg'),['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),actual=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--',...row.before,'-i','/input',...row.after,'/output'],{timeout:10000,maxBuffer:2097152,env:{...process.env,EDGEFFMPEG_PIXEL_ARITHMETIC:arithmetic}});expect(native.status,String(native.stderr)).toBe(0);expect(actual.status,String(actual.stderr)).toBe(0);expect(JSON.parse(String(actual.stdout))).toMatchObject({exitCode:0,outputs:['/output']});expect(readFileSync(join(directory,'output'))).toEqual(native.stdout);}
 finally{rmSync(directory,{recursive:true,force:true});}
});
