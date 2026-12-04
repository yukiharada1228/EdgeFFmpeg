import {qoiLongTimestampCases} from '../helpers/qoi-cli-cases.js';
import {qoiTimestampCliCases,qoiTimestampOptions} from '../helpers/qoi-cli-cases.js';
import {qoiInvalidInputSeekCases} from '../helpers/qoi-cli-cases.js';
import {qoiRawProbeSeekCase} from '../helpers/qoi-cli-cases.js';
import {qoiLargeInputSeekCases,qoiCombinedInputSeekCases,qoiMixedInputSeekCases} from '../helpers/qoi-cli-cases.js';
import {qoiNativeCommand} from '../helpers/qoi-native.js';
import {qoiInputSeekCliCases,qoiInputSeekStarts} from '../helpers/qoi-cli-cases.js';
import {qoiInvalidTimeCases} from '../helpers/qoi-cli-cases.js';
import {qoiCombinedTimeCliCases} from '../helpers/qoi-cli-cases.js';
import {qoiMixedTimeCliCases} from '../helpers/qoi-cli-cases.js';
import {qoiTimeCliCases,qoiTimeOptions} from '../helpers/qoi-cli-cases.js';
import {qoiFilteredOutputClockCases} from '../helpers/qoi-cli-cases.js';
import {qoiInvalidOutputClockCases} from '../helpers/qoi-cli-cases.js';
import {qoiOutputClockCliCases,qoiOutputClockOptions} from '../helpers/qoi-cli-cases.js';
import {qoiIgnoredAutoRateCases,qoiInvalidInputRateCases} from '../helpers/qoi-cli-cases.js';
import {qoiInputRateCliCases,qoiInputRateOptions} from '../helpers/qoi-cli-cases.js';
import {qoiSizeCliCases,qoiSizeOptions} from '../helpers/qoi-cli-cases.js';
import {qoiFilterCliCases,qoiFilterChains} from '../helpers/qoi-cli-cases.js';
import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {qoiCliCases,qoiRawCliCases,qoiMixedCliCases,qoiTransferPatterns} from '../helpers/qoi-cli-cases.js';
import type {QoiCliCase} from '../helpers/qoi-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
pinnedReference();const arithmetic=referencePixelArithmetic();
async function compare(row:QoiCliCase){const chunks:Uint8Array[]=[];let commits=0,aborts=0;const api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:arithmetic}),budget:{maxResidentBytes:33554432,maxBufferBytes:1048576,maxCpuTimeMs:10000,maxPendingPackets:8},filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){return {async write(bytes){chunks.push(new Uint8Array(bytes));},async commit(){commits++;},async abort(){aborts++;chunks.length=0;}};}}}),native=qoiNativeCommand(row),actual=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(0);expect(Buffer.concat(chunks),row.name).toEqual(native.stdout);expect(commits).toBe(1);expect(aborts).toBe(0);}
for(const pixel of ['rgb24','rgba'] as const)for(const linear of [false,true]){
 for(const input of ['image2pipe','qoi_pipe'] as const)it.each(['rawvideo','copy','qoi'])(`matches 54 Native ${pixel} linear${linear} ${input} QOI CLI %s outputs`,async codec=>{const cases=qoiCliCases(pixel,linear,input,codec);expect(cases).toHaveLength(54);for(const row of cases)await compare(row);});
 it(`matches 54 Native raw ${pixel} linear${linear} QOI encoder CLI outputs`,async()=>{const cases=qoiRawCliCases(pixel,linear);expect(cases).toHaveLength(54);for(const row of cases)await compare(row);});
}

for(const flags of qoiTransferPatterns)it.each(['rawvideo','copy','qoi'])(`matches Native QOI mixed transfer ${flags.map(Number).join('')} CLI %s encoder context`,async codec=>{let count=0;for(const input of ['image2pipe','qoi_pipe'] as const)for(const row of qoiMixedCliCases(flags,codec,input)){await compare(row);count++;}expect(count).toBe(36);});

for(const pixel of ['rgb24','rgba'] as const)for(const linear of [false,true])it.each(['rawvideo','copy','qoi'])(`matches 54 Native automatically probed ${pixel} linear${linear} QOI %s outputs`,async codec=>{for(const row of qoiCliCases(pixel,linear,'qoi_pipe',codec))await compare({...row,name:'auto '+row.name,before:row.before.slice(2)});});

for(const filter of qoiFilterChains)it('matches 72 Native QOI filtered outputs '+filter,async()=>{const rows=qoiFilterCliCases(filter);expect(rows).toHaveLength(72);for(const row of rows)await compare(row);});

for(const options of qoiSizeOptions)it('matches Native QOI output sizing '+options.join(' '),async()=>{const rows=qoiSizeCliCases(options);expect(rows).toHaveLength(options.some(option=>option==='-vf')?72:96);for(const row of rows)await compare(row);});

for(const options of qoiInputRateOptions)it('matches 120 Native QOI input rate overrides '+options.join(' '),async()=>{const rows=qoiInputRateCliCases(options);expect(rows).toHaveLength(120);for(const row of rows)await compare(row);});

it('matches 11 Native invalid QOI input rate refusals without output publication',async()=>{for(const row of qoiInvalidInputRateCases()){let opens=0;const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:arithmetic}),filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){opens++;throw Error('output opened');}}}),actual=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect(native.status,row.name).toBe(234);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(native.status);expect(opens).toBe(0);}});

it('matches 36 Native QOI automatically probed unmatched invalid input rate options',async()=>{const rows=qoiIgnoredAutoRateCases();expect(rows).toHaveLength(36);for(const row of rows)await compare(row);});

for(const options of qoiOutputClockOptions)for(const pixel of ['rgb24','rgba'] as const)it('matches 90 Native QOI output clock '+pixel+' '+options.join(' '),async()=>{const rows=qoiOutputClockCliCases(options,pixel);expect(rows).toHaveLength(90);for(const row of rows)await compare(row);});
for(const options of [qoiOutputClockOptions[0],qoiOutputClockOptions[9]])for(const pixel of ['rgb24','rgba'] as const)it('matches 90 Native QOI forced-input output clock '+pixel+' '+options.join(' '),async()=>{for(const row of qoiOutputClockCliCases(options,pixel,true))await compare(row);});

it('matches 16 Native invalid QOI output clock refusals without output publication',async()=>{for(const row of qoiInvalidOutputClockCases()){let opens=0;const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:arithmetic}),filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){opens++;throw Error('output opened');}}}),actual=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect(native.status,row.name).toBe(234);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(native.status);expect(opens).toBe(0);}});

for(const mode of [false,true])it('matches 126 Native filtered and resized QOI output clock passthrough'+mode,async()=>{const rows=qoiFilteredOutputClockCases(mode);expect(rows).toHaveLength(126);for(const row of rows)await compare(row);});

for(const options of qoiTimeOptions)for(const pixel of ['rgb24','rgba'] as const)it('matches 90 Native QOI time selection '+pixel+' '+options.before.join(' ')+' / '+options.after.join(' '),async()=>{const rows=qoiTimeCliCases(options,pixel);expect(rows).toHaveLength(90);for(const row of rows)await compare(row);});

for(const flags of qoiTransferPatterns)for(const start of ['0.04','0.08'])it('matches 81 Native QOI mixed-transfer time selection '+flags.map(Number).join('')+' start'+start,async()=>{const rows=qoiMixedTimeCliCases(flags,start);expect(rows).toHaveLength(81);for(const row of rows)await compare(row);});

for(const filtered of [false,true])for(const pixel of ['rgb24','rgba'] as const)it('matches Native combined QOI time selection filtered'+filtered+' '+pixel,async()=>{const rows=qoiCombinedTimeCliCases(filtered,pixel);expect(rows).toHaveLength(filtered?63:90);for(const row of rows)await compare(row);});

it('matches 24 Native invalid QOI time refusals without output publication',async()=>{for(const row of qoiInvalidTimeCases()){let opens=0;const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:arithmetic}),filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){opens++;throw Error('output opened');}}}),actual=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect(native.status,row.name).toBe(234);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(native.status);expect(opens).toBe(0);}});

for(const start of qoiInputSeekStarts)for(const pixel of ['rgb24','rgba'] as const)it('matches 90 Native regular-file QOI input seek '+pixel+' start'+start,async()=>{const rows=qoiInputSeekCliCases(start,pixel);expect(rows).toHaveLength(90);for(const row of rows)await compare(row);});

for(const start of ['-0.04','0','0.04'])for(const pixel of ['rgb24','rgba'] as const)for(const inputFormat of ['qoi_pipe','image2pipe','auto'])it('matches 12 Native large regular-file QOI input seek '+inputFormat+' '+pixel+' start'+start,async()=>{const rows=qoiLargeInputSeekCases(start,pixel).filter(row=>(JSON.parse(row.name.slice(6)) as {base:{inputFormat:string}}).base.inputFormat===inputFormat);expect(rows).toHaveLength(12);for(const row of rows)await compare(row);});
for(const start of ['-0.4','0.04','0.5'])for(const pixel of ['rgb24','rgba'] as const)it('matches 90 Native combined regular-file QOI input seek '+pixel+' start'+start,async()=>{for(const row of qoiCombinedInputSeekCases(start,pixel))await compare(row);});
for(const flags of qoiTransferPatterns)for(const start of ['-0.04','0'])it('matches 81 Native mixed regular-file QOI input seek '+flags.map(Number).join('')+' start'+start,async()=>{const rows=qoiMixedInputSeekCases(flags,start);expect(rows).toHaveLength(81);for(const row of rows)await compare(row);});

it.each(['1/2','1','2','7/3','4','4.9','25','101','1000','2000'])('matches Native raw stream-info failed QOI seek at %s fps',async rate=>{await compare(qoiRawProbeSeekCase(rate));});

it('matches 12 Native invalid QOI input seek refusals without output publication',async()=>{for(const row of qoiInvalidInputSeekCases()){let opens=0;const native=qoiNativeCommand(row),api=new FFmpeg({backend:createMediaBackend({pixelArithmetic:arithmetic}),filesystem:{async openRead(){return {size:BigInt(row.bytes.length),async readAt(at,length){return row.bytes.subarray(Number(at),Number(at)+length);}};},async openWrite(){opens++;throw Error('output opened');}}}),actual=await api.exec([...row.before,'-i','/input',...row.after,'/output']);expect(native.status,row.name).toBe(234);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(native.status);expect(opens).toBe(0);}});

for(const flags of qoiTimestampOptions)for(const seek of [null,'-0.04','0','0.04'])for(const timed of [false,true])it('matches 90 Native QOI timestamp flags '+flags.join(' ')+' seek'+seek+' timed'+timed,async()=>{const rows=qoiTimestampCliCases(flags,seek,timed);expect(rows).toHaveLength(90);for(const row of rows)await compare(row);});

for(const flags of qoiTimestampOptions)it('matches 9 Native long-input QOI timestamp flags '+flags.join(' '),async()=>{const rows=qoiLongTimestampCases(flags);expect(rows).toHaveLength(9);for(const row of rows)await compare(row);});
