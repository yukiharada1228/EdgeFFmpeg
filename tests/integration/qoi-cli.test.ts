import {it,expect} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {qoiCliCases,qoiRawCliCases,qoiFilterCliCases,qoiSizeCliCases,qoiSizeOptions,qoiInputRateCliCases,qoiInputRateOptions} from '../helpers/qoi-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
pinnedReference();const arithmetic=referencePixelArithmetic(),rows=[...['rawvideo','copy','qoi'].flatMap(codec=>qoiCliCases('rgba',true,'qoi_pipe',codec).filter(r=>r.before.at(-1)==='25'&&r.after.at(-1)==='framecrc'&&r.name.includes('bitexacttrue')&&!r.name.includes('framesnull'))),...qoiRawCliCases('rgb24',true).filter(r=>r.before[r.before.indexOf('-framerate')+1]==='25'&&r.after.at(-1)==='image2pipe'&&r.name.includes('bitexacttrue')&&!r.name.includes('framesnull'))];
for(const filter of ['hflip','scale=7:9','format=rgba,hflip','format=gray,scale=9:7'])rows.push(...qoiFilterCliCases(filter).filter(row=>row.name.includes('\"pixel\":\"rgba\"')&&row.name.includes('\"linear\":true')&&row.name.includes('\"raw\":false')&&row.name.includes('\"format\":\"framecrc\"')&&row.name.includes('\"limit\":2')));
for(const options of [qoiSizeOptions[0],qoiSizeOptions[2]])rows.push(...qoiSizeCliCases(options).filter(row=>{const params=JSON.parse(row.name) as {pixel:string;linear:boolean;raw:boolean;format:string;limit:number;codec:string};return params.pixel==='rgba'&&params.linear&&!params.raw&&params.format==='framecrc'&&params.limit===2&&params.codec!=='copy';}));
for(const options of [qoiInputRateOptions[0],qoiInputRateOptions[5]])rows.push(...qoiInputRateCliCases(options).filter(row=>{const p=JSON.parse(row.name) as {pixel:string;linear:boolean;inputFormat:string;format:string;codec:string};return p.pixel==='rgba'&&!p.linear&&p.format==='framecrc'&&(p.codec==='qoi'&&['auto','rawvideo'].includes(p.inputFormat)||p.codec==='copy'&&p.inputFormat==='qoi_pipe');}));
for(const row of rows)it('runs the real Node QOI launcher with Native bytes: '+row.name,()=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-qoi-'));try{writeFileSync(join(directory,'input'),row.bytes);const native=spawnSync(resolve('.build/reference/ffmpeg'),['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),actual=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--',...row.before,'-i','/input',...row.after,'/output'],{timeout:10000,maxBuffer:2097152,env:{...process.env,EDGEFFMPEG_PIXEL_ARITHMETIC:arithmetic}});expect(native.status,String(native.stderr)).toBe(0);expect(actual.status,String(actual.stderr)).toBe(0);expect(JSON.parse(String(actual.stdout))).toMatchObject({exitCode:0,outputs:['/output']});expect(readFileSync(join(directory,'output'))).toEqual(native.stdout);}
 finally{rmSync(directory,{recursive:true,force:true});}
});
