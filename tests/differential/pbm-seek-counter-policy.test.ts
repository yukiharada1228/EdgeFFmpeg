import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {expect,it} from 'vitest';
import {pbmInputSeekRecovery} from '../helpers/pbm-input-seek-cases.js';
import {pbmInputTimeRecovery} from '../helpers/pbm-input-time-cases.js';
import {pbmOutputTimeRecovery} from '../helpers/pbm-output-time-cases.js';
import {pbmSeekDiagnosticAlternatives} from '../helpers/pbm-seek-diagnostics.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();
const original='PBM decode GAPS rawvideo xerrorfalse limitnull pbm seek pbm_pipe 0  -r,50,-t,0.12',catalogue=(JSON.parse(readFileSync('compat/known-differences/pbm-native-stop-diagnostics.json','utf8')) as {gapsStopCounterCases:{name:string;allowedErrors:number[]}[]}).gapsStopCounterCases;
function audit(name:string){
 execFileSync(process.execPath,['tools/differential-runner/pbm-whole-packet/characterize-gaps-stop.mjs',name],{timeout:20000});
 const result=JSON.parse(readFileSync('.build/pbm-gaps-stop-characterization/result.json','utf8')) as {name:string;inputSha256:string;referenceBinarySha256:string;stableOutputAndStatus:boolean;samples:{status:number;outputSha256:string;errors:number}[]},row=[...pbmInputSeekRecovery('GAPS'),...pbmInputTimeRecovery('GAPS'),...pbmOutputTimeRecovery('GAPS')].find(row=>row.name===result.name)!,recorded=catalogue.find(row=>row.name===name)!;
 expect(result.name).toBe(name);expect(result.inputSha256).toBe(createHash('sha256').update(row.bytes).digest('hex'));expect(result.referenceBinarySha256).toBe(createHash('sha256').update(readFileSync('.build/reference/ffmpeg')).digest('hex'));expect(result.stableOutputAndStatus).toBe(true);expect(result.samples).toHaveLength(120);expect(new Set(result.samples.map(row=>row.outputSha256)).size).toBe(1);
 const allowed=pbmSeekDiagnosticAlternatives(row)!;expect(allowed).toEqual(recorded.allowedErrors);expect(allowed).not.toContain(5);if(allowed.includes(2))expect(allowed).not.toContain(3);for(const sample of result.samples){expect(sample.status).toBe(0);expect(allowed).toContain(sample.errors);}
 const bytes=new Uint8Array(row.bytes);bytes[0]=bytes[0]!^1;expect(pbmSeekDiagnosticAlternatives({...row,bytes})).toBeNull();expect(pbmSeekDiagnosticAlternatives({...row,before:['-copyts',...row.before]})).toBeNull();expect(pbmSeekDiagnosticAlternatives({...row,after:[...row.after,'-frames:v','0']})).toBeNull();
}
it('audits the exact Native GAPS stop diagnostic alternatives with unchanged bytes and status',()=>{audit(original);},30000);
it.each(catalogue.filter(row=>row.name!==original).map(row=>[createHash('sha256').update(row.name).digest('hex').slice(0,12),row.name] as const))('audits recorded Native GAPS stop alternatives %s',(_id,name)=>{audit(name);},30000);
