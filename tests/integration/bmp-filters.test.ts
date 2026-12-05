import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {bmpFilterCases} from '../helpers/bmp-filter-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
beforeAll(()=>{localReferenceIdentity();});afterAll(()=>{localReferenceIdentity();});
const rows=bmpFilterCases.filter(row=>row.name.endsWith('/none')&&(row.name.includes('/hflip/')||row.name.includes('/scale=5:7/'))&&!row.name.startsWith('padded-target/')||row.name.startsWith('invalid-filter/'));
it.each(rows)('matches BMP filters through the actual Node launcher $name',row=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-bmp-thread-'));try{writeFileSync(join(directory,'input'),row.bytes);const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i',join(directory,'input'),...row.after,'pipe:1'],{timeout:5000,maxBuffer:1048576}),edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--',...row.before,'-i','/input',...row.after,'/output'],{timeout:15000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(edge.error).toBeUndefined();expect(edge.status,String(edge.stderr)).toBe(native.status);if(native.status===0)expect(readFileSync(join(directory,'output'))).toEqual(native.stdout);else expect(existsSync(join(directory,'output'))).toBe(false);}finally{rmSync(directory,{recursive:true,force:true});}
});
