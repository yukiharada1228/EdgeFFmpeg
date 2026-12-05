import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {pngZlibRecoveryCases} from '../helpers/png-zlib-recovery-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let binary='',root='';
beforeAll(()=>{localReferenceIdentity();binary=verifyPngFilterReference();root=mkdtempSync(join(tmpdir(),'edge-pixel-format-control-launch-'));writeFileSync(join(root,'zlib.wasm'),Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));});afterAll(()=>{try{localReferenceIdentity();expect(verifyPngFilterReference()).toBe(binary);}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const rows=pngZlibRecoveryCases.filter(row=>row.name.startsWith('check/')||row.name.startsWith('block/')||row.name.startsWith('split/')||row.name.startsWith('alpha/'));
it.each(rows.map((row,caseId)=>({...row,caseId})))('case$caseId preserves Native PNG zlib recovery through the real launcher $name',row=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-pixel-format-control-launch-'));try{const path=join(directory,'input'),nativePath=join(directory,'native-output');writeFileSync(path,row.bytes);const before=row.before,after=row.after,native=spawnSync(binary,['-v','error',...before,'-i',path,...after,nativePath],{timeout:10000,maxBuffer:1048576}),edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--png-zlib-wasm',join(root,'zlib.wasm'),'--',...before,'-i','/input',...after,'/output'],{timeout:15000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(edge.error).toBeUndefined();expect(edge.status,String(edge.stderr)).toBe(native.status);expect(existsSync(join(directory,'output'))).toBe(existsSync(nativePath));if(existsSync(nativePath))expect(readFileSync(join(directory,'output'))).toEqual(readFileSync(nativePath));}finally{rmSync(directory,{recursive:true,force:true});}
});
