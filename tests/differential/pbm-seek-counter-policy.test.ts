import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {expect,it} from 'vitest';
import {pbmInputSeekRecovery} from '../helpers/pbm-input-seek-cases.js';
import {pbmSeekDiagnosticAlternatives} from '../helpers/pbm-seek-diagnostics.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
it('audits the exact Native GAPS stop diagnostic alternatives with unchanged bytes and status',()=>{
 execFileSync(process.execPath,['tools/differential-runner/pbm-whole-packet/characterize-gaps-stop.mjs'],{timeout:20000});
 const result=JSON.parse(readFileSync('.build/pbm-gaps-stop-characterization/result.json','utf8')) as {name:string;inputSha256:string;referenceBinarySha256:string;stableOutputAndStatus:boolean;samples:{status:number;outputSha256:string;errors:number}[]},row=pbmInputSeekRecovery('GAPS').find(row=>row.name===result.name)!;
 expect(result.inputSha256).toBe(createHash('sha256').update(row.bytes).digest('hex'));expect(result.referenceBinarySha256).toBe(createHash('sha256').update(readFileSync('.build/reference/ffmpeg')).digest('hex'));expect(result.stableOutputAndStatus).toBe(true);expect(result.samples).toHaveLength(120);expect(new Set(result.samples.map(row=>row.outputSha256)).size).toBe(1);
 const allowed=pbmSeekDiagnosticAlternatives(row)!;expect(allowed).not.toBeNull();expect(allowed).not.toContain(5);for(const sample of result.samples){expect(sample.status).toBe(0);expect(allowed).toContain(sample.errors);}
 const bytes=new Uint8Array(row.bytes);bytes[0]=bytes[0]!^1;expect(pbmSeekDiagnosticAlternatives({...row,bytes})).toBeNull();expect(pbmSeekDiagnosticAlternatives({...row,before:['-copyts',...row.before]})).toBeNull();expect(pbmSeekDiagnosticAlternatives({...row,after:[...row.after,'-frames:v','0']})).toBeNull();
},30000);
