import {it,expect,beforeAll,afterAll} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {pbmOutputSizeCases} from '../helpers/pbm-output-size-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
let root='';
beforeAll(()=>{localReferenceIdentity();root=mkdtempSync(join(tmpdir(),'edge-pbm-output-size-launch-'));});afterAll(()=>{try{localReferenceIdentity();}finally{if(root)rmSync(root,{recursive:true,force:true});}});
const rows=pbmOutputSizeCases.filter(row=>row.name.startsWith('raw-size/')||/^fallback\/(?:cuda|gray16le|Y8|rgb32|toString|constructor|RGB24)\//.test(row.name)||/^binary\/(?:rawvideo|pbm|copy)\/framecrc\/16$/.test(row.name)||/^binary\/(?:rawvideo|pbm|copy)\/(?:framecrc|image2pipe)\/(?:0|1|6|12)$/.test(row.name)||row.name.startsWith('filter/'));
it.each(rows.map((row,caseId)=>({...row,caseId})))('case$caseId validates PBM output sizing through the real launcher $name',row=>{
 const directory=mkdtempSync(join(tmpdir(),'edge-pbm-output-size-launch-'));try{const path=join(directory,'input');writeFileSync(path,row.bytes);const before=row.before,after=row.after,native=spawnSync('.build/reference/ffmpeg',['-v','error',...before,'-i',path,...after,'pipe:1'],{timeout:10000,maxBuffer:1048576}),edge=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',directory,'--',...before,'-i','/input',...after,'/output'],{timeout:15000,maxBuffer:1048576});expect(native.error).toBeUndefined();expect(edge.error).toBeUndefined();expect(edge.status,String(edge.stderr)).toBe(native.status);if(native.status===0)expect(readFileSync(join(directory,'output'))).toEqual(native.stdout);else expect(existsSync(join(directory,'output'))).toBe(false);}finally{rmSync(directory,{recursive:true,force:true});}
});
