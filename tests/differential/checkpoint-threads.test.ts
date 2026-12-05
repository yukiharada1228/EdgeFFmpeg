import {it,expect,beforeAll,afterAll} from 'vitest';
import {spawnSync} from 'node:child_process';
import {checkpointThreadCases} from '../helpers/checkpoint-thread-cases.js';
import {runCheckpointThreads} from '../helpers/checkpoint-thread-runner.js';
import {localReferenceIdentity} from '../../tools/differential-runner/reference-identity.mjs';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
beforeAll(()=>{localReferenceIdentity();});afterAll(()=>{localReferenceIdentity();});
it.each(checkpointThreadCases)('resumes Native checkpoint thread profile on Node $name',async row=>{const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.argv.map(arg=>arg==='/input'?'pipe:0':arg==='/output'?'pipe:1':arg)],{input:row.bytes,timeout:10000,maxBuffer:1048576});expect(native.status,String(native.stderr)).toBe(0);const actual=await runCheckpointThreads(row.argv,row.bytes,row.scalar?'scalar':referencePixelArithmetic(),row.limits);expect(Buffer.from(actual)).toEqual(native.stdout);});
