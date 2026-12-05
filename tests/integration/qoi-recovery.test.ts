import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {qoiRecoveryCases} from '../helpers/qoi-recovery-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let root='';
beforeAll(()=>{localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-pixel-format-control-launch-'));});afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const rows=qoiRecoveryCases.filter(row=>row.name.startsWith('empty/')||row.name.startsWith('space/')||row.name.startsWith('short/')||row.name.startsWith('alpha/space/')||row.name.startsWith('mixed/')||row.name.startsWith('context/')&&row.name.split('/')[2]==='1');
it.each(rows.map((row,caseId)=>({...row,caseId})))('case$caseId preserves Native QOI header recovery through the real launcher $name',row=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-pixel-format-control-launch-'));try{const path=join(directory,'input'),nativePath=join(directory,'native-output');writeFileSync(path,row.bytes);const before=row.before,after=row.after,native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i',path,...after,nativePath],{timeout:10000,maxBuffer:1048576}),edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--',...before,'-i','/input',...after,'/output'],{timeout:15000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(edge.error).toBeUndefined();expect(edge.status,String(edge.stderr)).toBe(native.status);expect(existsSync(join(directory,'output'))).toBe(existsSync(nativePath));if(existsSync(nativePath))expect(readFileSync(join(directory,'output'))).toEqual(readFileSync(nativePath));}finally{rmSync(directory,{recursive:true,force:true});}
});
