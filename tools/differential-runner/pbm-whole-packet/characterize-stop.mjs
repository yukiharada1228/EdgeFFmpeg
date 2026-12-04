import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {localReferenceIdentity} from '../reference-identity.mjs';
const reference=localReferenceIdentity(),hash=bytes=>createHash('sha256').update(bytes).digest('hex'),directory=mkdtempSync(join(tmpdir(),'edge-pbm-stop-')),cases=[];
try{for(const count of [100,200,400])for(const [format,bad,output]of [['pbm_pipe',6,['-t','0']],['image2pipe',8,['-r','50','-t','0.12']]]){
 const bytes=Buffer.concat(Array.from({length:count},(_,i)=>Buffer.concat([...(i===bad?[Buffer.from('xx')]:[]),Buffer.from('P4\n9 9\n'),Buffer.alloc(18,i%256)]))),file=join(directory,'input.pbm');writeFileSync(file,bytes);const runs=[];
 for(let i=0;i<24;i++){const args=['-v','repeat+error','-f',format,'-c:v','pbm','-ss','0','-i',file,'-c:v','rawvideo',...output,'-bitexact','-f','framecrc','pipe:1'],run=spawnSync(resolve('.build/reference/ffmpeg'),args,{timeout:5000,maxBuffer:2097152});if(run.error)throw run.error;runs.push({status:run.status,diagnostics:(String(run.stderr).match(/Error submitting packet to decoder/g)??[]).length,stdoutSha256:hash(run.stdout),stdout:String(run.stdout),stderr:String(run.stderr)});}
 cases.push({count,format,bad,output,inputSha256:hash(bytes),runs,stableOutput:runs.every(r=>r.status===runs[0].status&&r.stdoutSha256===runs[0].stdoutSha256),distinctDiagnostics:[...new Set(runs.map(r=>r.diagnostics))].sort()});
}mkdirSync('.build/pbm-stop-characterization',{recursive:true});writeFileSync('.build/pbm-stop-characterization/result.json',JSON.stringify({reference,node:process.version,cases,note:'Observed alternatives, not a requirement that each run reproduces both thread interleavings.'},null,2)+'\n');console.log(JSON.stringify({cases:cases.length,runs:144,stableOutput:cases.every(c=>c.stableOutput),diagnostics:cases.map(c=>c.distinctDiagnostics)}));}finally{rmSync(directory,{recursive:true,force:true});}
