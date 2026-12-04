import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {pbmCopyTimeCases,pbmCopyTimeNames,pbmCopyTimeRates} from '../helpers/pbm-copy-time-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();mkdirSync('.build/pbm-copy-time-characterization',{recursive:true});
it.each(pbmCopyTimeNames.flatMap(name=>pbmCopyTimeRates.map(rate=>[name,rate] as const)))('matches Native PBM streamcopy time selection for %s at %s',async(name,rate)=>{
 const rows=pbmCopyTimeCases(name,rate);expect(rows).toHaveLength(576);
 for(const row of rows){const file=resolve(`.build/pbm-copy-time-characterization/source-${process.pid}.pbm`);writeFileSync(file,row.bytes);const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i',file,...row.after,'pipe:1'],{timeout:5000,maxBuffer:2097152}),chunks:Uint8Array[]=[],api=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+Math.min(length,17));}};},async openWrite(){return {async write(data){chunks.push(data.slice());},async commit(){},async abort(){chunks.length=0;}};}}}),edge=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect([0,69,183,234],row.name+String(native.stderr)).toContain(native.status);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(native.status);expect(Buffer.concat(chunks).toString('hex'),row.name+JSON.stringify({native:native.stdout.toString(),actual:Buffer.concat(chunks).toString()})).toEqual(native.stdout.toString('hex'));}
},60000);
