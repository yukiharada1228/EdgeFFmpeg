import {it,expect,beforeAll,afterAll} from 'vitest';
import {spawnSync} from 'node:child_process';
import {openBmpStream} from '@edge-ffmpeg/containers';
import {bmpParserCases} from '../helpers/bmp-parser-cases.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
beforeAll(()=>{localReferenceIdentity();});afterAll(()=>{localReferenceIdentity();});
it.each(bmpParserCases.map((row,caseId)=>({...row,caseId})))('case$caseId matches complete Native BMP parser packets $name',async row=>{
 const base=['-v','error','-f','image2pipe','-framerate','25','-c:v','bmp','-i','pipe:0','-c:v','copy'],crc=spawnSync('.build/reference/ffmpeg',[...base,'-f','framecrc','pipe:1'],{input:row.bytes,timeout:10000,maxBuffer:1048576}),wire=spawnSync('.build/reference/ffmpeg',[...base,'-f','image2pipe','pipe:1'],{input:row.bytes,timeout:10000,maxBuffer:1048576});expect(crc.error).toBeUndefined();expect(wire.error).toBeUndefined();expect(crc.signal).toBeNull();expect(wire.signal).toBeNull();expect(crc.status,String(crc.stderr)).toBe(0);expect(wire.status,String(wire.stderr)).toBe(0);const sizes=String(crc.stdout).split('\n').filter(line=>line.startsWith('0,')).map(line=>Number(line.split(',')[4]));
 for(const physical of [1,7,1024]){const packets=[];let calls=0;for await(const packet of openBmpStream({size:BigInt(row.bytes.length),async readAt(at,length){calls++;expect(length).toBeLessThanOrEqual(physical);return row.bytes.subarray(Number(at),Number(at)+Math.min(length,physical===7?3:physical));}},{parserMode:'native',frameRate:{num:25n,den:1n},maxReadBytes:physical,maxPacketBytes:1048576,maxFrames:100})){packets.push(packet);expect(packet.pts).toBe(BigInt(packets.length-1));expect(packet.dts).toBe(packet.pts);expect(packet.duration).toBe(1n);expect(packet.timeBase).toEqual({num:1n,den:25n});}
 expect(calls).toBeGreaterThan(0);expect(packets.map(packet=>packet.data.length)).toEqual(sizes);let at=0;for(const packet of packets){expect(Buffer.from(packet.data)).toEqual(wire.stdout.subarray(at,at+packet.data.length));at+=packet.data.length;}expect(at).toBe(wire.stdout.length);
 }
},30000);
