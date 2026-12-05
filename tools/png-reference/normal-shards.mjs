import {createHash} from 'node:crypto';
import {resolve,relative,isAbsolute} from 'node:path';
const hash=value=>createHash('sha256').update(value).digest('hex');
const canonical=value=>JSON.stringify(value,(_,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
const equal=(a,b)=>canonical(a)===canonical(b);
const check=(condition,message)=>{if(!condition)throw Error(message);};
export function validateNormalFiles(files){
 check(Array.isArray(files)&&files.length>0&&new Set(files).size===files.length&&files.every(f=>typeof f==='string'&&/^tests\/(unit|integration|differential|workers)\/[\w-]+\.test\.(?:ts|js)$/.test(f)),'Invalid normal PNG/QOI test scope');return files;
}
export function normalPartition(files,index=0,count=1){
 validateNormalFiles(files);check(Number.isSafeInteger(count)&&count>=1&&count<=32&&count<=files.length&&Number.isSafeInteger(index)&&index>=0&&index<count,'Invalid normal integration shard');
 return {index,count,manifestSha256:hash(JSON.stringify(files)),files:files.filter((_,i)=>i%count===index)};
}
export function normalPartitionFromEnv(files,env=process.env){
 const a=env.EDGEFFMPEG_PNG_SHARD_INDEX,b=env.EDGEFFMPEG_PNG_SHARD_COUNT;if(a===undefined&&b===undefined)return normalPartition(files);
 check(typeof a==='string'&&typeof b==='string'&&/^(0|[1-9]\d*)$/.test(a)&&/^[1-9]\d*$/.test(b),'Both canonical shard index and count are required');return normalPartition(files,Number(a),Number(b));
}
export function validateNormalReport(report,files,root){
 validateNormalFiles(files);check(report?.success===true&&report.numFailedTests===0&&report.numPendingTests===0,'Normal integration has failures or skipped tests');
 check(Array.isArray(report.testResults)&&report.testResults.length===files.length,'Normal integration file count differs');const actual=[];let passed=0;
 for(const file of report.testResults){
  check(typeof file.name==='string'&&isAbsolute(file.name),'Missing absolute report file name');const name=relative(root,resolve(file.name)).split('\\').join('/');actual.push(name);
  check(file.status==='passed'&&Array.isArray(file.assertionResults)&&file.assertionResults.length>0&&file.assertionResults.every(a=>a.status==='passed'),'Normal integration has an incomplete file or assertion');passed+=file.assertionResults.length;
 }
 check(new Set(actual).size===actual.length&&equal(actual.sort(),[...files].sort()),'Normal integration scope differs');
 check(report.numPassedTests===passed&&report.numTotalTests===passed,'Normal integration assertion counts differ');return passed;
}
export function normalAuxiliaryIdentity(metadata){
 check(metadata?.schemaVersion===2&&metadata.platform==='linux'&&metadata.arch==='x64'&&typeof metadata.osBuild==='string'&&metadata.osBuild.length>0,'Invalid shard auxiliary metadata');const identity={...metadata};delete identity.osBuild;return canonical(identity);
}
/** Validate all parts against trusted current-checkout inputs, never shard claims alone. */
export function aggregateNormalShards(context,records){
 check(context.matrixResult==='success','Matrix jobs did not all succeed');check(/^[1-9]\d*$/.test(context.runAttempt??'')&&Number.isSafeInteger(Number(context.runAttempt)),'Invalid aggregate attempt');const {files,count,root}=context;normalPartition(files,0,count);check(count>1,'Aggregation requires multiple shards');check(Array.isArray(records)&&records.length===count,'Missing normal integration shard');const seen=new Set(),results=[],parts=[];let passed=0;
 for(const record of records){const r=record.receipt,p=r?.shard;check(r?.schemaVersion===2&&r.scope==='shard'&&r.status==='passed'&&r.exitCode===0&&r.failed===0&&r.notRun===0&&r.candidateOnly===false&&r.compatibilityCertified===false,'Invalid shard receipt status');
  check(/^[1-9]\d*$/.test(r.runAttempt??'')&&Number.isSafeInteger(Number(r.runAttempt))&&Number(r.runAttempt)<=Number(context.runAttempt)&&r.runAttempt===String(record.artifactAttempt)&&record.artifactName===`linux-png-reviewed-integration-shard-${p?.index}-attempt-${r.runAttempt}`,'Mixed shard artifact attempt');
  check(p&&p.count===count&&p.index===record.artifactIndex&&!seen.has(p.index),'Mixed or duplicate normal integration shard');const expected=normalPartition(files,p.index,count);seen.add(p.index);check(equal(p,expected)&&equal(r.testFiles,expected.files)&&r.selectedScopeComplete===true&&r.testFilesComplete===false,'Shard scope differs');
  check(r.runId===context.runId&&r.sourceCommit===context.sourceCommit&&r.containerImage===context.containerImage&&r.sourceBefore===context.sourceSha256&&r.sourceAfter===context.sourceSha256&&r.sourceAndReferencesStable===true,'Mixed run, source or container in normal integration');
  check(record.sourceBeforeSha256===context.sourceSha256&&record.sourceAfterSha256===context.sourceSha256,'Shard source snapshots differ');
  check(equal(r.referenceBefore,context.reference)&&equal(r.referenceAfter,context.reference)&&equal(r.pinSha256,context.pinSha256)&&equal(r.canonicalArtifact,context.canonicalArtifact),'Shard reference or pin identity differs');
  const testHashes=Object.fromEntries(expected.files.map(file=>[file,context.testSourceSha256[file]]));check(equal(r.testSourceSha256,testHashes),'Shard test source identity differs');
  check(equal(r.auxiliaryBefore,r.auxiliaryAfter)&&equal(r.auxiliaryAfter,record.auxiliary),'Shard auxiliary artifacts changed');
  for(const [kind,pinned]of Object.entries(context.auxiliaryPinned)){check(record.auxiliary[kind]&&record.auxiliaryMetadata[kind],'Missing shard auxiliary profile');for(const [name,digest]of Object.entries(pinned))check(record.auxiliary[kind][name]===digest,'Shard auxiliary binary differs from pin');check(equal(normalAuxiliaryIdentity(record.auxiliaryMetadata[kind]),context.auxiliaryIdentity[kind]),'Shard auxiliary metadata differs from pin');}
  check(equal(record.staticLibraries,context.staticLibraries),'Shard static zlib differs from pin');check(r.reportSha256===record.reportSha256,'Shard report digest differs');const n=validateNormalReport(record.report,expected.files,root);check(r.passed===n,'Shard passed count differs');passed+=n;results.push(...record.report.testResults);parts.push({index:p.index,attempt:Number(r.runAttempt),artifactName:record.artifactName,passed:n,receiptSha256:record.receiptSha256,reportSha256:record.reportSha256});
 }
 check(seen.size===count,'Normal integration shard coverage differs');validateNormalReport({success:true,numFailedTests:0,numPendingTests:0,numPassedTests:passed,numTotalTests:passed,testResults:results},files,root);
 return {report:{success:true,numFailedTests:0,numPendingTests:0,numPassedTests:passed,numTotalTests:passed,testResults:results},parts:parts.sort((a,b)=>a.index-b.index),passed};
}
