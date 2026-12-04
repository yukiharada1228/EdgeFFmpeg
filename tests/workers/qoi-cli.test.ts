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
import {it,expect,beforeAll,afterAll} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {spawnSync} from 'node:child_process';
import {qoiCliCases,qoiRawCliCases,qoiMixedCliCases,qoiTransferPatterns,qoiColorCliCases,qoiDecodeColorCliCases,qoiColorInputFormats} from '../helpers/qoi-cli-cases.js';
import type {QoiCliCase} from '../helpers/qoi-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
pinnedReference();const arithmetic=referencePixelArithmetic();let mf:Miniflare;
interface Result {exitCode:number;diagnostics:unknown;data:number[]|null;commits:number;aborts:number;writes:number;maxWrite:number;temporary:number;replaced:boolean;fenceReads:number}
beforeAll(async()=>{const bundle=await build({entryPoints:['tests/workers/qoi-cli-fixture.ts'],tsconfig:'tsconfig.workers.json',bundle:true,write:false,platform:'browser',format:'esm',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const output of Object.values(bundle.metafile!.outputs))expect(output.imports).toHaveLength(0);mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-11-19',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:QoiCliCase,mode?:string):Promise<Result>{const response=await mf.dispatchFetch('https://qoi-cli.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic,mode})});expect(response.status).toBe(200);return await response.json() as Result;}
async function compare(row:QoiCliCase){const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),actual=await call(row);expect(native.status,row.name+String(native.stderr)).toBe(0);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(0);expect(Buffer.from(actual.data??[]),row.name).toEqual(native.stdout);expect(actual.commits).toBe(1);expect(actual.aborts).toBe(0);expect(actual.temporary).toBe(0);expect(actual.maxWrite).toBeLessThanOrEqual(4096);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);}
for(const pixel of ['rgb24','rgba'] as const)for(const linear of [false,true])for(const rate of ['25','30000/1001','1+2']){
 for(const input of ['image2pipe','qoi_pipe'] as const)it.each(['rawvideo','copy','qoi'])(`matches 18 Native ${pixel} linear${linear} ${input} ${rate}fps QOI CLI %s outputs through R2`,async codec=>{const cases=qoiCliCases(pixel,linear,input,codec).filter(c=>c.before.at(-1)===rate);expect(cases).toHaveLength(18);for(const row of cases)await compare(row);});
 it(`matches 18 Native raw ${pixel} linear${linear} ${rate}fps QOI encoder CLI outputs through R2`,async()=>{const cases=qoiRawCliCases(pixel,linear).filter(c=>c.before[c.before.indexOf('-framerate')+1]===rate);expect(cases).toHaveLength(18);for(const row of cases)await compare(row);});
}
function faultCase(rows:QoiCliCase[],limit:0|1):QoiCliCase{const selected=rows.find(c=>c.name.includes('25 framecrc frames'+(limit===1?2:0)+' bitexactfalse'));if(!selected)throw Error('Missing QOI fault route');const after=[...selected.after];after[after.indexOf('-frames:v')+1]=String(limit);return {...selected,name:selected.name.replace('frames2','frames1'),after};}
const routes=[...['rawvideo','copy','qoi'].flatMap(codec=>([0,1] as const).map(limit=>faultCase(qoiCliCases('rgba',false,'image2pipe',codec),limit))),...([0,1] as const).map(limit=>faultCase(qoiRawCliCases('rgba',false),limit))];
for(const row of routes)for(const mode of ['late-change','late-replace','fence-failure','fence-short','fence-cancel','write-failure','cancel'])it('rejects '+row.name+' publication after '+mode+' on R2',async()=>{const actual=await call(row,mode);expect(actual.exitCode,JSON.stringify(actual.diagnostics)).not.toBe(0);expect(actual.data).toBeNull();expect(actual.commits).toBe(0);expect(actual.aborts).toBe(1);expect(actual.temporary).toBe(0);if(mode.startsWith('late-'))expect(actual.replaced).toBe(true);if(mode.startsWith('fence-'))expect(actual.fenceReads).toBe(1);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);});

for(const scalar of [false,true]){
 it.each(qoiColorInputFormats)(`matches Native QOI raw %s encoder negotiation scalar${scalar} through R2`,async pixel=>{const cases=qoiColorCliCases(pixel,scalar);expect(cases).toHaveLength(pixel==='pal8'?20:10);for(const row of cases)await compare(row);});
 it.each(['rgb24','rgba'] as const)(`matches Native decoded QOI %s output conversion scalar${scalar} through R2`,async pixel=>{const cases=qoiDecodeColorCliCases(pixel,scalar);expect(cases).toHaveLength(28);for(const row of cases)await compare(row);});
}

for(const flags of qoiTransferPatterns)for(const input of ['image2pipe','qoi_pipe'] as const)it.each(['rawvideo','copy','qoi'])(`matches Native QOI mixed transfer ${flags.map(Number).join('')} ${input} CLI %s encoder context through R2`,async codec=>{const cases=qoiMixedCliCases(flags,codec,input);expect(cases).toHaveLength(18);for(const row of cases)await compare(row);});

for(const pixel of ['rgb24','rgba'] as const)for(const linear of [false,true])for(const rate of ['25','30000/1001','1+2'])it.each(['rawvideo','copy','qoi'])(`matches 18 Native automatically probed ${pixel} linear${linear} ${rate} QOI %s outputs through R2`,async codec=>{for(const row of qoiCliCases(pixel,linear,'qoi_pipe',codec).filter(c=>c.before.at(-1)===rate))await compare({...row,name:'auto '+row.name,before:row.before.slice(2)});});

for(const filter of qoiFilterChains)it('matches 72 Native QOI filtered outputs '+filter,async()=>{const rows=qoiFilterCliCases(filter);expect(rows).toHaveLength(72);for(const row of rows)await compare(row);});

for(const codec of ['rawvideo','qoi'])for(const limit of [0,1] as const)for(const mode of ['late-change','late-replace','fence-failure','fence-short','fence-cancel','write-failure','cancel'])it(`rejects filtered QOI ${codec} frames${limit} publication after ${mode} on R2`,async()=>{const row=faultCase(qoiCliCases('rgba',true,'qoi_pipe',codec),limit),actual=await call({...row,after:['-vf','scale=7:9,format=rgba,hflip',...row.after]},mode);expect(actual.exitCode,JSON.stringify(actual.diagnostics)).not.toBe(0);expect(actual.data).toBeNull();expect(actual.commits).toBe(0);expect(actual.aborts).toBe(1);expect(actual.temporary).toBe(0);if(mode.startsWith('late-'))expect(actual.replaced).toBe(true);if(mode.startsWith('fence-'))expect(actual.fenceReads).toBe(1);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);});

for(const options of qoiSizeOptions)it('matches Native QOI output sizing '+options.join(' '),async()=>{const rows=qoiSizeCliCases(options);expect(rows).toHaveLength(options.some(option=>option==='-vf')?72:96);for(const row of rows)await compare(row);});

for(const codec of ['rawvideo','qoi'])for(const limit of [0,1] as const)for(const mode of ['late-change','late-replace','fence-failure','fence-short','fence-cancel','write-failure','cancel'])it(`rejects resized QOI ${codec} frames${limit} publication after ${mode} on R2`,async()=>{const row=faultCase(qoiCliCases('rgba',true,'qoi_pipe',codec),limit),actual=await call({...row,after:['-s:v:0','7x9',...row.after]},mode);expect(actual.exitCode,JSON.stringify(actual.diagnostics)).not.toBe(0);expect(actual.data).toBeNull();expect(actual.commits).toBe(0);expect(actual.aborts).toBe(1);expect(actual.temporary).toBe(0);if(mode.startsWith('late-'))expect(actual.replaced).toBe(true);if(mode.startsWith('fence-'))expect(actual.fenceReads).toBe(1);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);});

for(const options of qoiInputRateOptions)it('matches 120 Native QOI input rate overrides '+options.join(' '),async()=>{const rows=qoiInputRateCliCases(options);expect(rows).toHaveLength(120);for(const row of rows)await compare(row);});

it('matches 11 Native invalid QOI input rate refusals without R2 publication',async()=>{for(const row of qoiInvalidInputRateCases()){const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),actual=await call(row);expect(native.status,row.name).toBe(234);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(native.status);expect(actual.data).toBeNull();expect(actual.commits).toBe(0);expect(actual.aborts).toBe(0);expect(actual.temporary).toBe(0);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);}});

it('matches 36 Native QOI automatically probed unmatched invalid input rate options',async()=>{const rows=qoiIgnoredAutoRateCases();expect(rows).toHaveLength(36);for(const row of rows)await compare(row);});

for(const options of qoiOutputClockOptions)for(const pixel of ['rgb24','rgba'] as const)it('matches 90 Native QOI output clock '+pixel+' '+options.join(' '),async()=>{const rows=qoiOutputClockCliCases(options,pixel);expect(rows).toHaveLength(90);for(const row of rows)await compare(row);});
for(const options of [qoiOutputClockOptions[0],qoiOutputClockOptions[9]])for(const pixel of ['rgb24','rgba'] as const)it('matches 90 Native QOI forced-input output clock '+pixel+' '+options.join(' '),async()=>{for(const row of qoiOutputClockCliCases(options,pixel,true))await compare(row);});

it('matches 16 Native invalid QOI output clock refusals without R2 publication',async()=>{for(const row of qoiInvalidOutputClockCases()){const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),actual=await call(row);expect(native.status,row.name).toBe(234);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(native.status);expect(actual.data).toBeNull();expect(actual.commits).toBe(0);expect(actual.aborts).toBe(0);expect(actual.temporary).toBe(0);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);}});

for(const mode of [false,true])it('matches 126 Native filtered and resized QOI output clock passthrough'+mode,async()=>{const rows=qoiFilteredOutputClockCases(mode);expect(rows).toHaveLength(126);for(const row of rows)await compare(row);});

for(const codec of ['rawvideo','qoi'])for(const limit of [0,1] as const)for(const mode of ['late-change','late-replace','fence-failure','fence-short','fence-cancel','write-failure','cancel'])it(`rejects synchronized QOI ${codec} frames${limit} publication after ${mode} on R2`,async()=>{const row=faultCase(qoiCliCases('rgba',true,'qoi_pipe',codec),limit),actual=await call({...row,after:['-r','50','-enc_time_base','1/100',...row.after]},mode);expect(actual.exitCode,JSON.stringify(actual.diagnostics)).not.toBe(0);expect(actual.data).toBeNull();expect(actual.commits).toBe(0);expect(actual.aborts).toBe(1);expect(actual.temporary).toBe(0);if(mode.startsWith('late-'))expect(actual.replaced).toBe(true);if(mode.startsWith('fence-'))expect(actual.fenceReads).toBe(1);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);});

for(const options of qoiTimeOptions)for(const pixel of ['rgb24','rgba'] as const)it('matches 90 Native QOI time selection '+pixel+' '+options.before.join(' ')+' / '+options.after.join(' '),async()=>{const rows=qoiTimeCliCases(options,pixel);expect(rows).toHaveLength(90);for(const row of rows)await compare(row);});

for(const flags of qoiTransferPatterns)for(const start of ['0.04','0.08'])it('matches 81 Native QOI mixed-transfer time selection '+flags.map(Number).join('')+' start'+start,async()=>{const rows=qoiMixedTimeCliCases(flags,start);expect(rows).toHaveLength(81);for(const row of rows)await compare(row);});

for(const filtered of [false,true])for(const pixel of ['rgb24','rgba'] as const)it('matches Native combined QOI time selection filtered'+filtered+' '+pixel,async()=>{const rows=qoiCombinedTimeCliCases(filtered,pixel);expect(rows).toHaveLength(filtered?63:90);for(const row of rows)await compare(row);});

it('matches 24 Native invalid QOI time refusals without R2 publication',async()=>{for(const row of qoiInvalidTimeCases()){const native=spawnSync('.build/reference/ffmpeg',['-v','error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),actual=await call(row);expect(native.status,row.name).toBe(234);expect(actual.exitCode,row.name+JSON.stringify(actual.diagnostics)).toBe(native.status);expect(actual.data).toBeNull();expect(actual.commits).toBe(0);expect(actual.aborts).toBe(0);expect(actual.temporary).toBe(0);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);}});

for(const codec of ['rawvideo','qoi','copy'])for(const limit of [0,1] as const)for(const mode of ['late-change','late-replace','fence-failure','fence-short','fence-cancel','write-failure','cancel'])it(`rejects time-selected QOI ${codec} frames${limit} publication after ${mode} on R2`,async()=>{const row=faultCase(qoiCliCases('rgba',true,'qoi_pipe',codec),limit),actual=await call({...row,after:['-ss','0.04','-t','0.06','-r','50',...row.after]},mode);expect(actual.exitCode,JSON.stringify(actual.diagnostics)).not.toBe(0);expect(actual.data).toBeNull();expect(actual.commits).toBe(0);expect(actual.aborts).toBe(1);expect(actual.temporary).toBe(0);if(mode.startsWith('late-'))expect(actual.replaced).toBe(true);if(mode.startsWith('fence-'))expect(actual.fenceReads).toBe(1);expect((await (await mf.getR2Bucket('MEDIA_BUCKET')).list()).objects).toHaveLength(0);});
