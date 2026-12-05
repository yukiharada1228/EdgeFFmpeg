import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {bmpOutputSeekCases} from '../helpers/bmp-thread-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
beforeAll(()=>{localReferenceIdentity();});afterAll(()=>{localReferenceIdentity();});
const rows=bmpOutputSeekCases.filter(row=>row.name.endsWith('/limit1')&&['-0.04','0.001','0.04','0.06','100'].some(seek=>row.name.startsWith('seek/25/'+seek+'/'))||row.name.startsWith('seek/30000/1001/0.04/')&&row.name.endsWith('/limit1'));
it.each(rows)('matches BMP output seek through the actual Node launcher $name',row=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-bmp-thread-'));try{writeFileSync(join(directory,'input'),row.bytes);const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:1048576}),edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--',...row.before,'-i','/input',...row.after,'/output'],{timeout:15000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(edge.error).toBeUndefined();expect(edge.status,String(edge.stderr)).toBe(native.status);if(native.status===0)expect(readFileSync(join(directory,'output'))).toEqual(native.stdout);else expect(existsSync(join(directory,'output'))).toBe(false);}finally{rmSync(directory,{recursive:true,force:true});}
});
