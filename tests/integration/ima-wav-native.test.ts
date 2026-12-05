import {beforeAll,afterAll,expect,it} from 'vitest';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';import {resolve,join} from 'node:path';import {tmpdir} from 'node:os';import {execFileSync,spawnSync} from 'node:child_process';import {createHash} from 'node:crypto';
import {build} from 'esbuild';import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {decodeImaWavBlock,encodePcm,ImaWavError} from '@edge-ffmpeg/avcodec';import {pinnedReference} from '../helpers/reference-identity.js';
const hash=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
interface Row {id:string;data:Buffer;channels:number;bits:2|3|4|5;align:number}
interface Native {code:number;got:number;samples:number;format:number;pcm:string}
const rows:Row[]=[];
for(const bits of [2,3,4,5] as const)for(const channels of [1,2])for(const index of [0,1,44,87,88])for(const pattern of [0,1,2,3,4,5])for(const groups of [0,1,3,17]){
 const group=[4,12,4,20][bits-2]!,size=channels*(4+groups*group),data=Buffer.alloc(size);
 for(let c=0;c<channels;c++){data.writeInt16LE([0,32767,-32768,12345,-12345,1][(pattern+c)%6]!,c*4);data[c*4+2]=c?88-index:index;data[c*4+3]=pattern*51;}
 let seed=(bits*97+channels*31+index*7+pattern+1)>>>0;for(let i=channels*4;i<size;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;data[i]=[0,255,17,136,i*37,seed>>>24][pattern]!&255;}
 rows.push({id:`b${bits}/ch${channels}/index${index}/pattern${pattern}/groups${groups}`,data,channels,bits,align:size});
}
for(const bits of [2,3,4,5] as const)for(const channels of [1,2])for(const tail of [1,3,7,11,19])for(const align of [0,channels*4,channels*4+5,512]){
 const data=Buffer.alloc(channels*4+43+tail,0x69);for(let c=0;c<channels;c++){data.writeInt16LE(c?-32768:32767,c*4);data[c*4+2]=88;data[c*4+3]=255;}
 rows.push({id:`b${bits}/ch${channels}/tail${tail}/align${align}`,data,channels,bits,align});
}
for(const bits of [2,3,4,5] as const)for(const channels of [1,2])for(const mode of ['empty','short','index89','index255']){
 const data=Buffer.alloc(mode==='empty'?0:mode==='short'?channels*4-1:channels*4+40);
 if(mode.startsWith('index'))data[(channels-1)*4+2]=mode==='index89'?89:255;
 rows.push({id:`invalid/b${bits}/ch${channels}/${mode}`,data,channels,bits,align:0});
}
const expected=new Map<string,Native>();let root:string,mf:Miniflare,identity:string,oracleIdentity:string;
beforeAll(async()=>{
 identity=pinnedReference().ffmpeg;execFileSync(process.execPath,['tools/differential-runner/build-oracle.mjs','ima-wav'],{timeout:30000,maxBuffer:1048576});
 const provenance=JSON.parse(readFileSync('.build/oracles/ima-wav/provenance.json','utf8'));expect(hash(readFileSync('.build/oracles/ima-wav/native'))).toBe(provenance.binarySha256);oracleIdentity=provenance.binarySha256;expect(provenance.reference.artifacts.ffmpeg).toBe(identity);expect(hash(readFileSync('tools/differential-runner/ima-wav/oracle.c'))).toBe(provenance.sourceSha256);
 root=mkdtempSync(join(tmpdir(),'edge-ima-wav-'));for(const row of rows){writeFileSync(join(root,'packet'),row.data);const run=spawnSync(resolve('.build/oracles/ima-wav/native'),[join(root,'packet'),String(row.channels),String(row.bits),String(row.align),'8000'],{encoding:'utf8',timeout:10000,maxBuffer:1048576});expect(run.error,row.id).toBeUndefined();expect(run.status,run.stderr).toBe(0);expected.set(row.id,JSON.parse(run.stdout) as Native);}
 const workerRoot=resolve('tests/workers'),bundle=await build({entryPoints:[workerRoot+'/ima-wav-fixture.ts'],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',metafile:true});for(const file of Object.keys(bundle.metafile!.inputs)){expect(file.startsWith('node:')).toBe(false);expect(file.startsWith('.build/')).toBe(false);}
 mf=new Miniflare(convertV4MiniflareOptions({modules:[{type:'ESModule',path:workerRoot+'/ima-wav-bundle.mjs',contents:bundle.outputFiles[0]!.text}],modulesRoot:workerRoot,compatibilityDate:'2026-11-18'}));await mf.ready;
},180000);
afterAll(async()=>{try{if(mf)await mf.dispose();}finally{if(root)rmSync(root,{recursive:true,force:true});}expect(pinnedReference().ffmpeg).toBe(identity);expect(hash(readFileSync('.build/oracles/ima-wav/native'))).toBe(oracleIdentity);});
for(const row of rows){
 it(`Node Native IMA WAV ${row.id}`,()=>{
  const native=expected.get(row.id)!,packet={data:row.data,streamIndex:0,pts:0n,dts:0n,duration:null,timeBase:{num:1n,den:8000n},flags:1};
  if(!native.got){expect(()=>decodeImaWavBlock(packet,{channels:row.channels,sampleRate:8000,bitsPerCode:row.bits,blockAlign:row.align},{maxFrameBytes:65536})).toThrow(ImaWavError);return;}
  const result=decodeImaWavBlock(packet,{channels:row.channels,sampleRate:8000,bitsPerCode:row.bits,blockAlign:row.align},{maxFrameBytes:65536});expect(native.format).toBe(6);expect(result.frame.sampleFormat).toBe('s16p');expect(result.frame.samples).toBe(native.samples);expect(result.bytesConsumed).toBe(native.code);expect(Buffer.from(encodePcm(result.frame,'pcm_s16le',{maxFrameBytes:65536}).data).toString('hex')).toBe(native.pcm);
 });
 it(`Worker Native IMA WAV ${row.id}`,async()=>{
  const native=expected.get(row.id)!,response=await mf.dispatchFetch('https://ima.test/',{method:'POST',body:JSON.stringify({data:row.data.toString('base64'),channels:row.channels,bits:row.bits,align:row.align})});expect(response.status).toBe(200);expect(await response.json()).toEqual(native.got?{samples:native.samples,format:'s16p',consumed:native.code,pcm:native.pcm}:{error:'invalid-data'});
 });
}
for(const bits of [2,3,4,5] as const)for(const channels of [1,2])it(`decoder matches pinned WAV CLI b${bits}/ch${channels}`,()=>{
 const row=rows.find(r=>r.bits===bits&&r.channels===channels&&r.id.endsWith('/index44/pattern4/groups3'))!,native=expected.get(row.id)!;
 const format=Buffer.alloc(20);format.writeUInt16LE(17,0);format.writeUInt16LE(channels,2);format.writeUInt32LE(8000,4);format.writeUInt32LE(Math.floor(8000*row.data.length/native.samples),8);format.writeUInt16LE(row.data.length,12);format.writeUInt16LE(bits,14);format.writeUInt16LE(2,16);format.writeUInt16LE(native.samples,18);
 const chunk=(id:string,data:Buffer)=>{const h=Buffer.alloc(8);h.write(id);h.writeUInt32LE(data.length,4);return Buffer.concat([h,data,...(data.length%2?[Buffer.alloc(1)]:[])]);};
 const fact=Buffer.alloc(4);fact.writeUInt32LE(native.samples);const body=Buffer.concat([Buffer.from('WAVE'),chunk('fmt ',format),chunk('fact',fact),chunk('data',row.data)]),header=Buffer.alloc(8);header.write('RIFF');header.writeUInt32LE(body.length,4);
 writeFileSync(join(root,'in.wav'),Buffer.concat([header,body]));const run=spawnSync(resolve('.build/reference/ffmpeg'),['-v','error','-y','-i',join(root,'in.wav'),'-c:a','pcm_s16le','-f','s16le',join(root,'out.raw')],{encoding:'utf8',timeout:10000,maxBuffer:1048576});expect(run.status,run.stderr).toBe(0);
 const decoded=decodeImaWavBlock({data:row.data,streamIndex:0,pts:0n,dts:0n,duration:null,timeBase:{num:1n,den:8000n},flags:1},{channels,sampleRate:8000,bitsPerCode:bits,blockAlign:row.align},{maxFrameBytes:65536});const output=Buffer.from(encodePcm(decoded.frame,'pcm_s16le',{maxFrameBytes:65536}).data);expect(output).toEqual(readFileSync(join(root,'out.raw')));expect(output.toString('hex')).toBe(native.pcm);
});
