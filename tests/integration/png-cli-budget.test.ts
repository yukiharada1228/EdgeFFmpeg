import {it,expect,beforeAll,afterAll} from 'vitest';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {pngEncoderFrame,pngEncoderWire} from '../helpers/png-encode-cases.js';
import {hasPngSeekReference,verifyPngSeekReference} from '../../tools/png-reference/seek.mjs';
const available=hasPngSeekReference(),binary=available?verifyPngSeekReference():'',launcher=resolve('tools/cli/run.mjs'),limits=['--max-resident-bytes','1073741824','--max-buffer-bytes','33554432','--max-cpu-time-ms','120000','--max-pending-packets','32'];let moduleRoot:string,modulePath:string;
beforeAll(()=>{moduleRoot=mkdtempSync(join(tmpdir(),'edge-png-cli-budget-module-'));modulePath=join(moduleRoot,'zlib.wasm');writeFileSync(modulePath,Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));});
afterAll(()=>{rmSync(moduleRoot,{recursive:true,force:true});});
const groups=[{name:'4K RGB',format:'rgb24',width:3840,height:2160},{name:'1080p RGBA',format:'rgba',width:1920,height:1080},{name:'segmented RGBA64',format:'rgba64be',width:262149,height:3}];
it.skipIf(!available).each(groups)('matches complete Native large PNG commands through explicit launcher budgets: $name',group=>{
 const root=mkdtempSync(join(tmpdir(),'edge-png-cli-budget-'));try{const frame=pngEncoderFrame(group.format,group.width,group.height,true),wire=pngEncoderWire(frame);writeFileSync(join(root,'input'),wire);let count=0;
 const call=(before:string[],after:string[],input='input',extra=limits)=>{const native=spawnSync(binary,['-v','error','-y',...before,'-i',join(root,input),...after,'pipe:1'],{timeout:30000,maxBuffer:67108864}),edge=spawnSync(process.execPath,[launcher,'--root',root,'--png-zlib-wasm',modulePath,...extra,'--','-y',...before,'-i','/'+input,...after,'/output'],{timeout:120000,maxBuffer:1048576});expect(native.status,group.name+String(native.stderr)).toBe(0);expect(edge.status,group.name+String(edge.stderr)).toBe(0);expect(JSON.parse(String(edge.stdout))).toMatchObject({exitCode:0,outputs:['/output']});expect(readFileSync(join(root,'output')),group.name+JSON.stringify({before,after})).toEqual(native.stdout);count++;return native.stdout;};
 const before=['-f','rawvideo','-pixel_format',group.format,'-video_size',group.width+'x'+group.height],encoding=['-c:v','png','-pix_fmt',group.format,'-pred','none','-compression_level','0','-bitexact'];
 const packet=call(before,[...encoding,'-f','image2pipe']);writeFileSync(join(root,'encoded.png'),packet);
 for(const filter of [[],['-vf','null']]){call(before,[...filter,...encoding,'-f','framecrc']);}
 call([],['-c:v','rawvideo','-bitexact','-f','framecrc'],'encoded.png');call(['-f','png_pipe'],[...encoding,'-f','framecrc'],'encoded.png');
 const saved=readFileSync(join(root,'output')),small=spawnSync(process.execPath,[launcher,'--root',root,'--png-zlib-wasm',modulePath,'--','-y',...before,'-i','/input',...encoding,'-f','image2pipe','/output'],{timeout:10000,maxBuffer:1048576});expect(small.status).not.toBe(0);expect(readFileSync(join(root,'output'))).toEqual(saved);expect(readdirSync(root).sort()).toEqual(['encoded.png','input','output']);expect(count).toBe(5);
 }finally{rmSync(root,{recursive:true,force:true});}
},180000);
