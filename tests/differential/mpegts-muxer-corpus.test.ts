import {afterAll,beforeAll,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {loadFrozenMp4Inputs} from '../helpers/adts-fixtures.js';

// Every frozen MP4 corpus input (AAC entries, edit lists, clocks, selection and mux corpora) stream-copied to MPEG-TS:
// where Native writes a file, Edge writes the same bytes or refuses the shape by name before any output; where Native
// fails, Edge fails with its message and status (or refuses by name). No input may produce different bytes.
const native=resolve('.build/reference/ffmpeg');
let root='';
beforeAll(()=>{pinnedReference();root=mkdtempSync(join(tmpdir(),'edgeffmpeg-mpegts-corpus-'));});
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});
function run(args:readonly string[]){return spawnSync(native,['-hide_banner','-v','error','-nostdin',...args],{cwd:root,encoding:'utf8',timeout:60000,maxBuffer:64*1024*1024});}
const budget={maxResidentBytes:64*1024*1024,maxBufferBytes:4*1024*1024,maxPendingPackets:64,maxCpuTimeMs:60000};
async function edge(args:readonly string[]){const filesystem=await createNodeFileSystem({root,maxReadBytes:4*1024*1024,maxWriteBytes:4*1024*1024});return new FFmpeg({filesystem,backend:createMediaBackend(),budget}).exec(args);}
const bytes=(file:string)=>existsSync(join(root,file))?readFileSync(join(root,file)):null;

it('matches Native or refuses by name for all 2525 frozen MP4 corpus inputs',async()=>{
 const inputs=loadFrozenMp4Inputs(),outcomes=new Map<string,number>();
 expect(inputs.length).toBe(2525);
 for(const row of inputs){
  const name=`corpus-${row.corpus.replace(/[^a-z0-9]+/gi,'-')}-${row.id}`,input=`${name}.mp4`,nativeFile=`${name}.native.ts`,edgeFile=`${name}.edge.ts`;
  writeFileSync(join(root,input),row.data);
  const reference=run(['-i',input,'-c','copy','-y',nativeFile]),result=await edge(['-y','-i','/'+input,'-c','copy','/'+edgeFile]);
  const key=(label:string)=>outcomes.set(label,(outcomes.get(label)??0)+1);
  if(result.exitCode===1&&result.diagnostics.at(-1)?.code==='unsupported-command'){
   // A named refusal: no output was created.
   expect(existsSync(join(root,edgeFile)),name).toBe(false);
   key(`refused (native ${reference.status}): ${result.diagnostics.at(-1)!.message.replace(/[0-9]+/g,'N').slice(0,90)}`);
  }else{
   expect(result.exitCode,`${name} ${reference.stderr} ${JSON.stringify(result.diagnostics)}`).toBe(reference.status);
   if(reference.status===0){expect(Buffer.compare(bytes(edgeFile)!,bytes(nativeFile)!),name).toBe(0);key('files');}
   else{const message=result.diagnostics.at(-1)!.message;expect(reference.stderr,name).toContain(message);expect(existsSync(join(root,edgeFile)),name).toBe(false);key(message);}
  }
  for(const file of [input,nativeFile,edgeFile])rmSync(join(root,file),{force:true});
 }
 expect(Object.fromEntries(outcomes)).toEqual({
  files:1968,
  'Could not write header (incorrect codec parameters ?): Invalid data found when processing input':432,
  'sample rate not set':12,
  'refused (native 0): MPEG-TS copy of MPN video "mpNv" is not implemented; only H.N (avcN/avcN) is':105,
  'refused (native 0): Automatic selection among N video streams including MPN video "mpNv" is not implemented; u':8,
 });
},1200000);
