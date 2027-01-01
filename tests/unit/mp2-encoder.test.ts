import {describe,expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {createMp2Encoder,decodeMpaHeader,emptyMpaHeader,MP2_ENCODER_SAMPLE_RATES,Mp2EncodeError,Mp3Decoder,mp2EncoderTables,mp2PacketSizer,planMp2Encoder} from '@edge-ffmpeg/avcodec';
import {ExecutionError,FFmpeg} from '@edge-ffmpeg/core';
import type {MediaPacket,ReadHandle,WriteHandle} from '@edge-ffmpeg/core';
import {containerFormat,outputContainerFor,validateWavOutput} from '@edge-ffmpeg/containers';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {parseArgv} from '@edge-ffmpeg/cli';
import {muxMp2} from '../../packages/containers/src/mp2-raw.js';
import {encodeMp2Packets,mp2StreamTotals,parseMp2BitRate,planMp2Output} from '../../packages/avformat/src/mp2-encode-packets.js';
import {collectingOutput} from '../helpers/output.js';

const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
/** The Layer II column of ISO 11172-3 / 13818-3 Table 2 (kb/s), restated as data. */
const LAYER2_KBPS=[[0,32,48,56,64,80,96,112,128,160,192,224,256,320,384],[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160]];
/** Sine, noise, square and near-silence phases: every scale factor range and transmission pattern. */
function synth(samples:number,channels:number,seed:number):Int16Array{
  const out=new Int16Array(samples*channels);let state=seed>>>0||1;
  for(let n=0;n<samples;n++)for(let c=0;c<channels;c++){
    state=(Math.imul(state,1664525)+1013904223)>>>0;
    const phase=Math.floor(n/1500)%4,noise=(state>>>16)-32768;
    out[n*channels+c]=phase===0?Math.round(15000*Math.sin(n*(0.02+c*0.01))):phase===1?noise:phase===2?((n>>6)&1?30000:-30000):Math.round(noise/256);
  }
  return out;
}
/**
 * Independent restatement of mpa_encode_init's frame geometry from the C text: the float a goes through a Float32Array store
 * (not Math.fround), the padding increment is the 16.16 fraction of a, and the table choice follows ISO 11172-3 Annex B.2.
 */
function naivePlan(sampleRate:number,channels:number,bitRate:bigint){
  const lsf=sampleRate<32000?1:0,freqIndex=[44100,48000,32000].indexOf(lsf?sampleRate*2:sampleRate);
  const requested=Math.trunc(Number(BigInt.asIntN(32,bitRate))/1000);
  let index=LAYER2_KBPS[lsf]!.indexOf(requested,1);
  if(index<0||index>14){if(bitRate!==0n)return null;index=14;}
  const kbps=LAYER2_KBPS[lsf]![index]!,store=new Float32Array(2);
  store[0]=kbps*1000*1152;store[1]=store[0]!/(sampleRate*8);
  const a=store[1]!,perChannel=Math.trunc(kbps/channels);
  const table=lsf?4:(sampleRate===48000&&perChannel>=56)||(perChannel>=56&&perChannel<=80)?0:sampleRate!==48000&&perChannel>=96?1:sampleRate!==32000&&perChannel<=48?2:3;
  return {lsf,freqIndex,bitrateIndex:index,kbps,bitRate:bitRate===0n?BigInt(kbps*1000):bitRate,frameBits:Math.floor(a)*8,frameFracIncr:Math.floor((a-Math.floor(a))*65536),table,sblimit:[27,30,8,12,30][table]!};
}
/** A Layer II frame parsed with an independent reader written from ISO 11172-3 2.4.1.6 (no CRC, no joint stereo). */
function parseLayer2(frame:Uint8Array,sblimit:number,nbal:readonly number[],quant:readonly (readonly number[])[]){
  let bit=0;
  const read=(n:number)=>{let value=0;for(let i=0;i<n;i++){value=value*2+((frame[bit>>3]!>>(7-(bit&7)))&1);bit++;}return value;};
  const header=read(32),channels=((header>>>6)&3)===3?1:2;
  const alloc=Array.from({length:channels},()=>new Array<number>(sblimit).fill(0)),scfsi=Array.from({length:channels},()=>new Array<number>(sblimit).fill(0));
  for(let sb=0;sb<sblimit;sb++)for(let ch=0;ch<channels;ch++)alloc[ch]![sb]=read(nbal[sb]!);
  for(let sb=0;sb<sblimit;sb++)for(let ch=0;ch<channels;ch++)if(alloc[ch]![sb])scfsi[ch]![sb]=read(2);
  const scale=Array.from({length:channels},()=>Array.from({length:sblimit},()=>[0,0,0]));
  for(let sb=0;sb<sblimit;sb++)for(let ch=0;ch<channels;ch++){
    if(!alloc[ch]![sb])continue;
    const s=scale[ch]![sb]!;
    switch(scfsi[ch]![sb]){case 0:s[0]=read(6);s[1]=read(6);s[2]=read(6);break;case 1:s[0]=s[1]=read(6);s[2]=read(6);break;case 2:s[0]=s[1]=s[2]=read(6);break;default:s[0]=read(6);s[1]=s[2]=read(6);}
  }
  // Quantizer classes: [steps, bits per code, grouped].
  const classes:readonly (readonly [number,number,boolean])[]=[[3,5,true],[5,7,true],[7,3,false],[9,10,true],...[4,5,6,7,8,9,10,11,12,13,14,15,16].map(bits=>[2**bits-1,bits,false] as const)];
  for(let gr=0;gr<12;gr++)for(let sb=0;sb<sblimit;sb++)for(let ch=0;ch<channels;ch++){
    const a=alloc[ch]![sb]!;if(!a)continue;
    const [steps,bits,grouped]=classes[quant[sb]![a-1]!]!;
    if(grouped){if(read(bits)>=steps**3)throw new Error('invalid grouped code');}
    else for(let k=0;k<3;k++)if(read(bits)>=steps)throw new Error('invalid sample code');
  }
  const dataBits=bit;let trailing=0;while(bit<frame.length*8)trailing|=read(1);
  return {header,channels,alloc,scfsi,scale,dataBits,trailing};
}
/** ISO 11172-3 Table B.2 (a-d) / 13818-3 Table B.1: nbal per subband and the quantizer class per allocation code. */
function allocationTable(table:number){
  const row=(nbal:number,classes:readonly number[])=>({nbal,classes:[0,...classes]});
  const rows=table<2?[...Array(3).fill(row(4,[0,2,4,5,6,7,8,9,10,11,12,13,14,15,16])),...Array(8).fill(row(4,[0,1,2,3,4,5,6,7,8,9,10,11,12,13,16])),...Array(12).fill(row(3,[0,1,2,3,4,5,16])),...Array(7).fill(row(2,[0,1,16]))]
    :table<4?[...Array(2).fill(row(4,[0,1,3,4,5,6,7,8,9,10,11,12,13,14,15])),...Array(10).fill(row(3,[0,1,3,4,5,6,7]))]
    :[...Array(4).fill(row(4,[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14])),...Array(7).fill(row(3,[0,1,3,4,5,6,7])),...Array(19).fill(row(2,[0,1,3]))];
  return {nbal:rows.map(entry=>entry.nbal),quant:rows.map(entry=>entry.classes.slice(1))};
}
function memory(bytes:Uint8Array):ReadHandle{return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+length);}};}
function backend(files:Map<string,Uint8Array>,written:Map<string,()=>Uint8Array>){
  return new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return memory(input);},async openWrite(path):Promise<WriteHandle>{const out=collectingOutput();written.set(path,()=>out.bytes());return out.output;}},backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:1<<14,maxPendingPackets:4,maxCpuTimeMs:20000}});
}

describe('mp2 / mp2fixed encoder (mpegaudioenc.c)',()=>{
  it('plans every rate, channel count and bit rate like an independent restatement of mpa_encode_init',()=>{
    let planned=0,refused=0;
    for(const sampleRate of MP2_ENCODER_SAMPLE_RATES)for(const channels of [1,2])for(const bitRate of [0n,1000n,7999n,8000n,8999n,64000n,64999n,100000n,144000n,160000n,192000n,384000n,384999n,448000n,4294967296n+32000n,2147483648n+128000n]){
      const expected=naivePlan(sampleRate,channels,bitRate);
      if(expected===null){expect(()=>planMp2Encoder({sampleRate,channels,bitRate}),`${sampleRate}/${channels}/${bitRate}`).toThrow(/^bitrate -?\d+ is not allowed in mp2$/);refused++;continue;}
      const plan=planMp2Encoder({sampleRate,channels,bitRate});
      expect({lsf:plan.lsf,freqIndex:plan.freqIndex,bitrateIndex:plan.bitrateIndex,kbps:plan.kbps,bitRate:plan.bitRate,frameBits:plan.frameBits,frameFracIncr:plan.frameFracIncr,table:plan.table,sblimit:plan.sblimit},`${sampleRate}/${channels}/${bitRate}`).toEqual(expected);
      planned++;
    }
    expect({planned,refused}).toEqual({planned:96,refused:96});
    // The byte sizes: frame_size / 8 plus the padding byte whenever the 16.16 accumulator wraps.
    for(const [sampleRate,bitRate] of [[44100,128000n],[22050,56000n],[44100,384000n],[48000,64000n]] as const){
      const plan=planMp2Encoder({sampleRate,channels:2,bitRate}),next=mp2PacketSizer(plan);
      for(let k=1;k<=500;k++)expect(next()).toBe(plan.frameBits/8+(Math.floor(k*plan.frameFracIncr/65536)>Math.floor((k-1)*plan.frameFracIncr/65536)?1:0));
    }
    for(const [sampleRate,channels,bitRate] of [[8000,1,0n],[11025,2,0n],[96000,2,0n],[44100,3,0n],[44100,0,0n],[44100,2,-1n]] as const)expect(()=>planMp2Encoder({sampleRate,channels,bitRate})).toThrow(Mp2EncodeError);
  });
  it('builds the init tables like a restatement of the window rounding, exp2 scale factors and quantizer bit counts',()=>{
    const tables=mp2EncoderTables(),enwindow=Array.from({length:257},(_,i)=>tables.filterBank[i]!);
    // filter_bank[512 - i] mirrors filter_bank[i], negated except at multiples of 64.
    for(let i=1;i<257;i++)expect(tables.filterBank[512-i],String(i)).toBe(i%64===0?enwindow[i]:-enwindow[i]!|0);
    expect([enwindow[0],enwindow[64],enwindow[128],enwindow[192],enwindow[256]]).toEqual([0,53,509,1644,18760]);
    for(let i=0;i<64;i++){
      expect(tables.scaleFactorTable[i]).toBe(Math.max(1,Math.floor(Math.pow(2,(3-i)/3)*1048576)));
      expect(tables.scaleFactorShift[i]).toBe(6-Math.floor(i/3));
      expect(tables.scaleFactorMult[i]).toBe([32768,41285,52015][i%3]);
      expect(tables.scaleFactorInv[i]).toBe(new Float32Array([Math.pow(2,(i-3)/3)/1048576])[0]);
    }
    expect(Array.from(tables.totalQuantBits)).toEqual([60,84,108,120,144,180,216,252,288,324,360,396,432,468,504,540,576]);
    expect(Array.from(tables.scaleDiffTable.slice(58,70))).toEqual([0,0,0,0,1,1,2,3,3,4,4,4]);
  });
  it('writes frames an independent Layer II reader accepts: header, allocation, scale factors, sample codes and zero padding',()=>{
    let frames=0;
    for(const [arithmetic,sampleRate,channels,bitRate] of [['float',44100,2,0n],['fixed',44100,2,0n],['float',48000,1,64000n],['fixed',32000,1,32000n],['float',22050,2,96000n],['fixed',16000,1,8000n],['float',24000,2,160000n],['fixed',32000,2,384000n]] as const){
      const encoder=createMp2Encoder({arithmetic,sampleRate,channels,bitRate}),{plan}=encoder,pcm=synth(1152*7,channels,sampleRate+channels),{nbal,quant}=allocationTable(plan.table);
      const next=mp2PacketSizer(plan);
      for(let f=0;f<7;f++){
        const data=encoder.encodeFrame(pcm.slice(f*1152*channels,(f+1)*1152*channels));
        expect(data.length).toBe(next());
        // The decoder's own header parser and frame length formula agree with the encoder's sizes.
        const header=emptyMpaHeader(),word=(data[0]!<<24|data[1]!<<16|data[2]!<<8|data[3]!)>>>0;
        expect(decodeMpaHeader(header,word)).toBe(0);
        expect({layer:header.layer,sampleRate:header.sampleRate,bitRate:header.bitRate,nbChannels:header.nbChannels,frameSize:header.frameSize,lsf:header.lsf,errorProtection:header.errorProtection}).toEqual({layer:2,sampleRate,bitRate:plan.kbps*1000,nbChannels:channels,frameSize:data.length,lsf:plan.lsf,errorProtection:0});
        const parsed=parseLayer2(data,plan.sblimit,nbal,quant);
        expect(parsed.header>>>19).toBe(plan.lsf?0x1ffe:0x1fff);
        expect((parsed.header>>>9)&1).toBe(data.length*8>plan.frameBits?1:0);
        expect(parsed.header&0xff).toBe(channels===2?0x04:0xc4);
        expect(parsed.trailing).toBe(0);
        // Header, allocation, scfsi, scale factors and every sample code fit the frame; only zero padding bits follow.
        expect(parsed.dataBits).toBeGreaterThan(32);expect(parsed.dataBits).toBeLessThanOrEqual(data.length*8);
        expect(parsed.alloc.flat().some(value=>value>0)).toBe(true);
        frames++;
      }
    }
    expect(frames).toBe(56);
  });
  it('decodes back to the input shifted by the 481-sample encoder delay with a high signal-to-noise ratio',()=>{
    for(const [arithmetic,channels] of [['float',2],['fixed',1]] as const){
      const samples=1152*12,input=new Int16Array(samples*channels);
      for(let n=0;n<samples;n++)for(let c=0;c<channels;c++)input[n*channels+c]=Math.round(8000*Math.sin(2*Math.PI*n*(440+c*110)/48000));
      const encoder=createMp2Encoder({arithmetic,sampleRate:48000,channels,bitRate:384000n}),decoder=new Mp3Decoder({arithmetic:'fixed'});
      const output:number[][]=Array.from({length:channels},()=>[]);
      for(let f=0;f<12;f++){const frame=decoder.decode(encoder.encodeFrame(input.slice(f*1152*channels,(f+1)*1152*channels)))!;for(let c=0;c<channels;c++)output[c]!.push(...Array.from(frame.planes[c]!,Number));}
      // The analysis filter's initial_padding is the whole delay: the synthesis window adds none on top of it.
      let best=0,delay=0;
      for(let d=0;d<1200;d++){let dot=0;for(let n=3000;n<6000;n++)dot+=input[n*channels]!*output[0]![n+d]!;if(dot>best){best=dot;delay=d;}}
      expect(delay).toBe(481);
      let signal=0,noise=0;
      for(let n=2000;n<samples-delay;n++)for(let c=0;c<channels;c++){const x=input[n*channels+c]!,y=output[c]![n+delay]!;signal+=x*x;noise+=(x-y)**2;}
      expect(10*Math.log10(signal/noise),arithmetic).toBeGreaterThan(40);
    }
  });
  it('refuses malformed frames and honours cancellation',()=>{
    const encoder=createMp2Encoder({arithmetic:'float',sampleRate:44100,channels:2,bitRate:0n});
    expect(()=>encoder.encodeFrame(new Int16Array(1152))).toThrow('1152 interleaved samples');
    expect(()=>encoder.encodeFrame(new Float32Array(2304) as unknown as Int16Array)).toThrow(Mp2EncodeError);
    const controller=new AbortController();controller.abort();
    expect(()=>encoder.encodeFrame(new Int16Array(2304),controller.signal)).toThrow();
    expect(()=>createMp2Encoder({arithmetic:'double' as 'float',sampleRate:44100,channels:2,bitRate:0n})).toThrow('Unknown mp2 encoder arithmetic');
  });
});

describe('mp2 packets, options and muxing',()=>{
  it('parses the b AVOption like av_opt_set: expressions, SI suffixes, constants, llrint and native statuses',()=>{
    const cases:readonly (readonly [string,bigint])[]=[['128k',128000n],['128000',128000n],['0.192M',192000n],['8KiB-1536',64000n],['default',200000n],['min',0n],['none',0n],['max',0x7fffffffffffffffn],['64000.5',64000n],['64001.5',64002n],['1.6e5',160000n],['56k+499',56499n]];
    for(const [value,expected] of cases)expect(parseMp2BitRate(value,'darwin-arm64'),value).toBe(expected);
    const status=(value:string)=>{try{parseMp2BitRate(value,'darwin-arm64');return null;}catch(error){return [(error as ExecutionError).exitCode,(error as Error).message];}};
    expect(status('abc')).toEqual([234,'Unable to parse "b" option value "abc"']);
    expect(status('nan')).toEqual([234,'Unable to parse "b" option value "nan"']);
    expect(status('0/0')).toEqual([234,'Unable to parse "b" option value "0/0"']);
    expect(status('-5')).toEqual([222,"Value -5.000000 for parameter 'b' out of range [0 - 9.22337e+18]"]);
    expect(status('all')).toEqual([222,"Value -1.000000 for parameter 'b' out of range [0 - 9.22337e+18]"]);
    expect(status('1e19')?.[0]).toBe(222);
    expect(()=>planMp2Output('mp2fixed',2,44100,100000n)).toThrow('mp2fixed: bitrate 100 is not allowed in mp2');
    try{planMp2Output('mp2',2,44100,100000n);}catch(error){expect((error as ExecutionError).exitCode).toBe(234);}
    expect(()=>planMp2Output('mp2',2,8000,null)).toThrow(ExecutionError);
    // -ab is a CLI value option; -b:a reaches the backend through the generic -b entry.
    expect(parseArgv(['-i','/a.wav','-ab','128k','-b:a:0','96k','/b.mp2']).outputs[0]!.options).toEqual([{name:'-ab',value:'128k'},{name:'-b:a:0',value:'96k'}]);
  });
  it('frames PCM into 1152-sample packets with the initial padding shift, the last-frame duration rule and skip samples',async()=>{
    for(const [samples,channels] of [[0,1],[1,2],[670,1],[671,1],[672,2],[1152,2],[1153,1],[2304+100,2],[5000,1]] as const){
      const pcm=synth(samples,channels,samples+1),packets:MediaPacket[]=[];
      async function* source(){for(let start=0;start<samples;start+=777){const end=Math.min(samples,start+777);yield {streamIndex:0,data:new Uint8Array(pcm.buffer,start*channels*2,(end-start)*channels*2),pts:BigInt(start),dts:BigInt(start),duration:BigInt(end-start),timeBase:{num:1n,den:32000n},flags:1} satisfies MediaPacket;}}
      for await(const packet of encodeMp2Packets(source(),{arithmetic:'fixed',channels,sampleRate:32000,bitRate:64000n,startPts:0n,samples:BigInt(samples)}))packets.push(packet);
      const count=Math.ceil(samples/1152),tail=samples-(count-1)*1152,plan=planMp2Encoder({sampleRate:32000,channels,bitRate:64000n});
      expect(packets.length).toBe(count);
      packets.forEach((packet,index)=>{
        expect(packet.pts).toBe(BigInt(index*1152-481));expect(packet.dts).toBe(packet.pts);expect(packet.flags).toBe(1);
        const last=index===count-1,duration=last&&tail<1152?Math.min(tail+481,1152):1152;
        expect(packet.duration,`${samples}/${index}`).toBe(BigInt(duration));
        if(duration<1152){expect(packet.sideData?.length).toBe(1);expect(Array.from(packet.sideData![0]!.data)).toEqual([0,0,0,0,...new Uint8Array(new Uint32Array([1152-duration]).buffer),0,0]);}
        else expect(packet.sideData).toBeUndefined();
      });
      const totals=mp2StreamTotals(plan,BigInt(samples));
      expect(totals).toEqual({packets:BigInt(count),bytes:BigInt(packets.reduce((sum,packet)=>sum+packet.data.length,0)),durationSamples:count?BigInt((count-1)*1152+Number(packets.at(-1)!.duration)):0n});
    }
    async function* extra(){yield {streamIndex:0,data:new Uint8Array(8),pts:0n,dts:0n,duration:2n,timeBase:{num:1n,den:32000n},flags:1} satisfies MediaPacket;}
    await expect(async()=>{for await(const packet of encodeMp2Packets(extra(),{arithmetic:'float',channels:2,sampleRate:32000,bitRate:null,startPts:0n,samples:1n}))void packet;}).rejects.toThrow('exceeds the planned sample count');
  });
  it('registers the raw mp2 muxer with its extensions, default codec and init_muxer codec refusal',async()=>{
    const mux=containerFormat('mp2')!.mux!;
    for(const name of ['/a.mp2','/b.M2A','/c.mpa'])expect(outputContainerFor(name)?.name).toBe('mp2');
    expect(mux.defaultCodec).toBe('mp2');expect(mux.supports('mp2')).toBe(true);expect(mux.supports('pcm_s16le')).toBe(false);
    const refusal=mux.refuse!('pcm_s16le') as ExecutionError;
    expect([refusal.exitCode,refusal.message]).toEqual([234,'mp2 muxer supports only codec mp2 for type audio']);
    for(const name of ['aiff','au','s16le','u8','ircam','sox'])expect((containerFormat(name)!.mux!.refuse!('mp2') as ExecutionError).exitCode,name).toBe(234);
    expect((containerFormat('rso')!.mux!.refuse!('mp2',{channels:1,sampleRate:8000}) as ExecutionError).exitCode).toBe(183);
    for(const name of ['w64','avi','matroska'])expect(containerFormat(name)!.mux!.refuse!('mp2').message,name).toContain('not implemented');
    // ff_raw_write_packet: the payloads verbatim; a stream that differs from the planned totals aborts.
    const packet=(bytes:number[]):MediaPacket=>({streamIndex:0,data:Uint8Array.from(bytes),pts:0n,dts:0n,duration:1152n,timeBase:{num:1n,den:44100n},flags:1});
    async function* two(){yield packet([1,2,3]);yield packet([4,5]);}
    const sink=collectingOutput();await muxMp2(sink.output,two(),{maxWriteBytes:2,totals:{bitRate:0n,packets:2n,dataBytes:5n,durationSamples:2304n}});
    expect(Array.from(sink.bytes())).toEqual([1,2,3,4,5]);expect(sink.lengths).toEqual([2,1,2]);expect(sink.committed).toBe(true);
    const short=collectingOutput();
    await expect(muxMp2(short.output,two(),{maxWriteBytes:16,totals:{bitRate:0n,packets:3n,dataBytes:5n,durationSamples:2304n}})).rejects.toThrow('differ from the planned stream');
    expect(short.aborted).toBe(true);
  });
  it('sizes the WAVE_FORMAT_MPEG header from the encoder totals like ff_put_wav_header and refuses inconsistent geometry',()=>{
    const variable={bitRate:160001n,packets:4n,dataBytes:2089n,durationSamples:4608n};
    expect(()=>validateWavOutput({codec:'mp2',channels:2,sampleRate:44100,channelMask:3,coded:{blockAlign:523,frameSize:1152,variable}},4410n)).not.toThrow();
    expect(()=>validateWavOutput({codec:'mp2',channels:2,sampleRate:44100,channelMask:3,coded:{blockAlign:522,frameSize:1152,variable}},4410n)).toThrow('block_align');
    expect(()=>validateWavOutput({codec:'mp2',channels:2,sampleRate:44100,channelMask:3,coded:{blockAlign:523,frameSize:1152}},4410n)).toThrow('Invalid mp2 WAV geometry');
    expect(()=>validateWavOutput({codec:'adpcm_ima_wav',channels:2,sampleRate:44100,channelMask:3,coded:{blockAlign:1024,frameSize:1017,variable}},4410n)).toThrow();
  });
  it('matches digests recorded from the pinned native ffmpeg for raw, WAV and frame-hash outputs',async()=>{
    // [encoder, channels, rate, -b:a, samples, -f, sha256 of the native -bitexact output]
    const recorded:readonly (readonly [string,number,number,number|null,number,string,string])[]=[
      ['mp2',2,44100,null,6000,'mp2','215d429faaa1f245ea98ab9c15599db090e6d1d7fc6c9ce31f6545294d2b9abb'],
      ['mp2fixed',2,44100,null,6000,'mp2','a7a674170b5dfa18f3ff3de97ee8ad18b58d889b4e9cb33417ed0027054a6e87'],
      ['mp2',1,48000,64000,5000,'mp2','508445b167fbbe758e7796a58b4724513646ad1fca3971277773bbafd1ef09ee'],
      ['mp2fixed',1,32000,32000,3000,'mp2','646a079eaf36634c2574803e494408cf7000fa8a7651b80c1eadaf9b17b3cd51'],
      ['mp2',2,22050,96000,4000,'mp2','c2fc2815d9d9e5daa24f9191b89beb243098f57cb37901c1e20cdbfb623a51c3'],
      ['mp2fixed',1,16000,8000,2500,'mp2','8de5f22f5f6794f7460a2e0c415804b9ec7d9e5626b5cee2cb5182a197dd61e9'],
      ['mp2',2,24000,null,1,'mp2','b3cb5bd1d5f447135193dbdf96b80aa0670725b69a79895e7ce2d68a2dc7045c'],
      ['mp2fixed',2,48000,384000,1152,'mp2','7c9382aeeb4819d543bc5eab17a0670042fbd8068bd2a80b858d0393de020c27'],
      ['mp2',2,44100,128000,3000,'wav','9d11fb4d3ae9e9abb3819dad3ca5fbd55d5b29df45619d5a5442394447351d09'],
      ['mp2fixed',1,22050,48000,700,'wav','dcff36f80337c4e083306c2b8cec82b1eb74425db378584f5040de2264f9c8c7'],
      ['mp2',2,32000,192000,1700,'framemd5','d03dd64ec12f20ffe72c5bbd7cc81128e9d0e1e21866d08fa5d525f366ef3d97'],
      ['mp2fixed',1,16000,160000,100,'framecrc','1278b2702993d91cbc39fb93aa340eb4ea89cfa73659284e23e92703c58b7b01']
    ];
    for(const [encoder,channels,rate,bitRate,samples,format,digest] of recorded){
      const pcm=synth(samples,channels,rate+samples+channels),files=new Map([['/in.raw',new Uint8Array(pcm.buffer)]]),written=new Map<string,()=>Uint8Array>();
      const result=await backend(files,written).exec(['-f','s16le','-ar',String(rate),'-ac',String(channels),'-i','/in.raw','-c:a',encoder,...(bitRate===null?[]:['-b:a',String(bitRate)]),'-bitexact','-f',format,'/out']);
      expect(result.exitCode,`${encoder} ${format} ${JSON.stringify(result.diagnostics)}`).toBe(0);
      expect(sha(written.get('/out')!()),`${encoder} ${channels} ${rate} ${format}`).toBe(digest);
    }
  });
  it('refuses unported routes and invalid options before opening any output',async()=>{
    const files=new Map([['/in.raw',new Uint8Array(synth(2000,2,5).buffer)],['/six.raw',new Uint8Array(synth(100,6,5).buffer)]]),written=new Map<string,()=>Uint8Array>(),ffmpeg=backend(files,written);
    const raw=['-f','s16le','-ar','44100','-ac','2','-i','/in.raw'];
    const rows:readonly (readonly [readonly string[],number,string])[]=[
      [[...raw,'-c:a','mp2','-b:a','100k','/a.mp2'],234,'mp2: bitrate 100 is not allowed in mp2'],
      [[...raw,'-c:a','mp2','-b:a','-1','/a.mp2'],222,"Value -1.000000 for parameter 'b' out of range [0 - 9.22337e+18]"],
      [[...raw,'-c:a','pcm_s16le','/a.mp2'],234,'mp2 muxer supports only codec mp2 for type audio'],
      [[...raw,'-c:a','mp2','-f','s16le','/a.raw'],234,'s16le muxer supports only codec pcm_s16le for type audio'],
      [['-f','s16le','-ar','8000','-ac','2','-i','/in.raw','-c:a','mp2','/a.mp2'],1,"native's automatic conversion from 8000 Hz is not implemented"],
      [['-f','s16le','-ar','44100','-ac','6','-i','/six.raw','-c:a','mp2fixed','/a.mp2'],1,"native's automatic 6-channel downmix is not implemented"],
      [[...raw,'-c:a','mp2','-frames:a','2','/a.mp2'],1,'-frames with mp2'],
      [[...raw,'-c:a','pcm_s16le','-b:a','128k','/a.wav'],1,'implemented only for the mp2 and mp2fixed encoders'],
      [[...raw,'-c:a','mp2','/a.w64'],1,'W64 output of mp2 is not implemented'],
      [[...raw,'-c:a','mp2','/a.mkv'],1,'Matroska output of mp2'],
      [[...raw,'-c:a','mp2','-f','avi','/a.avi'],1,'AVI output of mp2']
    ];
    for(const [args,status,message] of rows){
      const result=await ffmpeg.exec(args as string[]);
      expect(result.exitCode,args.join(' ')).toBe(status);expect(result.diagnostics.at(-1)?.message,args.join(' ')).toContain(message);
    }
    expect(written.size).toBe(0);
  });
});
