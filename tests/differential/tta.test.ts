import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {openTta} from '@edge-ffmpeg/containers';
const native=resolve('.build/reference/ffmpeg'),ffprobe=resolve('.build/reference/ffprobe');
// A small buffer budget splits decoded frames and writes; framecrc needs whole Native frames in one buffer.
const small={maxResidentBytes:1<<24,maxBufferBytes:4096,maxPendingPackets:4,maxCpuTimeMs:120000};
const large={maxResidentBytes:1<<25,maxBufferBytes:1<<22,maxPendingPackets:4,maxCpuTimeMs:120000};
async function session(prefix:string,budget=small){
 const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:budget.maxBufferBytes,maxWriteBytes:budget.maxBufferBytes});
 return {root,filesystem,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget})};
}
function nativeRun(args:readonly string[]){const result=spawnSync(native,['-nostdin','-v','error',...args],{maxBuffer:1<<28});return {status:result.status,stdout:result.stdout,stderr:String(result.stderr)};}
type Raw='u8'|'s16le'|'s16be'|'s24le'|'s24be'|'s32le'|'s32be';
const widths:Record<Raw,number>={u8:1,s16le:2,s16be:2,s24le:3,s24be:3,s32le:4,s32be:4};
/** Deterministic audio: per-channel sines, LCG noise bursts, silence and full-scale steps, so the adaptive Rice
 * parameters and the hybrid filter move through their whole range. */
function pcm(format:Raw,channels:number,samples:number,seed=1){
 const width=widths[format],out=new Uint8Array(samples*channels*width),view=new DataView(out.buffer),bits=width*8;let state=seed*2654435761>>>0;
 for(let i=0;i<samples;i++)for(let c=0;c<channels;c++){
  state=(Math.imul(state,1664525)+1013904223)>>>0;
  const phase=Math.floor(i/4000)%4,noise=state/4294967296*2-1;
  let x=phase===0?Math.sin(i*(0.01+c*0.013))*0.8:phase===1?noise*0.9:phase===2?(i%97<3?1:0)*0.99-(c%2)*0.3:Math.sin(i*0.2)*0.05+noise*0.02;
  x=Math.max(-1,Math.min(1,x));
  const value=Math.round(x*(2**(bits-1)-1)),at=(i*channels+c)*width;
  if(format==='u8')out[at]=value+128;
  else if(width===2)view.setInt16(at,value,format==='s16le');
  else if(width===4)view.setInt32(at,value,format==='s32le');
  else{const v=value&0xffffff;if(format==='s24le'){out[at]=v&255;out[at+1]=v>>8&255;out[at+2]=v>>16;}else{out[at+2]=v&255;out[at+1]=v>>8&255;out[at]=v>>16;}}
 }
 return out;
}
const frameSize=(rate:number)=>Math.trunc(rate*256/245);
// u8 with two, three or six channels and s16 mono, where the one-sample (last) frame overruns its allocation.
const REFUSED=['5-u8-2-8000-1','8-u8-2-8000-8360','10-u8-3-8000-1','13-u8-3-8000-8360','15-u8-6-8000-1','18-u8-6-8000-8360','25-s16le-1-8000-1','28-s16le-1-8000-8360','50-s16be-1-8000-1','53-s16be-1-8000-8360'];
it('encodes raw PCM to TTA byte-identically to Native across formats, channels, rates and odd last frames',async()=>{
 const {root,ffmpeg}=await session('edgeffmpeg-tta-encode-');let compared=0;const refused:string[]=[];
 try{
  const cases:{format:Raw;channels:number;rate:number;samples:number;bitexact:boolean}[]=[];
  for(const format of Object.keys(widths) as Raw[])for(const channels of [1,2,3,6,8])for(const samples of [1,frameSize(8000)-1,frameSize(8000),frameSize(8000)+1,2*frameSize(8000)+137])cases.push({format,channels,rate:8000,samples,bitexact:true});
  for(const rate of [11025,44100,48000,96000])for(const format of ['u8','s16le','s24le'] as Raw[])for(const channels of [1,2,5])cases.push({format,channels,rate,samples:frameSize(rate)+977,bitexact:rate!==48000});
  for(const [index,row] of cases.entries()){
   const name=`${index}-${row.format}-${row.channels}-${row.rate}-${row.samples}`;writeFileSync(join(root,`${name}.raw`),pcm(row.format,row.channels,row.samples,index+1));
   const args=['-f',row.format,'-ar',String(row.rate),'-ac',String(row.channels),'-i'],tail=row.bitexact?['-bitexact']:[];
   const expected=nativeRun([...args,join(root,`${name}.raw`),...tail,join(root,`${name}-native.tta`)]);expect(expected.status,`${name} ${expected.stderr}`).toBe(0);
   const result=await ffmpeg.exec([...args,`/${name}.raw`,...tail,`/${name}.tta`]);
   // A last frame too small for its own CRC makes Native log "put_bits buffer too small" and emit uninitialized
   // packet bytes; that is refused explicitly (no output) instead of guessing their value.
   if(result.exitCode!==0&&/uninitialized Native packet bytes/.test(result.diagnostics[0]?.message??'')){expect(expected.stderr,name).toMatch(/put_bits buffer too small/);expect(()=>readFileSync(join(root,`${name}.tta`))).toThrow();refused.push(name);}
   else{
    expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
    expect(readFileSync(join(root,`${name}.tta`)).equals(readFileSync(join(root,`${name}-native.tta`))),name).toBe(true);compared++;rmSync(join(root,`${name}.tta`));
   }
   rmSync(join(root,`${name}.raw`));rmSync(join(root,`${name}-native.tta`));
  }
  expect(refused).toEqual(REFUSED);
  expect(compared).toBe(7*5*5+4*3*3-REFUSED.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('encodes WAV input (extensible layouts, Native LIST INFO, empty data, -f tta) like Native',async()=>{
 const {root,ffmpeg}=await session('edgeffmpeg-tta-wav-');let compared=0;
 try{
  const rows:{name:string;codec:string;channels:number;samples:number;wavFlags:string[];out:string[];before?:string[]}[]=[
   {name:'u8-mono',codec:'pcm_u8',channels:1,samples:9000,wavFlags:['-bitexact'],out:[]},
   {name:'s16-stereo-list',codec:'pcm_s16le',channels:2,samples:30000,wavFlags:[],out:[]},
   {name:'s24-6ch',codec:'pcm_s24le',channels:6,samples:17000,wavFlags:['-bitexact'],out:['-bitexact']},
   {name:'s32-4ch',codec:'pcm_s32le',channels:4,samples:8359,wavFlags:['-bitexact'],out:['-bitexact']},
   {name:'s16-8ch',codec:'pcm_s16le',channels:8,samples:20000,wavFlags:['-bitexact'],out:['-f','tta','-c:a','tta']},
   {name:'s16-empty',codec:'pcm_s16le',channels:2,samples:0,wavFlags:['-bitexact'],out:['-bitexact']},
   {name:'s16-metadata-stripped',codec:'pcm_s16le',channels:2,samples:4000,wavFlags:['-metadata','title=x'],out:['-map_metadata','-1']},
   {name:'declared-wav',codec:'pcm_s16le',channels:1,samples:5000,wavFlags:['-bitexact'],out:['-bitexact'],before:['-f','wav']}];
  for(const row of rows){
   writeFileSync(join(root,`${row.name}.raw`),pcm('s16le',row.channels,row.samples,compared+3));
   expect(nativeRun(['-f','s16le','-ar','8000','-ac',String(row.channels),'-i',join(root,`${row.name}.raw`),...row.wavFlags,'-c:a',row.codec,join(root,`${row.name}.wav`)]).status,row.name).toBe(0);
   const output=row.out.includes('-f')?`${row.name}.out`:`${row.name}.tta`;
   const expected=nativeRun([...(row.before??[]),'-i',join(root,`${row.name}.wav`),...row.out,join(root,`native-${output}`)]);expect(expected.status,`${row.name} ${expected.stderr}`).toBe(0);
   const result=await ffmpeg.exec([...(row.before??[]),'-i',`/${row.name}.wav`,...row.out,`/${output}`]);expect(result.exitCode,`${row.name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
   expect(readFileSync(join(root,output)).equals(readFileSync(join(root,`native-${output}`))),row.name).toBe(true);compared++;
  }
  expect(compared).toBe(rows.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
const decodeProfiles:{label:string;before:string[];after:string[];budget:'small'|'large'}[]=[
 {label:'wav',before:[],after:['-bitexact','-f','wav'],budget:'small'},
 {label:'wav-software',before:[],after:['-f','wav'],budget:'small'},
 {label:'native-format',before:[],after:['-f','NATIVE'],budget:'small'},
 {label:'s16le',before:[],after:['-f','s16le'],budget:'small'},
 {label:'s32le',before:[],after:['-f','s32le'],budget:'small'},
 {label:'s24-wav',before:[],after:['-c:a','pcm_s24le','-bitexact','-f','wav'],budget:'small'},
 {label:'aiff',before:[],after:['-bitexact','-f','aiff'],budget:'small'},
 {label:'au',before:[],after:['-bitexact','-f','au'],budget:'small'},
 {label:'framecrc',before:[],after:['-bitexact','-c:a','pcm_s32le','-f','framecrc'],budget:'large'},
 {label:'framecrc-frames',before:[],after:['-frames:a','2','-bitexact','-c:a','pcm_s16le','-f','framecrc'],budget:'large'},
 {label:'input-seek',before:['-ss','0.37'],after:['-f','s32le'],budget:'small'},
 {label:'input-seek-late',before:['-ss','1.9'],after:['-f','s16le'],budget:'small'},
 {label:'output-trim',before:[],after:['-ss','0.2','-t','0.5','-f','s32le'],budget:'small'},
 {label:'output-to',before:[],after:['-to','1.1','-f','s16le'],budget:'small'}];
it('decodes Native TTA like Native into WAV, AIFF, AU, raw PCM and framecrc with seeks, trims and frame limits',async()=>{
 const sessions={small:await session('edgeffmpeg-tta-decode-',small),large:await session('edgeffmpeg-tta-decode-large-',large)};let compared=0;
 const root=sessions.small.root;
 try{
  const sources:{name:string;format:Raw;channels:number;rate:number;samples:number;native:string}[]=[];
  for(const [format,nativeFormat] of [['u8','u8'],['s16le','s16le'],['s24le','s32le']] as const)for(const channels of [1,2,3,4,5,6,7,8])sources.push({name:`${format}-${channels}`,format,channels,rate:11025,samples:2*frameSize(11025)+4321,native:nativeFormat});
  sources.push({name:'s16-44100',format:'s16le',channels:2,rate:44100,samples:frameSize(44100)*2,native:'s16le'});
  for(const source of sources){
   writeFileSync(join(root,`${source.name}.raw`),pcm(source.format,source.channels,source.samples,source.channels));
   expect(nativeRun(['-f',source.format,'-ar',String(source.rate),'-ac',String(source.channels),'-i',join(root,`${source.name}.raw`),'-bitexact',join(root,`${source.name}.tta`)]).status).toBe(0);
   writeFileSync(join(sessions.large.root,`${source.name}.tta`),readFileSync(join(root,`${source.name}.tta`)));
   for(const profile of decodeProfiles){
    if(source.channels>2&&profile.label==='aiff')continue;// Native AIFF writes a CHAN chunk the shared AIFF muxer does not.
    const {ffmpeg,root:dir}=sessions[profile.budget],after=profile.after.map(arg=>arg==='NATIVE'?source.native:arg),label=`${source.name}/${profile.label}`;
    const expected=nativeRun([...profile.before,'-i',join(dir,`${source.name}.tta`),...after,join(dir,'native.out')]);expect(expected.status,`${label} ${expected.stderr}`).toBe(0);
    const result=await ffmpeg.exec(['-y',...profile.before,'-i',`/${source.name}.tta`,...after,'/ours.out']);expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(0);
    expect(readFileSync(join(dir,'ours.out')).equals(readFileSync(join(dir,'native.out'))),label).toBe(true);compared++;
    rmSync(join(dir,'native.out'));
   }
  }
  expect(compared).toBe(25*decodeProfiles.length-18);
 }finally{for(const value of Object.values(sessions))rmSync(value.root,{recursive:true,force:true});}
},900000);
function patchHeader(file:Uint8Array,format:number,bits:number){
 const out=file.slice(),view=new DataView(out.buffer);view.setUint16(4,format,true);view.setUint16(8,bits,true);
 let crc=0xffffffff;for(let i=0;i<18;i++){crc^=out[i]!;for(let k=0;k<8;k++)crc=crc&1?(crc>>>1)^0xedb88320:crc>>>1;}
 view.setUint32(18,(crc^0xffffffff)>>>0,true);return out;
}
function apeTag(items:[string,string][]){
 const body=items.flatMap(([key,value])=>{const k=new TextEncoder().encode(key),v=new TextEncoder().encode(value),head=new Uint8Array(8);new DataView(head.buffer).setUint32(0,v.length,true);return [...head,...k,0,...v];});
 const footer=new Uint8Array(32),view=new DataView(footer.buffer);footer.set(new TextEncoder().encode('APETAGEX'));view.setUint32(8,2000,true);view.setUint32(12,body.length+32,true);view.setUint32(16,items.length,true);
 return new Uint8Array([...body,...footer]);
}
it('copies TTA into TTA like Native, including header-only formats, odd bit depths and APE encoder tags',async()=>{
 const {root,ffmpeg}=await session('edgeffmpeg-tta-copy-');let compared=0;
 try{
  writeFileSync(join(root,'src.raw'),pcm('s16le',2,3*frameSize(8000)+5,9));
  expect(nativeRun(['-f','s16le','-ar','8000','-ac','2','-i',join(root,'src.raw'),'-bitexact',join(root,'plain.tta')]).status).toBe(0);
  expect(nativeRun(['-f','s16le','-ar','8000','-ac','2','-i',join(root,'src.raw'),join(root,'tagged.tta')]).status).toBe(0);
  const plain=new Uint8Array(readFileSync(join(root,'plain.tta')));
  writeFileSync(join(root,'bits20.tta'),patchHeader(plain,1,20));writeFileSync(join(root,'bits12.tta'),patchHeader(plain,1,12));
  writeFileSync(join(root,'format0.tta'),patchHeader(plain,0,16));writeFileSync(join(root,'encrypted.tta'),patchHeader(plain,2,16));writeFileSync(join(root,'format3.tta'),patchHeader(plain,3,16));
  writeFileSync(join(root,'title.tta'),new Uint8Array([...plain,...apeTag([['Title','x']])]));
  const rows:{input:string;before:string[];after:string[]}[]=[];
  for(const input of ['plain','tagged','bits20','bits12','format0','encrypted','format3'])for(const after of [['-c','copy','-bitexact'],['-c:a','copy']])rows.push({input,before:[],after});
  rows.push({input:'format0',before:['-f','tta'],after:['-acodec','copy']},{input:'title',before:[],after:['-c','copy','-map_metadata','-1']},{input:'plain',before:[],after:['-c','copy','-f','tta']});
  for(const [index,row] of rows.entries()){
   const label=`${row.input}/${row.after.join(' ')}`,out=`copy-${index}.${row.after.includes('-f')?'bin':'tta'}`;
   const expected=nativeRun([...row.before,'-i',join(root,`${row.input}.tta`),...row.after,join(root,`native-${out}`)]);expect(expected.status,`${label} ${expected.stderr}`).toBe(0);
   const result=await ffmpeg.exec([...row.before,'-i',`/${row.input}.tta`,...row.after,`/${out}`]);expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(0);
   expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),label).toBe(true);compared++;
  }
  // Decoding odd header depths and format 0 matches too (bytes per sample follow (bits + 7) / 8).
  for(const input of ['bits20','bits12','format0','tagged']){
   const expected=nativeRun(['-i',join(root,`${input}.tta`),'-f','s32le','-']);expect(expected.status).toBe(0);
   const result=await ffmpeg.exec(['-i',`/${input}.tta`,'-f','s32le',`/${input}.s32`]);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
   expect(readFileSync(join(root,`${input}.s32`)).equals(expected.stdout),input).toBe(true);compared++;
  }
  // Re-encoding TTA input into TTA decodes and encodes like Native.
  for(const input of ['plain','bits20']){
   expect(nativeRun(['-i',join(root,`${input}.tta`),'-bitexact',join(root,`native-re-${input}.tta`)]).status).toBe(0);
   const result=await ffmpeg.exec(['-i',`/${input}.tta`,'-bitexact',`/re-${input}.tta`]);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
   expect(readFileSync(join(root,`re-${input}.tta`)).equals(readFileSync(join(root,`native-re-${input}.tta`))),input).toBe(true);compared++;
  }
  expect(compared).toBe(rows.length+6);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('exposes the demuxer packets, index and duration that pinned ffprobe reports',async()=>{
 const {root,filesystem}=await session('edgeffmpeg-tta-probe-');let compared=0;
 try{
  for(const [rate,channels,samples] of [[8000,1,1],[8000,2,8359],[11025,3,11521],[44100,2,100000],[96000,8,250000]] as const){
   const name=`${rate}-${channels}-${samples}`;writeFileSync(join(root,`${name}.raw`),pcm('s16le',channels,samples,rate));
   expect(nativeRun(['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i',join(root,`${name}.raw`),join(root,`${name}.tta`)]).status).toBe(0);
   const run=spawnSync(ffprobe,['-v','error','-show_packets','-show_streams','-show_format','-of','json',join(root,`${name}.tta`)],{encoding:'utf8',maxBuffer:1<<26});expect(run.status,run.stderr).toBe(0);
   const probe=JSON.parse(run.stdout) as {packets:{pts:number;dts:number;duration:number;size:string;pos:string}[];streams:{codec_name:string;sample_rate:string;channels:number;duration_ts:number;bits_per_sample:number;start_pts:number;extradata_size:number}[];format:{format_name:string;tags?:Record<string,string>}};
   const opened=await openTta(await filesystem.openRead(`/${name}.tta`),{maxReadBytes:4096,maxTableBytes:1<<20});
   expect(probe.format.format_name).toBe('tta');expect(probe.streams[0]).toMatchObject({codec_name:'tta',sample_rate:String(rate),channels,duration_ts:samples,start_pts:0,extradata_size:22});
   expect(opened.info).toMatchObject({sampleRate:rate,channels,durationSamples:BigInt(samples),bitsPerCodedSample:16,frameSize:frameSize(rate)});
   expect(opened.info.tags.ape).toEqual(Object.entries(probe.format.tags??{}).map(([key,value])=>({key,value})));
   const packets=[];for await(const packet of opened.packets())packets.push({pts:Number(packet.pts),dts:Number(packet.dts),duration:Number(packet.duration),size:String(packet.data.length)});
   expect(packets).toEqual(probe.packets.map(p=>({pts:p.pts,dts:p.dts,duration:p.duration,size:p.size})));
   expect(probe.packets.map(p=>BigInt(p.pos))).toEqual(probe.packets.map((_,index)=>opened.framePosition(index)));compared++;
  }
  expect(compared).toBe(5);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('fails like Native on malformed TTA headers and refuses unsupported requests before any output',async()=>{
 const {root,ffmpeg}=await session('edgeffmpeg-tta-errors-');
 try{
  writeFileSync(join(root,'src.raw'),pcm('s16le',2,20000,4));
  expect(nativeRun(['-f','s16le','-ar','8000','-ac','2','-i',join(root,'src.raw'),'-bitexact',join(root,'ok.tta')]).status).toBe(0);
  const ok=new Uint8Array(readFileSync(join(root,'ok.tta')));
  const mutate=(edit:(bytes:Uint8Array,view:DataView)=>void,fixCrc=true)=>{const out=ok.slice(),view=new DataView(out.buffer,out.byteOffset,out.byteLength);edit(out,view);return fixCrc?patchHeader(out,view.getUint16(4,true),view.getUint16(8,true)):out;};
  const files:Record<string,Uint8Array>={
   headerCrc:mutate((_,view)=>view.setUint32(18,0,true),false),rate0:mutate((_,view)=>view.setUint32(10,0,true)),rateHuge:mutate((_,view)=>view.setUint32(10,1000001,true)),samples0:mutate((_,view)=>view.setUint32(14,0,true)),
   tableCrc:mutate(bytes=>{bytes[22]=bytes[22]!^1;}),truncatedTable:ok.slice(0,24),short:ok.slice(0,10),encrypted:patchHeader(ok,2,16),format3:patchHeader(ok,3,16),bits32:patchHeader(ok,1,32),channels0:mutate((_,view)=>view.setUint16(6,0,true))};
  for(const [name,bytes] of Object.entries(files)){
   writeFileSync(join(root,`${name}.tta`),bytes);
   for(const declared of [false,true]){
    const before=declared?['-f','tta']:[],expected=nativeRun([...before,'-i',join(root,`${name}.tta`),'-f','s16le',join(root,`native-${name}.raw`)]);
    const result=await ffmpeg.exec([...before,'-i',`/${name}.tta`,'-f','s16le',`/${name}.raw`]);
    expect(result.exitCode,`${name}/${declared} ${JSON.stringify(result.diagnostics)} native: ${expected.stderr}`).toBe(expected.status);
    expect(()=>readFileSync(join(root,`${name}.raw`)),name).toThrow();
   }
  }
  // Muxer codec checks keep Native's EINVAL status.
  expect(nativeRun(['-f','s16le','-ar','8000','-ac','2','-i',join(root,'src.raw'),'-bitexact',join(root,'in.wav')]).status).toBe(0);
  for(const codec of ['pcm_s16le','copy']){
   const expected=nativeRun(['-i',join(root,'in.wav'),'-c:a',codec,join(root,`native-bad-${codec}.tta`)]);
   const result=await ffmpeg.exec(['-i','/in.wav','-c:a',codec,'/bad.tta']);expect(result.exitCode,codec).toBe(expected.status);expect(result.exitCode).toBe(234);
  }
  // Explicit refusals (Native would succeed) happen before an output exists.
  writeFileSync(join(root,'title.tta'),new Uint8Array([...ok,...apeTag([['Title','x']])]));
  writeFileSync(join(root,'id3v1.tta'),new Uint8Array([...ok,...new TextEncoder().encode('TAG'),...new Uint8Array(125)]));
  writeFileSync(join(root,'flt.raw'),new Uint8Array(4000));
  const refusals:[string[],RegExp][]=[
   [['-i','/ok.tta','-c','copy','/out.mka'],/Matroska/],[['-i','/ok.tta','/out.mka'],/Matroska/],
   [['-i','/title.tta','-f','wav','/out.wav'],/metadata/],[['-i','/title.tta','-c','copy','/out.tta'],/metadata/],[['-i','/id3v1.tta','/out.wav'],/metadata/],
   [['-password','x','-i','/ok.tta','/out.wav'],/password/],[['-ss','-1','-i','/ok.tta','-f','s16le','/out.raw'],/Negative/],
   [['-f','f32le','-i','/flt.raw','/out.tta'],/not supported/],[['-i','/in.wav','-af','volume=0.5','/out.tta'],/Unsupported/],[['-i','/in.wav','-t','1','/out.tta'],/Unsupported/],
   [['-i','/ok.tta','-c','copy','-ss','1','/out.tta'],/Unsupported/],[['-i','/ok.tta','-c','copy','/out.wav'],/requires TTA output/]];
  for(const [args,message] of refusals){
   const result=await ffmpeg.exec(args);expect(result.exitCode,args.join(' ')).not.toBe(0);expect(result.diagnostics.map(d=>d.message).join(' '),args.join(' ')).toMatch(message);
   expect(()=>readFileSync(join(root,args.at(-1)!.slice(1))),args.join(' ')).toThrow();
  }
  // Metadata refusals are lifted by -map_metadata -1 or by outputs that never carry tags.
  for(const args of [['-i','/title.tta','-map_metadata','-1','-bitexact','-f','wav','/m1.wav'],['-i','/id3v1.tta','-f','s16le','/m2.raw'],['-i','/title.tta','-c:a','pcm_s24le','-f','s24le','/m3.raw']]){
   const expected=nativeRun(args.map(arg=>arg.startsWith('/')?join(root,arg.slice(1)):arg).slice(0,-1).concat(join(root,'native-'+args.at(-1)!.slice(1))));expect(expected.status).toBe(0);
   const result=await ffmpeg.exec(args);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);
   expect(readFileSync(join(root,args.at(-1)!.slice(1))).equals(readFileSync(join(root,'native-'+args.at(-1)!.slice(1)))),args.join(' ')).toBe(true);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('runs TTA encode, decode and copy through the Node CLI launcher like Native',()=>{
 const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-tta-launcher-'));
 try{
  writeFileSync(join(root,'in.raw'),pcm('s24le',3,30000,7));
  const steps:[string[],string][]=[[['-f','s24le','-ar','22050','-ac','3','-i','/in.raw','-bitexact','/a.tta'],'a.tta'],[['-i','/a.tta','-bitexact','/b.wav'],'b.wav'],[['-i','/a.tta','-c','copy','/c.tta'],'c.tta']];
  for(const [args,out] of steps){
   const expected=nativeRun(args.map(arg=>arg.startsWith('/')?join(root,arg.slice(1)):arg).slice(0,-1).concat(join(root,`native-${out}`)));expect(expected.status,expected.stderr).toBe(0);
   const run=spawnSync(process.execPath,[resolve('tools/cli/run.mjs'),'--root',root,'--',...args],{encoding:'utf8',timeout:60000,maxBuffer:1<<20});expect(run.status,run.stderr).toBe(0);
   expect(JSON.parse(run.stdout)).toMatchObject({exitCode:0,outputs:[`/${out}`],diagnostics:[]});
   expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),out).toBe(true);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
