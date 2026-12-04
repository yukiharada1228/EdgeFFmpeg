import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pinnedReference} from '../helpers/reference-identity.js';
import type {PbmCliCase} from '../helpers/pbm-cli-cases.js';
import {pbmCopyRateCases,pbmCopyRateExtendedCases,pbmInputRateErrorCases} from '../helpers/pbm-copy-rate-cases.js';
pinnedReference();
async function compare(rows:PbmCliCase[]){
 const directory=mkdtempSync(join(tmpdir(),'edge-pbm-decoder-rate-')),file=join(directory,'input.pbm');
 try{for(const row of rows){
  writeFileSync(file,row.bytes);const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i',file,...row.after,'pipe:1'],{timeout:5000,maxBuffer:2097152});expect(native.error,row.name).toBeUndefined();expect([0,69,183,234],row.name+String(native.stderr)).toContain(native.status);
  let opens=0,committed:Uint8Array|undefined;const chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),filesystem:{async openRead(){opens++;return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.slice(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){opens++;return {async write(data){chunks.push(data.slice());},async commit(){committed=Buffer.concat(chunks);},async abort(){chunks.length=0;}};}}}),result=await api.exec([...row.before,'-i','/input',...row.after,'/output']);
  expect(result.exitCode,row.name+JSON.stringify(result.diagnostics)).toBe(native.status);if(native.status===234)expect(opens,row.name).toBe(0);expect(Buffer.from(committed??[]),row.name).toEqual(native.stdout);
 }return rows.length;}finally{rmSync(directory,{recursive:true,force:true});}
}
it.each(['image2pipe','pbm_pipe'])('matches Native %s streamcopy rate options and clock rescaling',async format=>{expect(await compare(pbmCopyRateCases(format))).toBe(216);},60000);
it.each(['image2pipe','pbm_pipe'].flatMap(format=>[0,1,2,3,4,5].map(profile=>({format,profile}))))('matches Native $format streamcopy rate profile $profile with option precedence and ignored encoder settings',async({format,profile})=>{expect(await compare(pbmCopyRateExtendedCases(format,profile))).toBe(264);},60000);
it.each(['image2pipe','pbm_pipe'])('matches Native %s invalid input-rate status and rejects before I/O',async format=>{expect(await compare(pbmInputRateErrorCases(format))).toBe(16);},60000);
