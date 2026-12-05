import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {packedImageCases} from '../helpers/packed-image-cases.js';
import {pinnedPngEncoderReference} from '../helpers/png-reference.js';
import {verifyPngProfile} from '../../tools/png-reference/verify.mjs';
let pngBinary='';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let root='',modulePath='';
beforeAll(()=>{pngBinary=pinnedPngEncoderReference();localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-pixel-format-control-launch-'));modulePath=join(root,'edge-zlib.wasm');writeFileSync(modulePath,Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));});afterAll(()=>{try{verifyPngProfile(process.cwd(),'encoder');localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const rows=packedImageCases.filter(row=>row.name.split('/')[2]==='1'&&row.name.split('/')[3]==='false'&&['0','2','5'].includes(row.name.split('/')[4]!));
it.each(rows.map((row,caseId)=>({...row,caseId})))('case$caseId validates pixel format conversion control through the real launcher $name',row=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-pixel-format-control-launch-'));try{const path=join(directory,'input');writeFileSync(path,row.bytes);const before=row.before,after=row.after,native=spawnSync(row.codec==='png'?pngBinary:'.build/reference/ffmpeg',['-v','error',...before,'-i','pipe:0',...after,'pipe:1'],{input:row.bytes,timeout:10000,maxBuffer:1048576}),edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--png-zlib-wasm',modulePath,'--',...before,'-i','/input',...after,'/output'],{timeout:15000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(edge.error).toBeUndefined();expect(edge.status,String(edge.stderr)).toBe(native.status);if(native.status===0)expect(readFileSync(join(directory,'output'))).toEqual(native.stdout);else expect(existsSync(join(directory,'output'))).toBe(false);}finally{rmSync(directory,{recursive:true,force:true});}
});
