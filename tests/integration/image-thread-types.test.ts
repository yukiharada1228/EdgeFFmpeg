import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {imageThreadTypeCases} from '../helpers/image-thread-type-cases.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let root='',binary='',modulePath='';
beforeAll(()=>{binary=verifyPngFilterReference();localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-encoder-thread-module-'));modulePath=join(root,'rows.wasm');writeFileSync(modulePath,Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));});afterAll(()=>{try{verifyPngFilterReference();localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const rows=imageThreadTypeCases.filter(row=>row.name.startsWith('cap/')||row.name.startsWith('bmp-probe/')||/^coupled\/(?:png|qoi|pbm|bmp)\/(?:input|output)\/(?:png|qoi|pbm|bmp|rawvideo|copy)\/framecrc\/[01]$/.test(row.name)||row.name.startsWith('copy-physical/')||/^(?:png|qoi|pbm|bmp)\/(?:input|output)\/copy\/(?:1|14|23)$/.test(row.name));
it.each(rows.map((row,caseId)=>({...row,caseId})))('case$caseId validates thread-type options through the real launcher $name',row=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-encoder-thread-launch-'));try{const path=join(directory,'input');writeFileSync(path,row.bytes);const before=row.before,after=row.after,native=spawnSync(row.codec==='png'?binary:'.build/reference/ffmpeg',['-v','error',...before,'-i',path,...after,'pipe:1'],{timeout:10000,maxBuffer:1048576}),edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,...(row.codec==='png'?['--png-zlib-wasm',modulePath]:[]),'--',...before,'-i','/input',...after,'/output'],{timeout:15000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(edge.error).toBeUndefined();expect(edge.status,String(edge.stderr)).toBe(native.status);if(native.status===0)expect(readFileSync(join(directory,'output'))).toEqual(native.stdout);else expect(existsSync(join(directory,'output'))).toBe(false);}finally{rmSync(directory,{recursive:true,force:true});}
});
