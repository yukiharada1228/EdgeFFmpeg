// Independent PNG/ICC input generation; Native supplies all expected behavior.
import {deflateSync,deflateRawSync,gzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {pngCase,pngChunk,pngFormats} from '../../../tests/helpers/png-cases.ts';
export const payload=size=>Uint8Array.from({length:size},(_,i)=>(Math.imul(i+1,37)+(i>>>3)*53)&255);
export function iccp(data,name=Buffer.from('profile'),method=0,compressed=deflateSync(data)){return pngChunk('iCCP',Buffer.concat([name,Buffer.of(0,method),compressed]));}
const source=(type=2,depth=8)=>pngCase(3,5,depth,type,0,4,false,65536).data;
export function annotate(before,after=[],type=2,depth=8){const png=source(type,depth);return Buffer.concat([png.subarray(0,33),...before,png.subarray(33,png.length-12),...after,png.subarray(png.length-12)]);}
const word=n=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(n);return bytes;},linear=pngChunk('gAMA',word(100000)),srgb=pngChunk('sRGB',Buffer.of(2)),cicp=pngChunk('cICP',Buffer.of(9,17,0,0)),profile=iccp(payload(127));
export const rows=[];
const add=(name,before=[],after=[],extra={})=>rows.push({id:createHash('sha256').update(name).digest('hex').slice(0,16),name,bytes:annotate(before,after),threads:1,before:[],after:[],...extra});
for(const size of [0,1,3,127,128,129,255,256,4095,4096,4097,32768,65536,1048576])for(const level of [-1,0,1,6,9])add(`size${size}/level${level}`,[iccp(payload(size))],[],{after:['-compression_level',String(level)]});
for(const size of [0,1,78,79,80,81])add('name-length'+size,[iccp(payload(3),Buffer.alloc(size,65))]);
for(const name of [Buffer.of(1,9,32,127,128,255),Buffer.from('two words'),Buffer.from('nul\0tail'),Buffer.from('日本語')])add('name-bytes'+name.toString('hex'),[iccp(payload(3),name)]);
for(const size of [0,1,2,3,4])add('short-body'+size,[pngChunk('iCCP',new Uint8Array(size))]);
for(const method of [1,2,255])add('method'+method,[iccp(payload(3),Buffer.from('profile'),method)]);
const compressed=deflateSync(payload(256));for(const end of [...new Set([0,1,2,3,4,5,8,12,compressed.length-5,compressed.length-4,compressed.length-2,compressed.length-1,compressed.length])])add('truncated'+end,[iccp(payload(256),Buffer.from('profile'),0,compressed.subarray(0,end))]);
for(const [name,bytes]of [['trailing',Buffer.concat([compressed,Buffer.of(1,2,3)])],['member',Buffer.concat([compressed,deflateSync(payload(3))])],['raw',deflateRawSync(payload(256))],['gzip',gzipSync(payload(256))],['checksum',Uint8Array.from(compressed,(value,i)=>i===compressed.length-1?value^1:value)]])add('stream-'+name,[iccp(payload(256),Buffer.from('profile'),0,bytes)]);
for(const [name,tags]of [['icc-srgb-gamma',[profile,srgb,linear]],['srgb-icc-gamma',[srgb,profile,linear]],['gamma-icc-srgb',[linear,profile,srgb]],['icc-cicp',[profile,cicp]],['cicp-icc',[cicp,profile]],['empty-srgb-gamma',[iccp(payload(0)),srgb,linear]],['icc-duplicate',[profile,iccp(payload(3),Buffer.from('second'))]],['icc-empty',[profile,iccp(payload(0))]],['empty-icc',[iccp(payload(0)),profile]],['no-input-icc',[]]])add(name,tags);
for(const [name,before,after]of [['late',[],[profile]],['gamma-late',[linear],[profile]],['early-late',[profile],[iccp(payload(3))]],['early-late-gamma',[profile],[linear]],['late-srgb',[srgb],[profile]]])add(name,before,after);
for(const [type,depth]of pngFormats)for(const level of [0,6,9])add(`wire${type}/${depth}/level${level}`,[],[],{bytes:annotate([profile],[],type,depth),after:['-compression_level',String(level)]});
for(const [name,before,after]of [['first',i=>i===0?[profile]:[],()=>[]],['rotating',i=>i%3===0?[profile]:i%3===1?[linear]:[srgb],()=>[]],['late',()=>[],i=>i===0?[profile]:[]]])for(const threads of [1,2,3,8,16])add('sequence-'+name+'/t'+threads,[],[],{threads,bytes:Buffer.concat(Array.from({length:35},(_,i)=>annotate(before(i),after(i))))});
if(new Set(rows.map(row=>row.id)).size!==rows.length)throw Error('Duplicate ICC case identifiers');
