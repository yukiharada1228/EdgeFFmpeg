import {bmpDecodeErrorNative} from '../helpers/bmp-decode-error-native.js';
import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {bmpDecodeErrorCases} from '../helpers/bmp-decode-error-cases.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let root='',binary='',modulePath='';
beforeAll(()=>{binary=verifyPngFilterReference();localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-image-aspect-module-'));modulePath=join(root,'rows.wasm');writeFileSync(modulePath,Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));});afterAll(()=>{try{verifyPngFilterReference();localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const rows=bmpDecodeErrorCases.filter(row=>row.name.startsWith('depth/1/')&&(row.name.includes('/rawvideo/')||row.name.includes('/bmp/')));
it.each(rows.map((row,caseId)=>({...row,caseId})))('case$caseId validates image pixel control through the real launcher $name',row=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-image-aspect-launch-'));try{const path=join(directory,'input');writeFileSync(path,row.bytes);const before=row.before,after=row.after,native=bmpDecodeErrorNative(row.codec==='png'?binary:'.build/reference/ffmpeg',before,path,after,join(directory,'native-output'),row.name),edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,...(row.codec==='png'?['--png-zlib-wasm',modulePath]:[]),'--',...before,'-i','/input',...after,'/output'],{timeout:15000,maxBuffer:1048576});expect(native.samples.map(sample=>sample.status)).toContain(edge.status);const matched=native.samples.find(sample=>sample.status===edge.status)!;native.stdout=matched.stdout;native.status=matched.status;native.published=matched.published;expect(native.error).toBeUndefined();expect(edge.error).toBeUndefined();expect(edge.status,String(edge.stderr)).toBe(native.status);if(native.published)expect(readFileSync(join(directory,'output'))).toEqual(native.stdout);else expect(existsSync(join(directory,'output'))).toBe(false);}finally{rmSync(directory,{recursive:true,force:true});}
});
