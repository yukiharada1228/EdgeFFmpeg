// Aggregate only the complete, immutable, no-skip normal integration scope.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import {snapshotSource,snapshotReference} from '../compatibility-report/source.mjs';
import {localReferenceIdentity} from '../differential-runner/reference-identity.mjs';
import {pngProfiles} from './verify.mjs';
import {hasPngSeekReference} from './seek.mjs';
import {hasPngFilterReference} from './filter.mjs';
import {readNormalShardRecords} from './normal-artifacts.mjs';
import {aggregateNormalShards,normalAuxiliaryIdentity,normalPartition,validateNormalFiles} from './normal-shards.mjs';
const root=resolve(import.meta.dirname,'../..'),output=join(root,'.build/png-linux-normal'),input=join(root,'.build/png-linux-shards');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex'),read=path=>{const bytes=readFileSync(path);return {value:JSON.parse(bytes),sha256:hash(bytes)};},equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b),check=(condition,message)=>{if(!condition)throw Error(message);};
const receipt={matrixResult:process.env.EDGEFFMPEG_PNG_VERIFY_RESULT,schemaVersion:2,scope:'complete',status:'failed',candidateOnly:false,compatibilityCertified:false};
mkdirSync(output,{recursive:true});
try{
 const container=read(join(root,'compat/reference-container.lock.json')).value,countText=process.env.EDGEFFMPEG_PNG_SHARD_COUNT,runId=process.env.GITHUB_RUN_ID,runAttempt=process.env.GITHUB_RUN_ATTEMPT;
 check(process.argv.length===2&&process.env.EDGEFFMPEG_PNG_NORMAL==='1'&&process.platform==='linux'&&process.arch==='x64'&&process.env.EDGEFFMPEG_CONTAINER_IMAGE===container.image,'Normal aggregation requires the locked Linux x86_64 integration runtime');
 check(/^[1-9]\d*$/.test(countText??'')&&/^[1-9]\d*$/.test(runId??'')&&/^[1-9]\d*$/.test(runAttempt??'')&&Number.isSafeInteger(Number(runAttempt))&&process.env.EDGEFFMPEG_PNG_SHARD_INDEX===undefined,'Invalid normal aggregation run or shard count');
 localReferenceIdentity(root);const before=snapshotSource(root),reference=snapshotReference(root),count=Number(countText),files=validateNormalFiles(read(join(root,'tools/png-reference/normal-files.json')).value);
 normalPartition(files,0,count);check(count>1,'Aggregation requires multiple shards');
 check(before.revision===process.env.GITHUB_SHA&&before.worktreeStatus===''&&before.upstreamChanges==='','Aggregation checkout differs from the committed run source');
 const canonicalArtifact=read(join(root,'.build/png-linux-stable/canonical-artifact.json')).value,canonicalPin=read(join(root,'tools/png-reference/canonical-artifact.json')).value;
 for(const key of ['repository','runId','artifactId','artifactName','archiveSha256','sourceCommit'])check(canonicalArtifact[key]===canonicalPin[key],'Canonical artifact identity differs');check(canonicalArtifact.verifiedAgainstGitHubApi===true&&canonicalArtifact.canonicalBinaryPinVerificationRequired===true,'Canonical artifact has no independent GitHub verification');
 const profiles={...pngProfiles,...(hasPngSeekReference(root)?{seek:{pins:'compat/png-seek-reference-pins.json',directory:'.build/png-seek-reference'}}:{}),...(hasPngFilterReference(root)?{filter:{pins:'compat/png-filter-reference-pins.json',directory:'.build/png-filter-reference'}}:{})};
 const pinSha256={},auxiliaryPinned={},auxiliaryIdentity={},staticLibraries={},libraries={decoder:'png-native-zlib',cli:'png-native-zlib',encoder:'png-native-zlib',seek:'png-seek-native-zlib',filter:'png-filter-native-zlib'};
 for(const [kind,p]of Object.entries(profiles)){
  const pinFile=read(join(root,p.pins)),pin=pinFile.value.platforms['linux-x64'];check(pin,'Missing reviewed Linux auxiliary profile');pinSha256[p.pins]=pinFile.sha256;auxiliaryPinned[kind]=pin.artifacts;auxiliaryIdentity[kind]=normalAuxiliaryIdentity(pin);const library=libraries[kind]+'/lib/libz.a';check(!staticLibraries[library]||staticLibraries[library]===pin.zlibInputs.staticLibrarySha256,'Conflicting static zlib profile pins');staticLibraries[library]=pin.zlibInputs.staticLibrarySha256;
  const expected=['/lib/x86_64-linux-gnu/libc.so.6','/lib/x86_64-linux-gnu/libm.so.6','/lib64/ld-linux-x86-64.so.2'];check(equal(Object.keys(pin.runtimeLibraries).sort(),expected.sort()),'Unexpected auxiliary runtime library scope');for(const path of expected)check(hash(readFileSync(path))===pin.runtimeLibraries[path],'Aggregation runtime library differs from reviewed pin');
 }
 const context={root,files,count,runId,runAttempt,matrixResult:process.env.EDGEFFMPEG_PNG_VERIFY_RESULT,sourceCommit:before.revision,sourceSha256:before.sha256,containerImage:container.image,reference,pinSha256,canonicalArtifact,auxiliaryPinned,auxiliaryIdentity,staticLibraries,testSourceSha256:Object.fromEntries(files.map(file=>[file,hash(readFileSync(join(root,file)))]))};
 const records=readNormalShardRecords(input,profiles,staticLibraries,count,Number(runAttempt));
 const aggregate=aggregateNormalShards(context,records);localReferenceIdentity(root);const after=snapshotSource(root),referenceAfter=snapshotReference(root);check(after.sha256===before.sha256&&equal(reference,referenceAfter)&&Object.entries(pinSha256).every(([file,digest])=>hash(readFileSync(join(root,file)))===digest),'Aggregation source or reference changed');
 const reportPath=join(output,'vitest.json');writeFileSync(reportPath,JSON.stringify(aggregate.report)+'\n');writeFileSync(join(output,'source-before.json'),JSON.stringify(before,null,2)+'\n');writeFileSync(join(output,'source-after.json'),JSON.stringify(after,null,2)+'\n');
 Object.assign(receipt,{status:'passed',runId,runAttempt,sourceCommit:before.revision,containerImage:container.image,sourceBefore:before.sha256,sourceAfter:after.sha256,testFiles:files,testSourceSha256:context.testSourceSha256,testFilesComplete:true,sourceAndReferencesStable:true,referenceBefore:reference,referenceAfter,pinSha256,canonicalArtifact,shards:aggregate.parts,passed:aggregate.passed,failed:0,notRun:0,exitCode:0,reportSha256:hash(readFileSync(reportPath))});
}catch(error){receipt.problem=String(error);receipt.exitCode=1;process.exitCode=1;}
writeFileSync(join(output,'receipt.json'),JSON.stringify(receipt,null,2)+'\n');console.log(JSON.stringify(receipt));
