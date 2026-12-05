import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=path=>{const bytes=readFileSync(path);return {value:JSON.parse(bytes),sha256:hash(bytes)};};
export function normalSnapshotDigest(value){const {revision,upstreamCommit,upstreamChanges,files}=value,digest=hash(JSON.stringify({revision,upstreamCommit,upstreamChanges,files}));if(value.sha256!==digest)throw Error('Invalid shard source snapshot digest');return digest;}
/** Artifact upload preserves paths relative to the common .build directory. */
export function readNormalShardRecords(input,profiles,staticLibraries,count,currentAttempt){
 if(!Number.isSafeInteger(count)||count<2||count>32)throw Error('Invalid artifact shard count');if(!Number.isSafeInteger(currentAttempt)||currentAttempt<1)throw Error('Invalid artifact attempt');
 const choices=new Map();for(const entry of readdirSync(input,{withFileTypes:true})){if(!entry.name.startsWith('linux-png-reviewed-integration-shard-'))continue;const match=/^linux-png-reviewed-integration-shard-(0|[1-9]\d*)-attempt-([1-9]\d*)$/.exec(entry.name);if(!match||!entry.isDirectory())throw Error('Invalid shard artifact namespace');const index=Number(match[1]),attempt=Number(match[2]);if(!Number.isSafeInteger(attempt)||attempt>currentAttempt||index>=count)throw Error('Unexpected shard artifact index or attempt');const previous=choices.get(index);if(!previous||attempt>previous.attempt)choices.set(index,{attempt,name:entry.name});}
 return Array.from({length:count},(_,index)=>{
  const chosen=choices.get(index);if(!chosen)throw Error('Missing shard artifact '+index);const artifact=join(input,chosen.name),directory=join(artifact,'png-linux-normal','shard-'+index),r=read(join(directory,'receipt.json')),report=read(join(directory,'vitest.json')),auxiliary={},auxiliaryMetadata={};
  for(const [kind,p]of Object.entries(profiles)){const profile=join(artifact,p.directory.slice('.build/'.length));auxiliary[kind]=Object.fromEntries(['ffmpeg','ffprobe','zlib-version','build-metadata.json'].map(name=>[name,hash(readFileSync(join(profile,name)))]));auxiliaryMetadata[kind]=read(join(profile,'build-metadata.json')).value;}
  const actualLibraries=Object.fromEntries(Object.keys(staticLibraries).map(path=>[path,hash(readFileSync(join(artifact,path)))]));
  return {artifactName:chosen.name,artifactAttempt:chosen.attempt,artifactIndex:index,receipt:r.value,receiptSha256:r.sha256,report:report.value,reportSha256:report.sha256,sourceBeforeSha256:normalSnapshotDigest(read(join(directory,'source-before.json')).value),sourceAfterSha256:normalSnapshotDigest(read(join(directory,'source-after.json')).value),auxiliary,auxiliaryMetadata,staticLibraries:actualLibraries};
 });
}
