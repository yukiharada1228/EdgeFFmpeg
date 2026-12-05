import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {imageDecoderThreadCases} from '../helpers/image-decoder-thread-cases.js';
import {qoiNativeCommand} from '../helpers/qoi-native.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
beforeAll(()=>{localReferenceIdentity();});afterAll(()=>{localReferenceIdentity();});
const rows=imageDecoderThreadCases.filter(row=>['qoi/seek-linear/threads1','qoi/seek-linear/threads2','qoi/seek-linear/threadsauto','qoi/rawvideo/"2.5"','qoi/rawvideo/"-1"','qoi/copy/"-1"','pbm/rawvideo/"1+2"','pbm/rawvideo/"-1"','pbm/copy/"-1"','pbm/bounds/rawvideo/max','qoi/rawvideo/ignore-audio'].includes(row.name));
it.each(rows)('runs actual decoder thread options through the Node launcher $name',row=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-codec-thread-'));try{writeFileSync(join(directory,'input'),row.bytes);const before=['-f','image2pipe','-c:v',row.codec,...row.options],after=[...(row.selection??[]),'-c:v',row.outputCodec,...(row.outputCodec==='rawvideo'?['-pix_fmt','rgb24','-f','rawvideo']:['-f','image2pipe'])],native=qoiNativeCommand({name:row.name,bytes:row.bytes,before,after,nativeFile:true}),edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--',...before,'-i','/input',...after,'/output'],{timeout:15000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(edge.error).toBeUndefined();expect(edge.status,String(edge.stderr)).toBe(native.status);if(native.status===0)expect(readFileSync(join(directory,'output'))).toEqual(native.stdout);}finally{rmSync(directory,{recursive:true,force:true});}
});
