import {pngCase} from '../../../tests/helpers/png-cases.ts';
import {verifyPngSeekReference} from '../../png-reference/seek.mjs';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
const binary=verifyPngSeekReference(),root=mkdtempSync(join(tmpdir(),'png-seek-native-')),input=join(root,'input.bin'),rows=[];
try{writeFileSync(input,Buffer.concat([0,1,2].map(seed=>pngCase(3,5,8,6,seed%2,seed,false,7,false,seed).data)));for(const route of ['image2pipe','png_pipe','auto'])for(const seek of ['-0.04','0','0.001','0.04','0.08','0.12','1'])for(const codec of ['rawvideo','copy','png'])for(const global of [[],['-copyts'],['-copyts','-start_at_zero']]){
const before=[...global,...(route==='image2pipe'?['-f','image2pipe','-c:v','png']:route==='png_pipe'?['-f','png_pipe']:[]),'-ss',seek],after=['-c:v',codec,...(codec==='png'?['-compression_level','0']:[]),'-bitexact','-f','framecrc','pipe:1'],r=spawnSync(binary,['-v','warning',...before,'-i',input,...after],{timeout:5000,maxBuffer:2097152});rows.push({route,seek,codec,global,status:r.status,stdout:String(r.stdout),stderr:String(r.stderr)});
}const report={schemaVersion:1,purpose:'Native behavior characterization, not EdgeFFmpeg conformance',reference:JSON.parse(readFileSync('.build/png-seek-reference/build-metadata.json','utf8')),inputSha256:createHash('sha256').update(readFileSync(input)).digest('hex'),cases:rows};writeFileSync('.build/png-seek-characterize.json',JSON.stringify(report,null,2)+'\n');if(rows.length!==189||rows.some(row=>row.status!==0))throw Error('Unexpected Native characterization failure');console.log('Characterized 189 Native file-input seek/timestamp commands in .build/png-seek-characterize.json');}finally{rmSync(root,{recursive:true,force:true});}
