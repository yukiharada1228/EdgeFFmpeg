import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pngDecoderThreadCases} from '../helpers/png-decoder-thread-cases.js';
import {verifyPngFilterReference} from '../../tools/png-reference/filter.mjs';
let binary='',root='',modulePath='';
beforeAll(()=>{binary=verifyPngFilterReference();root=mkdtempSync(join(tmpdir(),'edge-png-thread-launch-'));modulePath=join(root,'rows.wasm');writeFileSync(modulePath,Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));});afterAll(()=>{try{verifyPngFilterReference();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const rows=pngDecoderThreadCases.filter(row=>row.name.startsWith('png/replaced-copy/')||row.name.startsWith('png/')&&!row.name.startsWith('png/state/')&&(row.options.includes('2.5')||row.options.includes('-1')||row.options.includes('nan')||row.outputCodec==='png'&&row.options.includes('auto')));
it.each(rows)('matches PNG decoder thread AVOptions through the actual launcher $name',row=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-png-thread-row-'));try{const path=join(directory,'input');writeFileSync(path,row.bytes);const before=['-f','image2pipe','-c:v','png',...row.options],after=[...(row.selection??[]),'-c:v',row.outputCodec,...(row.outputCodec==='rawvideo'?['-pix_fmt','rgb24','-f','rawvideo']:['-f','image2pipe'])],native=spawnSync(binary,['-v','error',...before,'-i',path,...after,'pipe:1'],{timeout:10000,maxBuffer:1048576}),edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--png-zlib-wasm',modulePath,'--',...before,'-i','/input',...after,'/output'],{timeout:15000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(edge.error).toBeUndefined();expect(edge.status,String(edge.stderr)).toBe(native.status);if(native.status===0)expect(readFileSync(join(directory,'output'))).toEqual(native.stdout);}finally{rmSync(directory,{recursive:true,force:true});}
});
