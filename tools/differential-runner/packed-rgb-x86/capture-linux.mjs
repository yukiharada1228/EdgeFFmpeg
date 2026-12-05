// Preserve actual historical Native diagnostics; never derive expected pixels from the candidate.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {build} from 'esbuild';
import {loadReferencePins} from '../reference-identity.mjs';
const root=path.resolve(import.meta.dirname,'../../..'),archive=process.argv[2];
if(!archive)throw Error('Usage: node tools/differential-runner/packed-rgb-x86/capture-linux.mjs <artifact-15954597936.zip>');
const hash=data=>crypto.createHash('sha256').update(data).digest('hex');
const artifactSha256='bbdb2317408f3cfeb8600f8171f9a63372dc4463df03daac56341f31e4720956';
if(hash(fs.readFileSync(archive))!==artifactSha256)throw Error('Changed historical GitHub artifact');
const extracted=path.join(root,'.build/packed-rgb-x86-capture');fs.mkdirSync(extracted,{recursive:true});execFileSync('unzip',['-q','-o',path.resolve(archive),'-d',extracted]);
const directory=path.join(extracted,'png-linux-normal/shard-1'),receipt=JSON.parse(fs.readFileSync(directory+'/receipt.json')),report=JSON.parse(fs.readFileSync(directory+'/vitest.json')),snapshot=JSON.parse(fs.readFileSync(directory+'/source-before.json'));
if(hash(fs.readFileSync(directory+'/vitest.json'))!==receipt.reportSha256||!receipt.sourceAndReferencesStable||JSON.stringify(receipt.referenceBefore)!==JSON.stringify(receipt.referenceAfter))throw Error('Invalid source receipt');
const pin=loadReferencePins().platforms['linux-x64'];
for(const name of ['ffmpeg','ffprobe'])if(receipt.referenceBefore[name]!==pin.artifacts[name])throw Error('Changed reviewed Linux reference');
const fixtureSourceSha256={};
const historical={name:'historical-input-generators',setup(builder){builder.onLoad({filter:/\.(?:ts|js|mjs|json)$/},args=>{
 const file=path.relative(root,args.path),recorded=snapshot.files.find(entry=>entry.file===file)?.sha256;
 if(!recorded)throw Error('Unrecorded historical input dependency '+file);
 const contents=execFileSync('git',['show',receipt.sourceCommit+':'+file],{cwd:root,maxBuffer:8388608});
 if(hash(contents)!==recorded)throw Error('Changed historical input dependency '+file);
 fixtureSourceSha256[file]=recorded;
 return {contents:contents.toString('utf8'),loader:file.endsWith('.ts')?'ts':file.endsWith('.json')?'json':'js',resolveDir:path.dirname(args.path)};
});}};
const bundle=await build({stdin:{contents:`export {bmpBitfieldCases} from './tests/helpers/bmp-bitfield-cases.ts';`,resolveDir:root},bundle:true,format:'esm',platform:'node',write:false,plugins:[historical]});
const {bmpBitfieldCases}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64')),rows=[];
for(const test of report.testResults.find(s=>s.name.endsWith('/differential/bmp-bitfields.test.ts')).assertionResults.filter(t=>t.status==='failed')){
 const message=test.failureMessages[0],start=message.indexOf('{"actual":'),end=message.indexOf('}: expected');if(start<0||end<0)continue;
 const expected=JSON.parse(message.slice(start,end+1)).native,id=Number(/^case(\d+)/.exec(test.fullName)[1]),row=bmpBitfieldCases[id];
 if(!row.after.includes('framecrc'))throw Error('Unexpected golden type');
 rows.push({id,name:row.name,inputSha256:hash(row.bytes),before:row.before,after:row.after,expected});
}
if(rows.length!==48)throw Error('Unexpected captured scope');
const provenance={schemaVersion:1,kind:'captured-failed-linux-native-framecrc',repository:'yukiharada1228/EdgeFFmpeg',runId:47546497978,jobId:145756177066,artifactId:15954597936,artifactSha256,reportSha256:receipt.reportSha256,sourceCommit:receipt.sourceCommit,upstreamCommit:JSON.parse(fs.readFileSync(path.join(root,'compat/upstream.lock.json'))).commit,reference:receipt.referenceBefore,testSourceSha256:receipt.testSourceSha256['tests/differential/bmp-bitfields.test.ts'],fixtureSourceSha256:Object.fromEntries(Object.entries(fixtureSourceSha256).sort(([a],[b])=>a.localeCompare(b))),method:'Exact Native framecrc string from the original failed assertion diagnostic; no expected output is calculated from the candidate.',rows};
fs.writeFileSync(path.join(root,'compat/behavior-specs/packed-rgb-x86/linux-framecrc.json'),JSON.stringify(provenance,null,2)+'\n');console.log({captured:rows.length});
