import {pbmRecoveryCases} from '../helpers/pbm-recovery-cases.js';
import {mkdirSync,writeFileSync} from 'node:fs';
import {spawnSync,execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {beforeAll,expect,it} from 'vitest';
import {openPbmStream} from '@edge-ffmpeg/containers';
import {pbmCase} from '../helpers/pbm-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();mkdirSync('.build/pbm-seek',{recursive:true});beforeAll(()=>{execFileSync(process.execPath,['tools/differential-runner/pbm-whole-packet/build.mjs'],{stdio:'pipe',timeout:30000});});
it.each([[1,1,3],[9,9,169],[64,33,9],[137,33,9]] as const)('preserves Native whole-file PBM parser packets across semantic chunks at %ix%i with %i frames',async(width,height,count)=>{
 const binary=Buffer.concat(Array.from({length:count},(_,i)=>pbmCase(width,height,i).data));
 for(const bytes of [binary,Buffer.concat([Buffer.from('xx'),binary]),Buffer.concat([binary,Buffer.from('P4\n9 9\n')])]){
  writeFileSync('.build/pbm-seek/whole-input.pbm',bytes);const native=spawnSync('.build/pbm-whole-packet-oracle/native',['.build/pbm-seek/whole-input.pbm'],{input:bytes,timeout:5000,maxBuffer:2097152});expect(native.status,String(native.stderr)).toBe(0);const expected=String(native.stdout).trim().split('\n').filter(Boolean).map(line=>{const [pts,position,size,hash]=line.split(',');return {pts,position,size:Number(size),hash:'MD5:'+hash};});
  for(const maximum of [3,17,4096]){const stream=openPbmStream({size:BigInt(bytes.length),async readAt(at,length){return bytes.slice(Number(at),Number(at)+Math.min(maximum,length));}},{parserMode:'native',parserPacketMode:'whole-file',frameRate:{num:25n,den:1n},maxReadBytes:maximum,maxPacketBytes:65536,maxFrames:4096}),actual=[];for await(const packet of stream)actual.push({pts:String(packet.pts),position:String(stream.packetPosition),size:packet.data.length,hash:'MD5:'+createHash('md5').update(packet.data).digest('hex')});expect(actual,JSON.stringify({width,height,count,maximum,bytes:bytes.length,native:String(native.stdout).slice(0,500),stderr:String(native.stderr).slice(0,500)})).toEqual(expected);}
 }
},60000);
it('preserves Native whole-file packet recovery and semantic boundary cases',async()=>{for(const row of pbmRecoveryCases()){writeFileSync('.build/pbm-seek/whole-input.pbm',row.bytes);const native=spawnSync('.build/pbm-whole-packet-oracle/native',['.build/pbm-seek/whole-input.pbm'],{timeout:5000,maxBuffer:2097152});expect(native.status,row.name+String(native.stderr)).toBe(0);const expected=String(native.stdout).trim().split('\n').filter(Boolean).map(line=>{const [pts,position,size,hash]=line.split(',');return {pts,position,size:Number(size),hash:'MD5:'+hash};});for(const maximum of [1,17,4096]){const stream=openPbmStream({size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.slice(Number(at),Number(at)+Math.min(maximum,length));}},{parserMode:'native',parserPacketMode:'whole-file',frameRate:{num:25n,den:1n},maxReadBytes:maximum,maxPacketBytes:65536}),actual=[];for await(const packet of stream)actual.push({pts:String(packet.pts),position:String(stream.packetPosition),size:packet.data.length,hash:'MD5:'+createHash('md5').update(packet.data).digest('hex')});expect(actual,row.name+' read'+maximum).toEqual(expected);}}},60000);
