import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {WmaDecoder} from '@edge-ffmpeg/avcodec';
import {darwinExp2} from '@edge-ffmpeg/swresample';
import {FullInverseMdct} from '../../packages/avcodec/src/wma/mdct.js';
import {synthesizeWma,wav} from '../helpers/wma-synth.js';
import type {WmaSynthOptions} from '../helpers/wma-synth.js';
// Native is the pinned arm64 reference at its default cpuflags: the port reproduces its NEON FFT, float DSP kernels
// and float->s16 conversion, so no case pins -cpuflags. The decoder is single threaded (no -threads dependence).
const native=resolve('.build/reference/ffmpeg');
const run=(args:string[])=>spawnSync(native,['-v','error','-y',...args],{maxBuffer:1<<28,encoding:'utf8'});
async function setup(prefix:string){
 const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
 return {root,ffmpeg:new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:65536,maxPendingPackets:2,maxCpuTimeMs:120000}})};
}
/** Runs Native and EdgeFFmpeg on the same command and requires the same exit status and byte-identical output. */
async function compare(ffmpeg:FFmpeg,root:string,input:string,args:{before?:readonly string[];after:readonly string[];ext:string},label:string){
 const before=args.before??[],out=`${label}.${args.ext}`;
 const expected=run([...before,'-i',join(root,input),...args.after,join(root,`native-${out}`)]);
 const result=await ffmpeg.exec([...before,'-i',`/${input}`,...args.after,`/${out}`]);
 expect(result.exitCode,`${label}: ${expected.stderr} ${JSON.stringify(result.diagnostics)}`).toBe(expected.status);
 expect(existsSync(join(root,out)),label).toBe(existsSync(join(root,`native-${out}`)));
 if(existsSync(join(root,out)))expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),label).toBe(true);
}
const exprs='0.5*sin(2*PI*(220+110*mod(floor(4*t),5))*t)*sin(3*t)+0.2*(random(0)-0.5)|0.4*sin(2*PI*330*t)+0.3*(random(1)-0.5)*gt(mod(t,0.5),0.25)';
/** Native wmav1/wmav2 encoder fixtures: it always writes use_exp_vlc only (no bit reservoir, fixed block length). */
const encoded:readonly (readonly [string,'wmav1'|'wmav2',number,'mono'|'stereo',string])[]=[
 ['v2_st44_128','wmav2',44100,'stereo','128k'],['v2_mo44_64','wmav2',44100,'mono','64k'],['v2_st48_96','wmav2',48000,'stereo','96k'],
 ['v2_st44_32','wmav2',44100,'stereo','32k'],['v2_st22_32','wmav2',22050,'stereo','32k'],['v2_mo22_24','wmav2',22050,'mono','24k'],
 ['v2_st32_48','wmav2',32000,'stereo','48k'],['v2_mo16_24','wmav2',16000,'mono','24k'],['v2_st11_32','wmav2',11025,'stereo','32k'],
 ['v1_mo22_32','wmav1',22050,'mono','32k'],['v1_st44_128','wmav1',44100,'stereo','128k'],['v1_st22_24','wmav1',22050,'stereo','24k'],
 ['v1_st32_64','wmav1',32000,'stereo','64k'],['v1_mo48_48','wmav1',48000,'mono','48k'],['v1_st8_24','wmav1',8000,'stereo','24k'],
];
function encode(root:string,[name,codec,rate,layout,bitrate]:readonly [string,string,number,string,string],extra:readonly string[]=[]){
 const result=run(['-f','lavfi','-i',`aevalsrc=exprs='${exprs}':s=${rate}:d=0.9,aformat=channel_layouts=${layout}`,'-c:a',codec,'-b:a',bitrate,...extra,join(root,`${name}.wav`)]);
 if(result.status!==0)throw new Error(`native ${codec} encode ${name}: ${result.stderr}`);
}
/** Synthesized streams for the syntax the Native encoder never writes. */
const synthesized:Readonly<Record<string,WmaSynthOptions>>={
 lsp_v2_st44:{seed:1,version:2,sampleRate:44100,channels:2,bitRate:64000,blockAlign:2000,flags2:0,frames:16},
 lsp_v1_mo22:{seed:2,version:1,sampleRate:22050,channels:1,bitRate:32000,blockAlign:1000,flags2:0,frames:16},
 reservoir_v2:{seed:3,version:2,sampleRate:44100,channels:2,bitRate:128000,blockAlign:700,flags2:3,frames:24},
 vbl_v2:{seed:4,version:2,sampleRate:44100,channels:2,bitRate:128000,blockAlign:3000,flags2:5,frames:16},
 all_v2_48:{seed:5,version:2,sampleRate:48000,channels:2,bitRate:96000,blockAlign:600,flags2:0x1f,frames:24},
 lsp_res_vbl_v2_22:{seed:6,version:2,sampleRate:22050,channels:2,bitRate:48000,blockAlign:500,flags2:0x0e,frames:24},
 lsp_res_vbl_v1_22:{seed:7,version:1,sampleRate:22050,channels:2,bitRate:48000,blockAlign:500,flags2:0x0e,frames:24},
 reservoir_v1_st44:{seed:8,version:1,sampleRate:44100,channels:2,bitRate:128000,blockAlign:800,flags2:3,frames:24},
 all_v2_mo16:{seed:9,version:2,sampleRate:16000,channels:1,bitRate:16000,blockAlign:250,flags2:0x1f,frames:24},
 lsp_res_vbl_v2_8:{seed:10,version:2,sampleRate:8000,channels:2,bitRate:16000,blockAlign:800,flags2:0x0f,frames:24},
 lsp_vbl_v1_mo11:{seed:12,version:1,sampleRate:11025,channels:1,bitRate:12000,blockAlign:300,flags2:0x1c,frames:24},
 res_vbl_v2_32:{seed:13,version:2,sampleRate:32000,channels:2,bitRate:64000,blockAlign:900,flags2:0x17,frames:24},
 // extradata of 8 bytes with flags2 0xd: wma_decode_init's workaround turns use_variable_block_len off.
 workaround_0xd:{seed:14,version:2,sampleRate:44100,channels:2,bitRate:96000,blockAlign:1800,flags2:0x0d,frames:16,extradataBytes:8},
 // extradata shorter than the flags field: all flags 0.
 short_extradata_v2:{seed:15,version:2,sampleRate:44100,channels:1,bitRate:48000,blockAlign:1200,flags2:0,frames:12,extradataBytes:2},
};

it('matches Native decoding of encoder-made wmav1/wmav2 to f32le, s16le, WAV, framemd5 and framecrc',async()=>{
 const {root,ffmpeg}=await setup('edgeffmpeg-wma-enc-');let compared=0;
 try{
  for(const fixture of encoded){
   encode(root,fixture);const name=fixture[0],input=`${name}.wav`;
   await compare(ffmpeg,root,input,{after:['-f','f32le'],ext:'f32'},`${name}-f32`);
   await compare(ffmpeg,root,input,{after:['-f','s16le'],ext:'s16'},`${name}-s16`);
   await compare(ffmpeg,root,input,{before:['-f','wav'],after:['-bitexact'],ext:'wav'},`${name}-wav`);
   await compare(ffmpeg,root,input,{after:['-c:a','pcm_f32le'],ext:'wav'},`${name}-fltwav`);
   await compare(ffmpeg,root,input,{after:['-f','framemd5'],ext:'md5'},`${name}-md5`);
   await compare(ffmpeg,root,input,{before:['-c:a',fixture[1]],after:['-c:a','pcm_f32le','-f','framemd5'],ext:'fmd5'},`${name}-fmd5`);
   await compare(ffmpeg,root,input,{after:['-f','framecrc','-bitexact'],ext:'crc'},`${name}-crc`);
   compared+=7;
  }
  expect(compared).toBe(encoded.length*7);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);

it('matches Native on synthesized LSP exponents, bit reservoir superframes, variable block lengths and the flag workaround',async()=>{
 const {root,ffmpeg}=await setup('edgeffmpeg-wma-syn-');let compared=0;
 try{
  for(const [name,options] of Object.entries(synthesized)){
   writeFileSync(join(root,`${name}.wav`),synthesizeWma(options));
   await compare(ffmpeg,root,`${name}.wav`,{after:['-f','f32le'],ext:'f32'},`${name}-f32`);
   await compare(ffmpeg,root,`${name}.wav`,{after:['-f','s16le'],ext:'s16'},`${name}-s16`);
   await compare(ffmpeg,root,`${name}.wav`,{after:['-f','framemd5'],ext:'md5'},`${name}-md5`);
   await compare(ffmpeg,root,`${name}.wav`,{after:['-c:a','pcm_f32le'],ext:'wav'},`${name}-fltwav`);
   compared+=4;
  }
  expect(compared).toBe(Object.keys(synthesized).length*4);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);

it('matches Native error handling: reservoir frame-count quirk, truncated data, leading junk and corrupted bitstreams',async()=>{
 const {root,ffmpeg}=await setup('edgeffmpeg-wma-err-');let compared=0;
 try{
  const bases:Record<string,WmaSynthOptions>={res:synthesized.reservoir_v2!,all:synthesized.all_v2_48!,lspv1:synthesized.lsp_res_vbl_v1_22!,plain:{seed:11,version:2,sampleRate:44100,channels:2,bitRate:64000,blockAlign:1500,flags2:1,frames:16},v1res:synthesized.reservoir_v1_st44!};
  for(const [name,options] of Object.entries(bases)){
   const clean=synthesizeWma(options);
   // zeroFramesAt: a zero frame count while a frame is pending takes the nb_frames <= 0 append path (bytes, then bits, of length).
   const variants:Record<string,Uint8Array>={zero:synthesizeWma({...options,zeroFramesAt:3}),trunc:synthesizeWma({...options,truncate:37}),junk:synthesizeWma({...options,leadingJunk:true})};
   for(let k=0;k<10;k++){
    const bytes=Uint8Array.from(clean);let s=k*7919+name.length;
    for(let i=0;i<1+(k%4)*3;i++){s=(s*1103515245+12345)>>>0;const at=60+(s%(bytes.length-60));bytes[at]=bytes[at]!^(1<<(s>>>28&7));}
    if(k>=7){s=(s*1103515245+12345)>>>0;const at=60+(s%(bytes.length-200));for(let i=0;i<40;i++)bytes[at+i]=(s>>>(i%24))&255;}
    variants[`flip${k}`]=bytes;
   }
   for(const [variant,bytes] of Object.entries(variants)){
    const input=`${name}-${variant}.wav`;writeFileSync(join(root,input),bytes);
    await compare(ffmpeg,root,input,{after:['-f','f32le'],ext:'f32'},`${name}-${variant}-f32`);
    await compare(ffmpeg,root,input,{after:['-f','framemd5'],ext:'md5'},`${name}-${variant}-md5`);
    compared+=2;
   }
  }
  // Every packet fails and the decoder delay swallows the drain frame: Native still writes headers/trailers and exits 69.
  const dead=synthesizeWma({...synthesized.reservoir_v1_st44!});
  let s=3*7919+5;for(let i=0;i<10;i++){s=(s*1103515245+12345)>>>0;dead[60+(s%(dead.length-60))]!^=1<<(s>>>28&7);}
  writeFileSync(join(root,'dead.wav'),dead);
  for(const [after,ext] of [[['-f','f32le'],'f32'],[['-f','framemd5'],'md5'],[[],'wav'],[['-c:a','pcm_f32le'],'wav']] as const){await compare(ffmpeg,root,'dead.wav',{after,ext},`dead-${ext}-${after.length}`);compared++;}
  expect(compared).toBe(5*13*2+4);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);

it('matches the Native decoder tables, ff_exp10 and the full inverse MDCT through the static-library oracle',()=>{
 execFileSync(process.execPath,['tools/differential-runner/build-oracle.mjs','wma'],{timeout:120000,maxBuffer:1<<20});
 const oracle=resolve('.build/oracles/wma/native');
 const words=(values:ArrayLike<number>)=>Array.from(new Uint32Array(Float32Array.from(values).buffer));
 const configs:readonly (readonly [1|2,number,number,number,number,number])[]=[[2,44100,2,128000,743,1],[2,22050,1,20000,512,0],[1,22050,1,32000,371,0],[2,48000,2,64000,1000,7],[2,16000,1,16000,200,0x1f],[1,8000,2,12000,100,0x1e],[2,32000,2,48000,600,0x1e],[1,44100,2,160000,900,0x02],[2,11025,1,8000,150,0x1c]];
 for(const [version,rate,channels,bitRate,blockAlign,flags2] of configs){
  const stdout=execFileSync(oracle,['init',String(version),String(rate),String(channels),String(bitRate),String(blockAlign),flags2.toString(16)],{encoding:'utf8',maxBuffer:1<<26});
  const o=JSON.parse(stdout) as Record<string,number|number[]|number[][]>,label=`${version}/${rate}/${channels}/${bitRate}/${flags2}`;
  const extradata=new Uint8Array(version===1?4:6);extradata[extradata.length-2]=flags2&255;extradata[extradata.length-1]=flags2>>8;
  const d=new WmaDecoder({version,sampleRate:rate,channels,bitRate,blockAlign,extradata});
  expect([d.frameLenBits,d.nbBlockSizes,+d.useExpVlc,+d.useBitReservoir,+d.useVariableBlockLen,+d.useNoiseCoding,d.byteOffsetBits,d.coefsStart,d.delay],label).toEqual([o.frame_len_bits,o.nb_block_sizes,o.use_exp_vlc?1:0,o.use_bit_reservoir?1:0,o.use_variable_block_len?1:0,o.use_noise_coding,o.byte_offset_bits,o.coefs_start,o.delay]);
  expect(d.exponentBands.flatMap(row=>Array.from(row)),label).toEqual(o.exponent_bands);
  expect([Array.from(d.exponentSizes),Array.from(d.highBandStart),Array.from(d.coefsEnd),Array.from(d.exponentHighSizes)],label).toEqual([o.exponent_sizes,o.high_band_start,o.coefs_end,o.exponent_high_sizes]);
  expect(d.exponentHighBands.flatMap(row=>Array.from(row)),label).toEqual(o.exponent_high_bands);
  expect([words(d.noiseTable.subarray(0,(o.noise_table as number[]).length)),words([d.noiseMult])],label).toEqual([o.noise_table,d.useNoiseCoding?o.noise_mult:words([0])]);
  expect([words(d.lspCosTable),words(d.lspPowETable),words(d.lspPowMTable1),words(d.lspPowMTable2)],label).toEqual([o.lsp_cos_table,o.lsp_pow_e_table,o.lsp_pow_m_table1,o.lsp_pow_m_table2]);
  expect(d.windows.map(window=>words(window)),label).toEqual(o.windows);
 }
 // ff_exp10(total_gain * 0.05) and ff_exp10(high_band_value * 0.05): the host libm exp2 (Math.pow differs in the last bit for some).
 const f64=new Float64Array(1),u64=new BigUint64Array(f64.buffer);let checked=0;
 for(const line of execFileSync(oracle,['exp10','-2000','4000'],{encoding:'utf8',maxBuffer:1<<26}).trim().split('\n')){
  const [i,bits]=line.split(' ');f64[0]=darwinExp2(Number(i)*0.05*3.32192809488736234787);
  expect(u64[0],`ff_exp10(${i} * 0.05)`).toBe(BigInt(bits!));checked++;
 }
 expect(checked).toBe(6001);
 // The full inverse MDCT of every WMA block length against av_tx for random blocks.
 for(const len of [128,256,512,1024,2048]){
  const count=12,src=new Float32Array(count*len);let seed=len;
  for(let i=0;i<src.length;i++){seed=(seed*1103515245+12345)>>>0;src[i]=Math.fround((seed/4294967296-0.5)*(i%7===0?30000:300)*(i%len<len/2?1:0.01));}
  const dir=mkdtempSync(join(tmpdir(),'edgeffmpeg-wma-mdct-'));
  try{
   writeFileSync(join(dir,'in'),new Uint8Array(src.buffer));execFileSync(oracle,['mdct',String(len),join(dir,'in'),join(dir,'out')]);
   const expected=new Uint32Array(new Uint8Array(readFileSync(join(dir,'out'))).buffer),mdct=new FullInverseMdct(len,1/32768),out=new Float32Array(2*len);
   for(let b=0;b<count;b++){mdct.run(out,src.subarray(b*len,(b+1)*len));expect(Array.from(new Uint32Array(out.buffer)),`mdct ${len} block ${b}`).toEqual(Array.from(expected.subarray(b*2*len,(b+1)*2*len)));}
  }finally{rmSync(dir,{recursive:true,force:true});}
 }
},120000);

it('matches Native metadata handling: encoder-only INFO is replaced, other metadata is refused for WAV output unless stripped',async()=>{
 const {root,ffmpeg}=await setup('edgeffmpeg-wma-meta-');
 try{
  encode(root,['titled','wmav2',44100,'stereo','64k'],['-metadata','title=Hello','-metadata','artist=Someone']);
  await compare(ffmpeg,root,'titled.wav',{after:['-map_metadata','-1'],ext:'wav'},'titled-stripped');
  await compare(ffmpeg,root,'titled.wav',{after:['-map_metadata','-1','-bitexact'],ext:'wav'},'titled-stripped-bitexact');
  await compare(ffmpeg,root,'titled.wav',{after:['-f','s16le'],ext:'s16'},'titled-raw');
  await compare(ffmpeg,root,'titled.wav',{after:['-f','framemd5'],ext:'md5'},'titled-md5');
  const refused=await ffmpeg.exec(['-i','/titled.wav','/titled-out.wav']);
  expect(refused.exitCode).not.toBe(0);expect(JSON.stringify(refused.diagnostics)).toMatch(/map_metadata -1/);expect(existsSync(join(root,'titled-out.wav'))).toBe(false);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);

/** The chunks of a RIFF/WAVE file, and a builder for new layouts. */
function chunksOf(bytes:Uint8Array):{id:string;payload:Uint8Array}[]{
 const out=[];let at=12;
 while(at+8<=bytes.length){const size=new DataView(bytes.buffer,bytes.byteOffset).getUint32(at+4,true);out.push({id:String.fromCharCode(...bytes.subarray(at,at+4)),payload:Uint8Array.from(bytes.subarray(at+8,at+8+size))});at+=8+size+(size&1);}
 return out;
}
function riff(...chunks:readonly (readonly [string,Uint8Array])[]):Uint8Array{
 const parts=chunks.map(([id,payload])=>{const c=new Uint8Array(8+payload.length+(payload.length&1));for(let i=0;i<4;i++)c[i]=id.charCodeAt(i);new DataView(c.buffer).setUint32(4,payload.length,true);c.set(payload,8);return c;});
 const body=parts.reduce((n,c)=>n+c.length,0),out=new Uint8Array(12+body);out.set(Buffer.from('RIFF'),0);new DataView(out.buffer).setUint32(4,4+body,true);out.set(Buffer.from('WAVE'),8);
 let at=12;for(const c of parts){out.set(c,at);at+=c.length;}return out;
}

it('matches Native wav_read_header chunk handling: last data chunk, data before fmt, ignored chunks and header failures',async()=>{
 const {root,ffmpeg}=await setup('edgeffmpeg-wma-chunks-');let compared=0;
 try{
  encode(root,['src','wmav2',44100,'stereo','128k']);
  const chunks=chunksOf(Uint8Array.from(readFileSync(join(root,'src.wav')))),fmt=chunks.find(c=>c.id==='fmt ')!.payload,data=chunks.find(c=>c.id==='data')!.payload;
  const blockAlign=new DataView(fmt.buffer).getUint16(12,true),split=blockAlign*Math.floor(data.length/blockAlign/2);
  const head=data.subarray(0,split),tail=data.subarray(split),text=(s:string)=>Uint8Array.from(Buffer.from(s,'latin1'));
  const bext=new Uint8Array(602),described=new Uint8Array(602);described.set(text('A description'),0);
  const files:Record<string,Uint8Array>={
   // Native overwrites data_ofs/data_end with every data chunk on seekable input: the second one is decoded.
   twodata:riff(['fmt ',fmt],['data',head],['data',tail]),
   taildata:riff(['fmt ',fmt],['data',tail]),headdata:riff(['fmt ',fmt],['data',head]),
   datafirst:riff(['data',data],['fmt ',fmt]),
   unknown:riff(['fmt ',fmt],['abcd',text('xyz')],['data',data],['wxyz',new Uint8Array(10)]),
   bext:riff(['fmt ',fmt],['bext',bext],['data',data]),
   adtl:riff(['fmt ',fmt],['LIST',text('adtl')],['data',data]),
   xma2after:riff(['fmt ',fmt],['XMA2',new Uint8Array(34)],['data',data]),
   // wav_read_header failures: AVERROR_INVALIDDATA, status 183.
   shortlist:riff(['fmt ',fmt],['LIST',text('IN')],['data',data]),
   shortlistafter:riff(['fmt ',fmt],['data',data],['list',new Uint8Array(0)]),
   nodata:riff(['fmt ',fmt],['abcd',data]),
   shortbext:riff(['fmt ',fmt],['data',data],['bext',new Uint8Array(100)]),
  };
  // Decoder open failures: avcodec_open2/wma_decode_init AVERROR(EINVAL) 234, ff_wma_init -1 255, byte_offset_bits 176.
  const patched=(name:string,at:number,value:number,width:2|4)=>{const f=Uint8Array.from(fmt),v=new DataView(f.buffer);if(width===2)v.setUint16(at,value,true);else v.setUint32(at,value,true);files[name]=riff(['fmt ',f],['data',data]);};
  patched('ch0',2,0,2);patched('ch3',2,3,2);patched('sr96',4,96000,4);patched('sr50001',4,50001,4);patched('br0',8,0,4);patched('ba0',12,0,2);patched('brhuge',8,200000000,4);
  for(const [name,bytes] of Object.entries(files)){
   writeFileSync(join(root,`${name}.wav`),bytes);
   await compare(ffmpeg,root,`${name}.wav`,{after:['-f','s16le'],ext:'s16'},`${name}-s16`);
   await compare(ffmpeg,root,`${name}.wav`,{after:['-f','framemd5'],ext:'md5'},`${name}-md5`);
   await compare(ffmpeg,root,`${name}.wav`,{after:[],ext:'wav'},`${name}-wav`);
   compared+=3;
  }
  expect(readFileSync(join(root,'twodata-md5.md5')).equals(readFileSync(join(root,'taildata-md5.md5')))).toBe(true);
  expect(readFileSync(join(root,'native-twodata-md5.md5')).equals(readFileSync(join(root,'native-headdata-md5.md5')))).toBe(false);
  // A bext description becomes an ICMT INFO tag in Native's WAV output: still refused unless metadata is stripped.
  writeFileSync(join(root,'described.wav'),riff(['fmt ',fmt],['bext',described],['data',data]));
  expect(run(['-i',join(root,'described.wav'),join(root,'native-described-out.wav')]).status).toBe(0);
  expect(readFileSync(join(root,'native-described-out.wav')).includes(Buffer.from('ICMT'))).toBe(true);
  const refused=await ffmpeg.exec(['-i','/described.wav','/described-out.wav']);
  expect(refused.exitCode).not.toBe(0);expect(JSON.stringify(refused.diagnostics)).toMatch(/map_metadata -1/);expect(existsSync(join(root,'described-out.wav'))).toBe(false);
  await compare(ffmpeg,root,'described.wav',{after:['-map_metadata','-1'],ext:'wav'},'described-stripped');compared++;
  expect(compared).toBe(19*3+1);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('matches Native output through the CLI launcher',()=>{
 const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-wma-cli-'));
 try{
  encode(root,encoded[0]!);writeFileSync(join(root,'res.wav'),synthesizeWma(synthesized.all_v2_48!));
  for(const [input,tail,ext] of [['v2_st44_128.wav',['-f','s16le'],'s16'],['res.wav',['-bitexact'],'wav'],['res.wav',['-f','framemd5'],'md5'],['v2_st44_128.wav',['-c:a','pcm_f32le','-f','f32le'],'f32']] as const){
   const out=`cli-${input}.${ext}`,expected=run(['-i',join(root,input),...tail,join(root,`native-${out}`)]);expect(expected.status).toBe(0);
   const result=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y','-i',`/${input}`,...tail,`/${out}`],{encoding:'utf8',timeout:120000});
   expect(result.status,result.stderr).toBe(0);expect(readFileSync(join(root,out)).equals(readFileSync(join(root,`native-${out}`))),out).toBe(true);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);

it('refuses WMA Pro/Voice/Lossless, unmodelled layouts, encoders, cpuflags, filters and conversions before any output',async()=>{
 const {root,ffmpeg}=await setup('edgeffmpeg-wma-refuse-');
 try{
  encode(root,['in','wmav2',44100,'stereo','64k']);
  const junk=Uint8Array.from({length:4096},(_,i)=>(i*131+7)&255);
  const tagged=(tag:number,extradata:Uint8Array)=>{const bytes=wav(2,2,44100,64000,1000,extradata,junk);new DataView(bytes.buffer).setUint16(20,tag,true);return bytes;};
  writeFileSync(join(root,'pro.wav'),tagged(0x162,new Uint8Array(18)));writeFileSync(join(root,'voice.wav'),tagged(0x0a,new Uint8Array(46)));writeFileSync(join(root,'lossless.wav'),tagged(0x163,new Uint8Array(18)));
  // WMA v1 with VLC exponents and variable block lengths: Native reads exponent bands outside its tables.
  writeFileSync(join(root,'v1vlcvbl.wav'),wav(1,2,44100,128000,1000,Uint8Array.of(0,0,0x05,0),junk));
  const cases:readonly (readonly [string[],RegExp])[]=[
   [['-i','/pro.wav','-f','s16le','/o1.raw'],/wmapro decoder is not implemented/],[['-i','/voice.wav','-f','s16le','/o2.raw'],/wmavoice decoder is not implemented/],
   [['-i','/lossless.wav','-f','s16le','/o3.raw'],/wmalossless decoder is not implemented/],[['-i','/v1vlcvbl.wav','-f','s16le','/o4.raw'],/variable block lengths/],
   [['-i','/in.wav','-c:a','wmav2','/o5.wav'],/wmav2 encoder is not implemented/],[['-i','/in.wav','-c:a','copy','-f','wav','/o6.wav'],/stream copy/],
   [['-cpuflags','0','-i','/in.wav','-f','s16le','/o7.raw'],/cpuflags/],[['-i','/in.wav','-ac','1','-f','s16le','/o8.raw'],/conversion/],
   [['-i','/in.wav','-af','volume=0.5','-f','s16le','/o9.raw'],/-af/],[['-i','/in.wav','-t','0.2','-f','s16le','/o10.raw'],/-t/],
   [['-c:a','wmapro','-i','/in.wav','-f','s16le','/o11.raw'],/wmapro decoder is not implemented/],[['-i','/in.wav','-f','s16le','-c:a','pcm_f32le','/o12.raw'],/must match/],
   // MP3 output is routed (and refused: no MP3 encoder in the reference build) before input dispatch; another unmodelled muxer reaches the WMA plan.
   [['-i','/in.wav','/o13.mp3'],/no MP3 encoder/],[['-i','/in.wav','/o14.xyz'],/requires -f/],
  ];
  for(const [argv,message] of cases){
   const result=await ffmpeg.exec(argv);expect(result.exitCode,argv.join(' ')).not.toBe(0);expect(JSON.stringify(result.diagnostics),argv.join(' ')).toMatch(message);
   expect(existsSync(join(root,argv.at(-1)!.slice(1))),argv.join(' ')).toBe(false);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
