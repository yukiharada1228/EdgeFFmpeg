import {pbmDecodeRecoveryNames,pbmDecodeRecoveryCases,pbmDecodeTargets,pbmDecodeConversionCases} from '../helpers/pbm-decode-recovery-cases.js';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import type {PbmCliCase} from '../helpers/pbm-cli-cases.js';
import {pinnedReference} from '../helpers/reference-identity.js';
pinnedReference();const binary='.build/reference/ffmpeg';let mf:Miniflare;
interface Result {exitCode:number;data:number[]|null;diagnostics:{code:string;message:string}[];temporary:number;commits:number;aborts:number;readers:number;writers:number;maxWrite:number}
beforeAll(async()=>{const root=resolve('tests/workers'),bundle=await build({entryPoints:[root+'/pbm-cli-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const name of Object.keys(bundle.metafile!.inputs))expect(name.startsWith('.build/')||name.startsWith('node:')).toBe(false);for(const item of Object.values(bundle.metafile!.outputs))expect(item.imports).toEqual([]);mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:root+'/pbm-cli-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:root,compatibilityDate:'2026-11-18',r2Buckets:['MEDIA_BUCKET']}));await mf.ready;});
afterAll(async()=>{await mf?.dispose();});
async function call(row:PbmCliCase,mode?:string):Promise<Result>{const response=await mf.dispatchFetch('https://pbm-cli.test/',{method:'POST',body:JSON.stringify({...row,bytes:Array.from(row.bytes),arithmetic:process.arch==='arm64'?'aarch64':'x86_64',mode})});expect(response.status).toBe(200);return await response.json() as Result;}
async function compare(cases:PbmCliCase[],oracle=binary){for(const row of cases){const native=spawnSync(oracle,['-v','repeat+error',...row.before,'-i','pipe:0',...row.after,'pipe:1'],{input:row.bytes,timeout:5000,maxBuffer:2097152}),edge=await call(row);expect([0,69,183,234],row.name+String(native.stderr)).toContain(native.status);expect(edge.exitCode,row.name+JSON.stringify(edge.diagnostics)).toBe(native.status);expect(Buffer.from(edge.data??[]),row.name).toEqual(native.stdout);if(row.name.includes('limitnull'))expect(edge.diagnostics.filter(x=>x.code==='decode-error').length,row.name).toBe((String(native.stderr).match(/Error submitting packet to decoder/g)??[]).length);expect(edge.temporary).toBe(0);expect(edge.commits).toBe(native.stdout.length>0||native.status===0||native.status===69||native.status===183&&/PBM decode (?:V|VB|VBW|VBBW|VBBBW|GAPS|TAIL|TRUNC|LOST) /.test(row.name)?1:0);expect(edge.maxWrite).toBeLessThanOrEqual(4096);}return cases.length;}
it.each(pbmDecodeRecoveryNames)('matches Native PBM %s decode recovery output and status on R2',async name=>{expect(await compare(pbmDecodeRecoveryCases(name))).toBe(48);});

it.each(['cancel','write-failure','input-change','input-replace'])('publishes no recovered PBM decode after %s',async mode=>{const row=pbmDecodeRecoveryCases('VBW')[0]!,result=await call(row,mode);expect(result.exitCode).not.toBe(0);expect(result.data).toBeNull();expect(result.temporary).toBe(0);expect(result.commits).toBe(0);});

it.each(pbmDecodeTargets)('matches Native recovered PBM gaps through %s conversion on R2',async target=>{expect(await compare(pbmDecodeConversionCases(target))).toBe(12);});
