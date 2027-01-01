import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ReadHandle,VirtualFileSystem} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {FlacEncoder} from '@edge-ffmpeg/avcodec';
import {pcmPacketSpan} from '../../packages/avformat/src/time-range.js';

const native=resolve('.build/reference/ffmpeg');
const budget={maxResidentBytes:16*1024*1024,maxBufferBytes:4096,maxPendingPackets:8,maxCpuTimeMs:60000};
const nodeFfmpeg=async(root:string,bytes:number)=>new FFmpeg({filesystem:await createNodeFileSystem({root,maxReadBytes:bytes,maxWriteBytes:bytes}),backend:createMediaBackend(),budget:{...budget,maxBufferBytes:bytes}});
function checkReference(){
  const lock=JSON.parse(readFileSync('compat/upstream.lock.json','utf8')) as {commit:string},metadata=JSON.parse(readFileSync('.build/reference/build-metadata.json','utf8')) as {commit:string;arch:string;platform:string};
  expect(metadata.commit).toBe(lock.commit);expect(`${metadata.platform}-${metadata.arch}`).toBe('darwin-arm64');
  expect(execFileSync(native,['-v','error','-encoders'],{encoding:'utf8'})).toMatch(/A\S*\s+flac\s/);
}
/** Deterministic PCM (s16, or 24-bit values in s24le bytes): a structured mix per channel with a noise floor, a
 * silent stretch (constant subframes), a stretch with wasted low bits and a loud stretch that clips. */
function pcm(samples:number,channels:number,bits:16|24,seed:number):Uint8Array{
  const width=bits/8,out=new Uint8Array(samples*channels*width),peak=bits===16?32767:8388607;let state=seed>>>0,pink=0;
  const random=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/2**32-0.5;};
  for(let i=0;i<samples;i++){
    pink=0.97*pink+random();
    for(let ch=0;ch<channels;ch++){
      const t=i/44100,section=Math.floor(i/3000)%5;
      let value=peak*(0.45*Math.sin(2*Math.PI*(220+70*ch)*t)*Math.sin(2*Math.PI*1.3*t)+0.2*Math.sin(2*Math.PI*(1500+seed*13)*t+ch)+0.02*pink+0.004*random());
      if(section===2)value=ch===1?0:value*0.01;
      if(section===3)value=Math.round(value/64)*64;
      if(section===4)value*=2.2;
      const v=Math.max(-peak-1,Math.min(peak,Math.round(value))),at=(i*channels+ch)*width;
      for(let b=0;b<width;b++)out[at+b]=(v>>(8*b))&255;
    }
  }
  return out;
}
/** The encoder's input for the same samples: s16 as is, 24-bit left-justified in s32 (ffmpeg's pcm_s24le decoding). */
function encoderInput(data:Uint8Array,bits:16|24):Uint8Array{
  if(bits===16)return data;
  const out=new Uint8Array(data.length/3*4);for(let i=0;i<data.length/3;i++){out[i*4+1]=data[i*3]!;out[i*4+2]=data[i*3+1]!;out[i*4+3]=data[i*3+2]!;}return out;
}
interface Case {readonly name:string;readonly samples:number;readonly channels:number;readonly layout:string;readonly rate:number;readonly bits:16|24;readonly args:readonly string[];readonly level?:number}
function makeWav(root:string,c:Case,seed:number):Uint8Array{
  const data=pcm(c.samples,c.channels,c.bits,seed);writeFileSync(join(root,`${c.name}.raw`),data);
  execFileSync(native,['-v','error','-y','-f',c.bits===16?'s16le':'s24le','-ar',String(c.rate),'-ch_layout',c.layout,'-i',join(root,`${c.name}.raw`),'-c:a',c.bits===16?'pcm_s16le':'pcm_s24le','-fflags','+bitexact','-flags','+bitexact',join(root,`${c.name}.wav`)]);
  return data;
}

it('writes byte-exact .flac files and framemd5 packets for levels 0/2/5/8, mono/stereo/5.1, 44.1/48 kHz, 16/24-bit and short final frames',async()=>{
  checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-flac-encoder-'));
  try{
    const ffmpeg=await nodeFfmpeg(root,1000);
    let files=0,packets=0;
    for(const [channels,layout] of [[1,'mono'],[2,'stereo'],[6,'5.1']] as const)for(const rate of [44100,48000])for(const bits of [16,24] as const){
      // Odd lengths: the final frame is short (and 5.1 at 48 kHz ends with a frame below the table sizes).
      const samples=channels===6?13001+rate%7:28211+bits*3,base:Case={name:`m-${channels}-${rate}-${bits}`,samples,channels,layout,rate,bits,args:[]};
      const data=makeWav(root,base,channels*rate+bits);
      for(const level of [0,2,5,8]){
        const name=`${base.name}-l${level}`,args=['-i',`/${base.name}.wav`,'-compression_level',String(level)];
        execFileSync(native,['-v','error','-y',...args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value),join(root,`${name}.native.flac`)]);
        const result=await ffmpeg.exec([...args,`/${name}.flac`]);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(result.outputs).toEqual([`/${name}.flac`]);
        expect(readFileSync(join(root,`${name}.flac`)).equals(readFileSync(join(root,`${name}.native.flac`))),name).toBe(true);files++;
        // framemd5: every packet's size and MD5, then the flush packet's NEW_EXTRADATA side data (S=1, 34 bytes).
        const lines=execFileSync(native,['-v','error',...args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value),'-c:a','flac','-f','framemd5','-'],{encoding:'utf8'}).split('\n').filter(line=>line&&!line.startsWith('#'));
        const span=Number(pcmPacketSpan(rate)),frameSize=Math.min(span,samples),encoder=new FlacEncoder({sampleRate:rate,channels,sampleFormat:bits===16?'s16':'s32',frameSize,compressionLevel:level});
        const input=encoderInput(data,bits),block=channels*(bits===16?2:4),ours:string[]=[];let pts=0;
        for(let at=0;at<input.length;at+=frameSize*block){const chunk=input.subarray(at,Math.min(input.length,at+frameSize*block)),count=chunk.length/block,packet=encoder.encode(chunk,count);ours.push(`0, ${String(pts).padStart(10)}, ${String(pts).padStart(10)}, ${String(count).padStart(8)}, ${String(packet.length).padStart(8)}, ${createHash('md5').update(packet).digest('hex')}`);pts+=count;}
        ours.push(`0, ${String(pts).padStart(10)}, ${String(pts).padStart(10)}, ${String(0).padStart(8)}, ${String(0).padStart(8)}, d41d8cd98f00b204e9800998ecf8427e, S=1, ${String(34).padStart(8)}, ${createHash('md5').update(encoder.finish()).digest('hex')}`);
        expect(ours,name).toEqual(lines);packets+=ours.length;
      }
    }
    expect([files,packets]).toEqual([48,336]);
  }finally{rmSync(root,{recursive:true,force:true});}
},600000);

it('matches native for every compression level, LPC type, order method, layout, rate, input codec, time limit and bitexact variant',async()=>{
  checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-flac-encoder-wide-'));
  try{
    const ffmpeg=await nodeFfmpeg(root,333);
    const inputs:Case[]=[
      {name:'st',samples:20011,channels:2,layout:'stereo',rate:44100,bits:16,args:[]},
      {name:'st24',samples:9001,channels:2,layout:'stereo',rate:48000,bits:24,args:[]},
      {name:'mono8k',samples:4100,channels:1,layout:'mono',rate:8000,bits:16,args:[]},
      {name:'c3',samples:5003,channels:3,layout:'3.0',rate:22050,bits:16,args:[]},
      {name:'quad',samples:5003,channels:4,layout:'quad',rate:32000,bits:24,args:[]},
      {name:'c5',samples:5003,channels:5,layout:'5.0',rate:96000,bits:16,args:[]},
      {name:'side51',samples:7001,channels:6,layout:'5.1(side)',rate:44100,bits:16,args:[]},
      {name:'back51',samples:7001,channels:6,layout:'FL+FR+FC+LFE+BL+BR',rate:44100,bits:16,args:[]},
      {name:'c61',samples:4001,channels:7,layout:'6.1',rate:48000,bits:16,args:[]},
      {name:'c71',samples:4001,channels:8,layout:'7.1',rate:192000,bits:24,args:[]},
      {name:'odd',samples:3000,channels:2,layout:'stereo',rate:12345,bits:16,args:[]},
      {name:'r64k',samples:3000,channels:1,layout:'mono',rate:64000,bits:16,args:[]},
      {name:'r11k',samples:3000,channels:2,layout:'stereo',rate:11025,bits:24,args:[]},
      {name:'short',samples:1000,channels:2,layout:'stereo',rate:44100,bits:16,args:[]}
    ];
    for(const [index,input] of inputs.entries())makeWav(root,input,index*7+3);
    // Other PCM sources: pcm_s32le keeps only 24 bits; G.711 and big-endian 24-bit decode to s16/s32 without conversion.
    for(const [name,codec] of [['s32','pcm_s32le'],['alaw','pcm_alaw'],['mulaw','pcm_mulaw']] as const)execFileSync(native,['-v','error','-y','-f','s16le','-ar','8000','-ac','2','-i',join(root,'st.raw'),'-c:a',codec,'-fflags','+bitexact','-flags','+bitexact',join(root,`${name}.wav`)]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'st.raw'),'-c:a','pcm_s24be','-f','s24be',join(root,'st.s24be')]);
    // Without -bitexact the WAV muxer writes LIST/INFO ISFT=Lavf...; native replaces that encoder tag (or drops it under -bitexact).
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'st.raw'),join(root,'isft.wav')]);
    const rows:(readonly string[])[]=[];
    for(let level=0;level<=12;level++)rows.push(['-i','/st.wav','-compression_level',String(level)],['-i','/st24.wav','-compression_level',String(level)]);
    for(const type of ['none','fixed','levinson'])for(const method of ['estimation','2level','4level','8level','search','log'])for(const level of [0,3,5,8,12])rows.push(['-i','/st24.wav','-compression_level',String(level),'-lpc_type',type,'-prediction_order_method',method]);
    for(const input of inputs.slice(2))for(const level of ['2','5','8'])rows.push(['-i',`/${input.name}.wav`,'-compression_level',level]);
    for(const name of ['s32','alaw','mulaw'])rows.push(['-i',`/${name}.wav`],['-i',`/${name}.wav`,'-compression_level','1']);
    rows.push(['-f','s24be','-ar','44100','-ac','2','-i','/st.s24be'],['-f','s16le','-ar','44100','-ac','2','-i','/st.raw','-f','flac'],['-f','s16le','-ar','8000','-ac','1','-guess_layout_max','0','-i','/st.raw','-c:a','flac']);
    for(const extra of [['-bitexact'],['-fflags','+bitexact'],['-t','0'],['-t','0.05'],['-to','0.3'],['-t','0.2','-compression_level','8'],['-ch_mode','auto','-exact_rice_parameters','0','-multi_dim_quant','false','-lpc_passes','1'],['-compression_level','-1'],['-lpc_type','-1','-prediction_order_method','-1']])rows.push(['-i','/st.wav',...extra]);
    rows.push(['-t','0.1','-i','/st.wav'],['-to','0.15','-i','/st24.wav','-compression_level','6'],['-i','/isft.wav'],['-i','/isft.wav','-bitexact']);
    let compared=0;
    for(const [index,args] of rows.entries()){
      const name=`w${index}`;execFileSync(native,['-v','error','-y',...args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value),join(root,`${name}.native.flac`)]);
      const result=await ffmpeg.exec([...args,`/${name}.flac`]);expect(result.exitCode,`${args.join(' ')} ${JSON.stringify(result.diagnostics)}`).toBe(0);
      expect(readFileSync(join(root,`${name}.flac`)).equals(readFileSync(join(root,`${name}.native.flac`))),args.join(' ')).toBe(true);compared++;
    }
    expect(compared).toBe(26+90+36+6+3+9+4);
  }finally{rmSync(root,{recursive:true,force:true});}
},900000);

it('opens the encoder like native when nothing is selected: empty sources use select_blocksize, output -t 0 the first decoded frame',async()=>{
  checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-flac-encoder-empty-'));
  try{
    const ffmpeg=await nodeFfmpeg(root,333);
    writeFileSync(join(root,'empty.raw'),new Uint8Array(0));
    for(const [name,layout,rate,bits] of [['empty','stereo',44100,16],['empty24','mono',48000,24],['empty51','5.1',96000,16]] as const)
      execFileSync(native,['-v','error','-y','-f','s16le','-ar',String(rate),'-ch_layout',layout,'-i',join(root,'empty.raw'),'-c:a',bits===16?'pcm_s16le':'pcm_s24le','-fflags','+bitexact','-flags','+bitexact',join(root,`${name}.wav`)]);
    // Shorter than one packet span (1001 samples), exactly 16 samples, and longer than the span.
    for(const [index,c] of ([{name:'short',samples:1001,channels:2,layout:'stereo',rate:44100,bits:16,args:[]},{name:'short24',samples:2001,channels:1,layout:'mono',rate:48000,bits:24,args:[]},{name:'min16',samples:16,channels:2,layout:'stereo',rate:44100,bits:16,args:[]},{name:'long',samples:10007,channels:2,layout:'stereo',rate:44100,bits:16,args:[]}] satisfies Case[]).entries())makeWav(root,c,index+41);
    const rows:(readonly string[])[]=[];
    for(const name of ['empty','empty24','empty51'])for(const level of ['0','1','5','8','12'])rows.push(['-i',`/${name}.wav`,'-compression_level',level]);
    rows.push(['-t','0','-i','/empty.wav'],['-i','/empty.wav','-t','0'],['-f','s16le','-ar','44100','-ac','2','-i','/empty.raw'],['-f','s24le','-ar','44100','-ac','2','-i','/empty.raw','-compression_level','1'],['-f','s16le','-ar','8000','-ac','1','-i','/empty.raw','-compression_level','0']);
    for(const name of ['short','short24','min16','long'])for(const level of ['0','5'])rows.push(['-i',`/${name}.wav`,'-t','0','-compression_level',level]);
    rows.push(['-f','s16le','-ar','44100','-ac','2','-i','/short.raw','-t','0'],['-f','s16le','-ar','48000','-ac','2','-i','/short.raw','-t','0'],['-t','0','-i','/short.wav']);
    let compared=0;
    for(const [index,args] of rows.entries()){
      const name=`e${index}`;execFileSync(native,['-v','error','-y',...args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value),join(root,`${name}.native.flac`)]);
      const result=await ffmpeg.exec([...args,`/${name}.flac`]);expect(result.exitCode,`${args.join(' ')} ${JSON.stringify(result.diagnostics)}`).toBe(0);
      expect(readFileSync(join(root,`${name}.flac`)).equals(readFileSync(join(root,`${name}.native.flac`))),args.join(' ')).toBe(true);compared++;
    }
    expect(compared).toBe(15+5+8+3);
    // STREAMINFO min/max block size: select_blocksize(44100, 105 ms)=4608 for an empty source, the 1001-sample first frame for output -t 0.
    expect(readFileSync(join(root,'e0.flac')).subarray(8,12).toString('hex')).toBe('04800480');
    expect(readFileSync(join(root,'e2.flac')).subarray(8,12).toString('hex')).toBe('12001200');
    expect(readFileSync(join(root,'e20.flac')).subarray(8,12).toString('hex')).toBe('03e903e9');
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);

it('streams through a custom filesystem and the CLI launcher with the same bytes as native',async()=>{
  checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-flac-encoder-paths-'));
  try{
    const c:Case={name:'paths',samples:23003,channels:2,layout:'stereo',rate:44100,bits:16,args:[]};makeWav(root,c,99);
    const wav=readFileSync(join(root,'paths.wav'));
    for(const level of ['0','5','8']){
      execFileSync(native,['-v','error','-y','-i',join(root,'paths.wav'),'-compression_level',level,join(root,`native-${level}.flac`)]);
      const expected=readFileSync(join(root,`native-${level}.flac`));
      // Provider path: 7-byte reads, every write recorded, one commit.
      const chunks:Uint8Array[]=[];let commits=0,aborts=0;
      const filesystem:VirtualFileSystem={async openRead():Promise<ReadHandle>{return {size:BigInt(wav.length),async readAt(offset,length){return wav.subarray(Number(offset),Number(offset)+Math.min(length,7));}};},async openWrite(){return {async write(bytes){chunks.push(bytes.slice());},async commit(){commits++;},async abort(){aborts++;}};}};
      const result=await new FFmpeg({filesystem,backend:createMediaBackend(),budget:{...budget,maxBufferBytes:61}}).exec(['-i','/in.wav','-compression_level',level,'/out.flac']);
      expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect([commits,aborts]).toEqual([1,0]);expect(Math.max(...chunks.map(chunk=>chunk.length))).toBeLessThanOrEqual(61);
      expect(Buffer.concat(chunks).equals(expected),`provider ${level}`).toBe(true);
      // Launcher path (tools/cli/run.mjs, Node filesystem rooted at the temporary directory).
      const launched=spawnSync(process.execPath,['tools/cli/run.mjs','--root',root,'--','-y','-i','/paths.wav','-compression_level',level,`/launcher-${level}.flac`],{encoding:'utf8',timeout:120000});
      expect(launched.status,launched.stderr).toBe(0);expect(JSON.parse(launched.stdout.trim().split('\n').at(-1)!).exitCode).toBe(0);
      expect(readFileSync(join(root,`launcher-${level}.flac`)).equals(expected),`launcher ${level}`).toBe(true);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);

it('refuses what native rejects with its status and what is not ported, before creating any output',async()=>{
  checkReference();const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-flac-encoder-refusals-'));
  try{
    const ffmpeg=await nodeFfmpeg(root,4096);
    makeWav(root,{name:'in',samples:5000,channels:2,layout:'stereo',rate:44100,bits:16,args:[]},5);makeWav(root,{name:'tiny',samples:9,channels:1,layout:'mono',rate:44100,bits:16,args:[]},6);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a','pcm_u8','-fflags','+bitexact','-flags','+bitexact',join(root,'u8.wav')]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-c:a','pcm_f32le','-fflags','+bitexact','-flags','+bitexact',join(root,'f32.wav')]);
    // A WAV with a LIST/INFO title: native copies it into the VORBIS_COMMENT block; that path is not ported. AIFF
    // (NAME/AUTH/ANNO) and other containers' metadata are not detected, so they are refused outright.
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-metadata','title=Hello','-fflags','+bitexact',join(root,'tagged.wav')]);
    execFileSync(native,['-v','error','-y','-f','s16le','-ar','44100','-ac','2','-i',join(root,'in.raw'),'-fflags','+bitexact',join(root,'in.aiff')]);
    const nativeStatus=(args:readonly string[],output:string)=>spawnSync(native,['-v','error','-y',...args.map(value=>value.startsWith('/')?join(root,value.slice(1)):value),join(root,'native-'+output.slice(1))],{timeout:30000}).status;
    let refused=0;
    for(const [args,status,code,message] of [
      // Native's own errors (EINVAL, exit 234).
      [['-i','/in.wav','-c:a','pcm_s16le'],234,'unsupported-command','Invalid audio stream. Exactly one FLAC audio stream is required.'],
      [['-i','/in.wav','-compression_level','13'],234,'unsupported-command','invalid compression level: 13'],
      [['-i','/in.wav','-lpc_type','5'],222,'unsupported-command',"Value 5.000000 for parameter 'lpc_type' out of range [-1 - 3]"],
      [['-i','/in.wav','-lpc_passes','0'],222,'unsupported-command',"Value 0.000000 for parameter 'lpc_passes' out of range [1 - 2.14748e+09]"],
      [['-i','/tiny.wav'],234,'unsupported-command','invalid block size: 9'],
      [['-i','/in.wav','-t','0.0002'],234,'unsupported-command','invalid block size: 9'],
      // Output -t 0 opens the encoder with the first decoded frame (9 samples here) before dropping it.
      [['-i','/tiny.wav','-t','0'],234,'unsupported-command','invalid block size: 9'],
      // Native accepts these; they are refused as not implemented.
      [['-i','/in.wav','-ch_mode','mid_side'],0,'unsupported-command','ch_mode other than auto is not implemented'],
      [['-i','/in.wav','-exact_rice_parameters','1'],0,'unsupported-command','exact_rice_parameters is not implemented'],
      [['-i','/in.wav','-multi_dim_quant','1'],0,'unsupported-command','multi_dim_quant is not implemented'],
      [['-i','/in.wav','-lpc_passes','2'],0,'unsupported-command','lpc_passes above 1 is not implemented'],
      [['-i','/in.wav','-lpc_type','cholesky'],0,'unsupported-command','Cholesky LPC analysis is not implemented'],
      [['-i','/in.wav','-compression_level','2','-lpc_type','levinson'],0,'unsupported-command','minimum prediction order 0'],
      [['-i','/in.wav','-af','volume=0.5'],0,'unsupported-command','FLAC encoding with -af is not implemented'],
      [['-i','/in.wav','-ar','22050'],0,'unsupported-command','FLAC encoding with -ar is not implemented'],
      [['-i','/in.wav','-ac','1'],0,'unsupported-command','FLAC encoding with -ac is not implemented'],
      [['-ss','0.01','-i','/in.wav'],0,'unsupported-command','FLAC encoding with -ss is not implemented'],
      [['-i','/in.wav','-frames:a','1'],0,'unsupported-command','FLAC encoding with -frames is not implemented'],
      [['-i','/u8.wav'],0,'unsupported-command','FLAC encoding from pcm_u8 needs a sample format conversion'],
      [['-i','/f32.wav'],0,'unsupported-command','FLAC encoding from pcm_f32le needs a sample format conversion'],
      [['-i','/tagged.wav'],0,'unsupported-command','Input metadata for the FLAC muxer is not implemented'],
      [['-i','/in.aiff'],0,'unsupported-command','FLAC encoding from aiff input is not implemented']
    ] as const){
      const output=`/r${refused}.flac`;expect(nativeStatus(args,output),args.join(' ')).toBe(status);
      const result=await ffmpeg.exec([...args,output]);
      expect([result.exitCode===0,result.diagnostics.at(-1)?.code,result.outputs],args.join(' ')).toEqual([false,code,[]]);
      expect(result.diagnostics.at(-1)?.message,args.join(' ')).toContain(message);if(status)expect(result.exitCode).toBe(status);
      expect(existsSync(join(root,output.slice(1))),args.join(' ')).toBe(false);refused++;
    }
    expect(refused).toBe(22);
  }finally{rmSync(root,{recursive:true,force:true});}
},300000);
