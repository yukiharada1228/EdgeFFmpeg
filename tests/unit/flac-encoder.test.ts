import {describe,expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ReadHandle,VirtualFileSystem,WriteHandle} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {FlacEncoder,FlacEncoderError,flacMaxFrameSize,flacSelectBlocksize} from '@edge-ffmpeg/avcodec';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {containerFormat,containerOutputOptions,openWav,outputContainerFor} from '@edge-ffmpeg/containers';
import type {ContainerOutputStream} from '@edge-ffmpeg/containers';
import type {MediaPacket} from '@edge-ffmpeg/avutil';
import {fma} from '../../packages/avcodec/src/flac/encoder-fma.js';
import {BitWriter,Md5,crc16,crc8} from '../../packages/avcodec/src/flac/encoder-bits.js';
import {applyWelchWindow,computeAutocorr,computeLpcCoefs,lrintf,quantizeLpcCoefs,MAX_LPC_ORDER} from '../../packages/avcodec/src/flac/encoder-lpc.js';
import {flacChannelMaskTag,flacEncodedHeader,muxFlacEncoded,parseFlacEncoderOptions,usesLevinson} from '../../packages/containers/src/flac/encode-mux.js';
import {naiveCrc16,naiveCrc8,naiveDecodeFlac} from '../helpers/flac-naive-decoder.js';
import {collectingOutput} from '../helpers/output.js';

/** Deterministic test signals: interleaved little-endian s16 or s32 (24-bit values left-justified). */
function signal(kind:'sine'|'noise'|'silence'|'square'|'wasted'|'ramp',samples:number,channels:number,width:2|4,seed=1):Uint8Array{
  const out=new Uint8Array(samples*channels*width),view=new DataView(out.buffer);let state=seed>>>0;
  const random=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/2**32-0.5;};
  const peak=width===2?32767:8388607;
  for(let i=0;i<samples;i++)for(let ch=0;ch<channels;ch++){
    let value=kind==='sine'?Math.round(peak*0.6*Math.sin(2*Math.PI*(i*(ch+1)*440/44100))):kind==='noise'?Math.round(peak*1.8*random()):kind==='square'?((i>>5)&1?peak:-peak-1):kind==='wasted'?Math.round(peak*0.5*Math.sin(i/9+ch))&~15:kind==='ramp'?((i*37+ch*1000)%(2*peak))-peak:0;
    value=Math.max(-peak-1,Math.min(peak,value));
    if(width===2)view.setInt16((i*channels+ch)*2,value,true);else view.setInt32((i*channels+ch)*4,value*256+(ch&1?0x7f:0),true);
  }
  return out;
}
/** The samples the encoder codes: s16 as is, s32 shifted right by 8 (24 bits), per channel. */
function planar(data:Uint8Array,channels:number,width:2|4):bigint[][]{
  const view=new DataView(data.buffer,data.byteOffset,data.byteLength),count=data.length/width/channels,out=Array.from({length:channels},()=>[] as bigint[]);
  for(let i=0;i<count;i++)for(let ch=0;ch<channels;ch++)out[ch]!.push(BigInt(width===2?view.getInt16((i*channels+ch)*2,true):view.getInt32((i*channels+ch)*4,true)>>8));
  return out;
}
function md5Reference(data:Uint8Array,width:2|4):Uint8Array{
  if(width===2)return createHash('md5').update(data).digest();
  const view=new DataView(data.buffer,data.byteOffset,data.byteLength),bytes=new Uint8Array(data.length/4*3);
  for(let i=0;i<data.length/4;i++){const v=view.getInt32(i*4,true)>>8;bytes[i*3]=v&255;bytes[i*3+1]=(v>>8)&255;bytes[i*3+2]=(v>>16)&255;}
  return createHash('md5').update(bytes).digest();
}
/** Encode a whole buffer the way the muxer feeds the encoder and wrap it in the native header. */
function encodeFile(data:Uint8Array,options:{channels:number;width:2|4;rate:number;frameSize:number;level?:number;lpcType?:'none'|'fixed'|'levinson';method?:'estimation'|'2level'|'4level'|'8level'|'search'|'log'}){
  const {channels,width,rate,frameSize}=options,encoder=new FlacEncoder({sampleRate:rate,channels,sampleFormat:width===2?'s16':'s32',frameSize,...(options.level===undefined?{}:{compressionLevel:options.level}),...(options.lpcType?{lpcType:options.lpcType}:{}),...(options.method?{predictionOrderMethod:options.method}:{})});
  const block=channels*width,packets:Uint8Array[]=[];
  for(let at=0;at<data.length;at+=encoder.frameSize*block){const chunk=data.slice(at,Math.min(data.length,at+encoder.frameSize*block));packets.push(encoder.encode(chunk,chunk.length/block));}
  const extradata=encoder.extradata,streamInfo=encoder.finish(),header=flacEncodedHeader(streamInfo,{bitexact:true,channelMask:null});
  const file=new Uint8Array(header.length+packets.reduce((sum,packet)=>sum+packet.length,0));file.set(header);let at=header.length;for(const packet of packets){file.set(packet,at);at+=packet.length;}
  return {file,packets,extradata,streamInfo,encoder};
}

describe('FLAC encoder against an independent naive decoder',()=>{
  it('round-trips every level, LPC type and order method losslessly with consistent STREAMINFO, CRCs and MD5',()=>{
    let checked=0;
    for(const [channels,width,rate] of [[1,2,44100],[2,2,48000],[2,4,44100],[6,2,48000],[3,4,96000],[8,2,8000]] as const)
      for(const kind of ['sine','noise','silence','square','wasted','ramp'] as const)for(const level of [0,2,3,5,8,12]){
        const samples=kind==='noise'?1531:2777,data=signal(kind,samples,channels,width,channels*7+level),frameSize=level<3?1152:1024;
        const {file,packets,extradata,streamInfo,encoder}=encodeFile(data,{channels,width,rate,frameSize,level});
        const decoded=naiveDecodeFlac(file),bits=width===2?16:24;
        expect(decoded.streamInfo).toMatchObject({minBlock:frameSize,maxBlock:frameSize,sampleRate:rate,channels,bits,samples:BigInt(samples),minFrame:Math.min(...packets.map(packet=>packet.length)),maxFrame:Math.max(...packets.map(packet=>packet.length))});
        expect(Buffer.from(decoded.streamInfo.md5).equals(md5Reference(data,width))).toBe(true);
        // The header STREAMINFO (extradata) has min frame 0, the verbatim max frame bound, no count and no MD5.
        expect([...extradata.subarray(4,7)]).toEqual([0,0,0]);expect((extradata[7]!<<16|extradata[8]!<<8|extradata[9]!)).toBe(flacMaxFrameSize(frameSize,channels,bits));expect(extradata[13]!&15).toBe(0);expect(extradata.subarray(14).every(byte=>byte===0)).toBe(true);expect(streamInfo.subarray(0,4)).toEqual(extradata.subarray(0,4));
        expect(decoded.frames.map(frame=>frame.number)).toEqual(packets.map((_,index)=>index));
        expect(decoded.frames.map(frame=>frame.size)).toEqual(packets.map(packet=>packet.length));
        const expected=planar(data,channels,width);
        for(let ch=0;ch<channels;ch++)expect(decoded.frames.flatMap(frame=>frame.samples[ch]!)).toEqual(expected[ch]);
        // Every frame stays within the verbatim bound flac_get_max_frame_size gives for its block size.
        for(const frame of decoded.frames)expect(frame.size).toBeLessThanOrEqual(flacMaxFrameSize(frame.blocksize,channels,bits));
        if(kind==='silence')expect(decoded.frames.every(frame=>frame.subframeTypes.every(type=>type===0))).toBe(true);
        if(level<3||kind==='silence')expect(decoded.frames.every(frame=>frame.subframeTypes.every(type=>type<32))).toBe(true);
        expect(encoder.frameSize).toBe(frameSize);checked++;
      }
    for(const lpcType of ['none','fixed','levinson'] as const)for(const method of ['estimation','2level','4level','8level','search','log'] as const)for(const level of [0,5,8]){
      const data=signal('noise',3001,2,4,level+1),decoded=naiveDecodeFlac(encodeFile(data,{channels:2,width:4,rate:44100,frameSize:4096,level,lpcType,method}).file);
      expect(decoded.frames.flatMap(frame=>frame.samples[1]!)).toEqual(planar(data,2,4)[1]);
      if(lpcType!=='levinson')expect(decoded.frames.every(frame=>frame.subframeTypes.every(type=>type<32))).toBe(true);
      if(lpcType==='none')expect(decoded.frames.every(frame=>frame.subframeTypes.every(type=>type<=8))).toBe(true);
      checked++;
    }
    expect(checked).toBe(6*6*6+54);
  },120000);
  it('codes block size, sample rate and frame number fields like flacenc for table, explicit and non-standard values',()=>{
    const rows:[number,number,number,number][]=[];
    for(const [rate,frameSize] of [[44100,4096],[44100,4608],[48000,1152],[8000,512],[22050,2048],[12345,192],[11025,300],[64000,16],[96000,65535],[655340,256],[700001,1000],[192000,4096]] as const){
      const tail=frameSize>17?17:5,data=signal('ramp',frameSize+tail,2,2),{file}=encodeFile(data,{channels:2,width:2,rate,frameSize,level:0});
      const decoded=naiveDecodeFlac(file);expect(decoded.streamInfo.sampleRate).toBe(rate);
      const header=file[decoded.frames[0]!.offset+2]!;rows.push([rate,frameSize,header>>4,header&15]);
      expect(decoded.frames.map(frame=>frame.blocksize)).toEqual([frameSize,tail]);
    }
    // bs_code: table index, 6 (8-bit) up to 256 samples, else 7; sr_code: table index, 12 kHz, 14 decahertz, 13 Hz, 0 from STREAMINFO.
    expect(rows).toEqual([[44100,4096,12,9],[44100,4608,5,9],[48000,1152,3,10],[8000,512,9,4],[22050,2048,11,6],[12345,192,1,13],[11025,300,7,13],[64000,16,6,12],[96000,65535,7,11],[655340,256,8,14],[700001,1000,7,0],[192000,4096,12,3]]);
    // Frame numbers beyond one UTF-8 byte.
    const many=new FlacEncoder({sampleRate:8000,channels:1,sampleFormat:'s16',frameSize:16,compressionLevel:0}),numbers:number[]=[];
    const parts:Uint8Array[]=[];for(let i=0;i<2200;i++)parts.push(many.encode(new Uint8Array(32),16));
    const header=flacEncodedHeader(many.finish(),{bitexact:true,channelMask:null}),file=new Uint8Array(header.length+parts.reduce((s,p)=>s+p.length,0));file.set(header);let at=header.length;for(const p of parts){file.set(p,at);at+=p.length;}
    for(const frame of naiveDecodeFlac(file).frames)numbers.push(frame.number);
    expect(numbers).toEqual(Array.from({length:2200},(_,i)=>i));
  });
  it('selects block sizes and verbatim bounds as select_blocksize and flac_get_max_frame_size do',()=>{
    expect([8000,22050,44100,48000,96000,192000].map(rate=>[flacSelectBlocksize(rate,27),flacSelectBlocksize(rate,105)])).toEqual([[192,576],[576,2304],[1152,4608],[1152,4608],[2304,8192],[4608,16384]]);
    expect(new FlacEncoder({sampleRate:44100,channels:2,sampleFormat:'s16',frameSize:0}).frameSize).toBe(4608);
    expect(new FlacEncoder({sampleRate:44100,channels:2,sampleFormat:'s16',frameSize:0,compressionLevel:1}).frameSize).toBe(1152);
    // Naive restatement: header 16 + channel subframe headers + samples (+1 bit for stereo side) + CRC 2.
    for(const [n,ch,bps] of [[4096,2,16],[4608,1,24],[17,6,16],[65535,8,24],[1000,2,24]] as const)
      expect(flacMaxFrameSize(n,ch,bps)).toBe(16+ch*Math.floor((bps+14)/8)+Math.floor(((ch===2?2*bps+1:ch*bps)*n+7)/8)+2);
  });
  it('refuses invalid geometry and misuse explicitly',()=>{
    const make=(options:Partial<ConstructorParameters<typeof FlacEncoder>[0]>)=>()=>new FlacEncoder({sampleRate:44100,channels:2,sampleFormat:'s16',frameSize:4096,...options});
    expect(make({channels:9})).toThrow('9 channels not supported (max 8)');
    expect(make({channels:0})).toThrow(FlacEncoderError);
    expect(make({sampleRate:1048576})).toThrow('1048576 Hz not supported');
    expect(make({compressionLevel:13})).toThrow('invalid compression level: 13');
    expect(make({frameSize:15})).toThrow('invalid block size: 15');
    expect(make({frameSize:65536})).toThrow('invalid block size: 65536');
    expect(make({sampleFormat:'flt' as 's16'})).toThrow('FLAC encoder input must be s16 or s32');
    const encoder=make({})();
    expect(()=>encoder.encode(new Uint8Array(4097*4),4097)).toThrow('Invalid FLAC encoder frame');
    expect(()=>encoder.encode(new Uint8Array(10),3)).toThrow('Invalid FLAC encoder frame');
    encoder.finish();expect(()=>encoder.finish()).toThrow('already flushed');expect(()=>encoder.encode(new Uint8Array(8),2)).toThrow('already flushed');
  });
});

describe('FLAC encoder arithmetic pieces against naive restatements',()=>{
  it('fast fma equals the exact BigInt fusedMultiplyAdd on random, cancelling and near-tie operands',()=>{
    let state=12345;const random=()=>{state=(Math.imul(state,1103515245)+12345)>>>0;return state/2**32;};
    const cases:[number,number,number][]=[];
    for(let i=0;i<20000;i++){
      const a=(random()-0.5)*2**Math.floor(random()*80-40),b=(random()-0.5)*2**Math.floor(random()*80-40);
      const kind=i%4,c=kind===0?(random()-0.5)*2**Math.floor(random()*80-40):kind===1?-(a*b):kind===2?-(a*b)*(1+2**-52):1;
      cases.push([a,b,c]);
    }
    // Exact midpoints: (1+2^-52)*(1+2^-52) - 1 needs the low product bits; 1 - w*w with w near 1 (Welch); powers of two.
    cases.push([1+2**-52,1+2**-52,-1],[1+2**-52,1-2**-53,-1],[2**27+1,2**27-1,-(2**54)],[0.75,0.75,-0.5625],[3,2**-1074,0],[2**600,2**600,1],[1e300,1e10,-1e300],[-0,5,-0],[0,-5,0]);
    for(const [a,b,c] of cases){const fast=fma(a,b,c),exact=fusedMultiplyAdd(a,b,c,53);expect(Object.is(fast,exact)||fast===exact,`${a} ${b} ${c}`).toBe(true);}
  });
  it('Welch window, autocorrelation and Levinson match a scalar restatement with explicit fused and split-reduction steps',()=>{
    const exact=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53);
    for(const len of [5,6,17,64,1000,1001,4096]){
      const data=Int32Array.from({length:len},(_,i)=>Math.round(30000*Math.sin(i*0.37)+((i*7919)%201)-100));
      const windowed=new Float64Array(len);applyWelchWindow(data,len,windowed);
      // lpc_apply_welch_window_c: w = 1 - w*w contracts to one fmsub.
      const c=2/(len-1),n2=len>>1,expected=new Float64Array(len);
      for(let i=0;i<len;i++){
        if(len&1){if(i===n2){expected[i]=0;continue;}const k=i<n2?i:len-1-i,w0=c-k-1;expected[i]=data[i]!*exact(-w0,w0,1);}
        else{const k=i<n2?n2-1-i:i-n2,w0=c-n2+k;expected[i]=data[i]!*exact(-w0,w0,1);}
      }
      expect(windowed).toEqual(expected);
      for(const lag of [6,8,12,32]){
        const padded=new Float64Array(len+40);padded.set(windowed,8);const autoc=new Float64Array(34);computeAutocorr(padded,8,len,lag,autoc);
        const at=(i:number)=>i<0?0:windowed[i]!,naive=new Float64Array(34);
        for(let j=0;j<lag;j++){let sum=1;for(let i=j;i<len;i++)sum=exact(at(i),at(i-j),sum);naive[j]=sum;}
        // The final even lag runs eight unfused products per vector iteration, then fused scalar steps.
        let sum=1;const count=len-(lag-1),blocked=count>=8?count-count%8:0;
        for(let t=0;t<count;t++){const i=lag-1+t;sum=t<blocked?sum+at(i)*at(i-lag):exact(at(i),at(i-lag),sum);}
        naive[lag]=sum;
        expect(autoc.subarray(0,lag+1)).toEqual(naive.subarray(0,lag+1));
        const lpc=new Float64Array(MAX_LPC_ORDER*MAX_LPC_ORDER);computeLpcCoefs(autoc,lag,lpc);
        // compute_lpc_coefs: the r reduction is unfused over the leading multiple of eight terms from order 9 on.
        const rows:number[][]=[];let err=autoc[0]!;
        for(let i=0;i<lag;i++){
          const last=rows[i-1]??[];let r=-autoc[i+1]!;const blockedTerms=i>=8?i-i%8:0;
          for(let j=0;j<i;j++)r=j<blockedTerms?r-last[j]!*autoc[i-j]!:exact(-last[j]!,autoc[i-j]!,r);
          if(err)r/=err;err*=exact(-r,r,1);
          const row=new Array<number>(i+1).fill(0);row[i]=r;
          for(let j=0;j<(i+1)>>1;j++){row[j]=exact(r,last[i-1-j]!,last[j]!);row[i-1-j]=exact(r,last[j]!,last[i-1-j]!);}
          rows.push(row);
        }
        for(let i=0;i<lag;i++)expect(Array.from(lpc.subarray(i*MAX_LPC_ORDER,i*MAX_LPC_ORDER+i+1))).toEqual(rows[i]);
      }
    }
  });
  it('quantizes LPC coefficients with lrintf rounding through float and keeps upstream scaling',()=>{
    expect([0.5,1.5,2.5,-0.5,-1.5,1.4999999,2**24+1,0.49999999999].map(lrintf)).toEqual([0,2,2,-0,-2,1,2**24,0].map(value=>value===0?0:value));
    // 0.49999999999 rounds to the float 0.5, then ties to even 0; 2^24+1 rounds to the float 2^24.
    for(const coefficients of [[1.9,-0.95],[0.3,0.2,0.1,0.05],[40000,-1],[0,0,0],[1e-7,-1e-7],[3.5,-3.25,1.125]]){
      const input=Float64Array.from(coefficients),copy=Float64Array.from(coefficients),out=new Int32Array(coefficients.length);
      const shift=quantizeLpcCoefs(input,0,coefficients.length,15,out,0,0,15,0);
      // Naive: largest shift <= 15 keeping max|c|*2^shift <= 16383, scale down at shift 0, error-feedback rounding.
      const qmax=16383,cmax=Math.max(...copy.map(Math.abs));
      if(cmax*2**15<1){expect([shift,...out]).toEqual([0,...coefficients.map(()=>0)]);continue;}
      let sh=15;while(cmax*2**sh>qmax&&sh>0)sh--;
      const scaled=sh===0&&cmax>qmax?copy.map(value=>value*(qmax/cmax)):copy;let error=0;const expected:number[]=[];
      for(const value of scaled){error-=value*2**sh;const q=Math.max(-qmax,Math.min(qmax,lrintf(error)));expected.push(q);error-=q;}
      expect([shift,...out]).toEqual([sh,...expected]);
    }
  });
  it('writes bits, CRCs and MD5 like naive bitwise versions',()=>{
    const buffer=new Uint8Array(64),writer=new BitWriter(buffer),bits:number[]=[];
    const push=(n:number,value:number)=>{for(let i=n-1;i>=0;i--)bits.push(Math.floor(value/2**i)%2);};
    for(const [n,value] of [[1,1],[7,0x55],[32,0xdeadbeef],[25,0x1abcdef],[3,5],[16,0xfff8],[0,0],[31,0],[8,255]] as const){writer.put(n,value);push(n,value>>>0);}
    writer.putSigned(5,-3);push(5,29);writer.putSigned(32,-2);push(32,0xfffffffe);writer.zeros(40);push(40,0);writer.flush();
    while(bits.length%8)bits.push(0);
    expect(Array.from(buffer.subarray(0,writer.bytes))).toEqual(Array.from({length:bits.length/8},(_,i)=>parseInt(bits.slice(i*8,i*8+8).join(''),2)));
    const data=Uint8Array.from({length:4099},(_,i)=>(i*131+7)&255);
    for(const length of [0,1,15,4099]){expect(crc8(data,length)).toBe(naiveCrc8(data.subarray(0,length)));expect(crc16(data,length)).toBe(naiveCrc16(data.subarray(0,length)));}
    for(const split of [0,1,63,64,65,4000]){const md5=new Md5();md5.update(data.subarray(0,split));md5.update(data.subarray(split));expect(Buffer.from(md5.final()).toString('hex')).toBe(createHash('md5').update(data).digest('hex'));}
    expect(()=>new BitWriter(new Uint8Array(1)).put(16,1)).toThrow('overflow');
  });
});

describe('FLAC encoding muxer',()=>{
  it('parses the flac encoder options like AVOptions and refuses what is not ported',()=>{
    expect(parseFlacEncoderOptions([])).toEqual({compressionLevel:5});
    expect(parseFlacEncoderOptions([{name:'-compression_level',value:'2'},{name:'-compression_level',value:'-7'}])).toEqual({compressionLevel:5});
    expect(parseFlacEncoderOptions([{name:'-compression_level',value:'12'},{name:'-lpc_type',value:'2'},{name:'-prediction_order_method',value:'log'}])).toEqual({compressionLevel:12,lpcType:'levinson',predictionOrderMethod:'log'});
    expect(parseFlacEncoderOptions([{name:'-lpc_type',value:'fixed'},{name:'-lpc_type',value:'-1'},{name:'-prediction_order_method',value:'4'},{name:'-ch_mode',value:'auto'},{name:'-ch_mode',value:'-1'},{name:'-exact_rice_parameters',value:'false'},{name:'-multi_dim_quant',value:'0'},{name:'-lpc_passes',value:'1'}])).toEqual({compressionLevel:5,predictionOrderMethod:'search'});
    expect(usesLevinson({compressionLevel:2})).toBe(false);expect(usesLevinson({compressionLevel:3})).toBe(true);expect(usesLevinson({compressionLevel:8,lpcType:'fixed'})).toBe(false);expect(usesLevinson({compressionLevel:0,lpcType:'levinson'})).toBe(true);
    for(const [options,message,status] of [
      [[{name:'-compression_level',value:'13'}],'invalid compression level: 13',234],
      [[{name:'-compression_level',value:'5.0'}],'Unsupported value for -compression_level: 5.0',1],
      [[{name:'-lpc_type',value:'cholesky'}],'FLAC encoder Cholesky LPC analysis is not implemented',1],
      [[{name:'-lpc_type',value:'4'}],"Value 4.000000 for parameter 'lpc_type' out of range [-1 - 3]",222],
      [[{name:'-lpc_type',value:'levinson'},{name:'-compression_level',value:'1'}],'FLAC encoder Levinson LPC with minimum prediction order 0 (compression levels 1 and 2) is not implemented',1],
      [[{name:'-lpc_type',value:'levinson'},{name:'-compression_level',value:'2'}],'compression levels 1 and 2',1],
      [[{name:'-prediction_order_method',value:'6'}],"out of range [-1 - 5]",222],
      [[{name:'-compression_level',value:'9999999999'}],"Value 9999999999.000000 for parameter 'compression_level' out of range [-2.14748e+09 - 2.14748e+09]",222],
      [[{name:'-ch_mode',value:'mid_side'}],'FLAC encoder ch_mode other than auto is not implemented',1],
      [[{name:'-ch_mode',value:'0'}],'ch_mode other than auto',1],
      [[{name:'-exact_rice_parameters',value:'1'}],'FLAC encoder exact_rice_parameters is not implemented',1],
      [[{name:'-multi_dim_quant',value:'true'}],'FLAC encoder multi_dim_quant is not implemented',1],
      [[{name:'-lpc_passes',value:'2'}],'FLAC encoder lpc_passes above 1 is not implemented',1],
      [[{name:'-lpc_passes',value:'0'}],"Value 0.000000 for parameter 'lpc_passes' out of range [1 - 2.14748e+09]",222],
      [[{name:'-hash',value:'md5'}],'Unsupported output option: -hash',1]
    ] as const){
      let error:unknown;try{parseFlacEncoderOptions(options);}catch(caught){error=caught;}
      expect((error as Error).message,JSON.stringify(options)).toContain(message);expect((error as {exitCode?:number}).exitCode??1).toBe(status);
    }
  });
  it('writes the native header: STREAMINFO, encoder tag or bitexact vendor, channel mask tag and 8192 bytes of padding',()=>{
    const info=Uint8Array.from({length:34},(_,i)=>i+1);
    const plain=flacEncodedHeader(info,{bitexact:false,channelMask:0x3n}),exact=flacEncodedHeader(info,{bitexact:true,channelMask:0x3f}),tagged=flacEncodedHeader(info,{bitexact:false,channelMask:0x60f|0x30|0x100});
    const text=(bytes:Uint8Array)=>Buffer.from(bytes).toString('latin1');
    expect(text(plain.subarray(0,8))).toBe('fLaC\0\0\0\x22');expect(plain.subarray(8,42)).toEqual(info);
    expect(text(plain.subarray(42,90))).toBe('\x04\0\0\x2c\x0c\0\0\0Lavf63.1.102\x01\0\0\0\x14\0\0\0encoder=Lavf63.1.102');
    expect(text(plain.subarray(90,94))).toBe('\x81\0\x20\0');expect(plain.length).toBe(94+8192);expect(plain.subarray(94).every(byte=>byte===0)).toBe(true);
    expect(text(exact.subarray(42,106))).toBe('\x04\0\0\x38\x06\0\0\0ffmpeg\x01\0\0\0\x26\0\0\0WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x3f\x81\0\x20\0');
    expect(text(tagged)).toContain('\x02\0\0\0\x14\0\0\0encoder=Lavf63.1.102\x27\0\0\0WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x73f');
    expect([0x4,0x3,0x7,0x33,0x607,0x60f,0x70f,0x63f,0,null,0x40000,0x3f,0x60b,0x103].map(mask=>flacChannelMaskTag(mask))).toEqual([null,null,null,null,null,null,null,null,null,null,null,'0x3f','0x60b','0x103']);
    expect(()=>flacEncodedHeader(new Uint8Array(33),{bitexact:true,channelMask:null})).toThrow('Invalid FLAC STREAMINFO');
  });
  it('registers flac as an output-only encoding muxer with its options',()=>{
    const flac=containerFormat('flac')!;
    expect(flac.demux).toBeUndefined();expect(outputContainerFor('/A.FLAC')).toBe(flac);
    expect(flac.mux).toMatchObject({label:'FLAC',extensions:['.flac'],defaultCodec:'pcm_s16le',options:['-compression_level','-lpc_type','-prediction_order_method','-ch_mode','-exact_rice_parameters','-multi_dim_quant','-lpc_passes']});
    expect(flac.mux!.encoder!.codec).toBe('flac');expect(Object.isFrozen(flac.mux!.encoder)).toBe(true);
    for(const option of flac.mux!.options!)expect(containerOutputOptions.has(option)).toBe(true);
    expect(['pcm_s16le','pcm_s16be','pcm_u16le','pcm_alaw','pcm_mulaw','pcm_s24le','pcm_s24be','pcm_u24be','pcm_s32le','pcm_u32le','pcm_u8','pcm_s8','pcm_f32le','pcm_f64be'].map(codec=>flac.mux!.encoder!.input(codec as never))).toEqual(['pcm_s16le','pcm_s16le','pcm_s16le','pcm_s16le','pcm_s16le','pcm_s32le','pcm_s32le','pcm_s32le','pcm_s32le','pcm_s32le',null,null,null,null]);
    expect(flac.mux!.supports('pcm_s16le')&&flac.mux!.supports('pcm_s32le')&&!flac.mux!.supports('pcm_s24le')).toBe(true);
    expect(flac.mux!.encoder!.scratchBytes({codec:'pcm_s16le',channels:2,sampleRate:44100,options:[]},4096)).toBeGreaterThan(4096*4*4);
  });
  const stream=(overrides:Partial<ContainerOutputStream>={}):ContainerOutputStream=>({codec:'pcm_s16le',channels:1,sampleRate:8000,channelMask:null,layoutMask:0x4,channelLayout:'mono',samples:100n,bitexact:true,options:[],...overrides});
  const pcm=(samples:number,seed=0)=>{const data=new Uint8Array(samples*2),view=new DataView(data.buffer);for(let i=0;i<samples;i++)view.setInt16(i*2,Math.round(9000*Math.sin((i+seed)/5)),true);return data;};
  async function* packets(data:Uint8Array,size:number):AsyncIterable<MediaPacket>{for(let at=0;at<data.length;at+=size)yield {streamIndex:0,data:data.subarray(at,Math.min(data.length,at+size)),pts:null,dts:null,duration:null,timeBase:{num:1n,den:8000n},flags:1} satisfies MediaPacket;}
  it('regroups arbitrary PCM packets into encoder frames, writes in bounded chunks and commits once',async()=>{
    const data=pcm(100),sink=collectingOutput();
    await muxFlacEncoded(sink.output,stream(),packets(data,6),{maxWriteBytes:7,signal:new AbortController().signal,encoding:{frameSize:32,replay:()=>packets(data,10)}});
    expect(sink.committed).toBe(true);expect(Math.max(...sink.lengths)).toBeLessThanOrEqual(7);
    const decoded=naiveDecodeFlac(sink.bytes());
    expect(decoded.frames.map(frame=>frame.blocksize)).toEqual([32,32,32,4]);expect(decoded.streamInfo.samples).toBe(100n);
    expect(decoded.frames.flatMap(frame=>frame.samples[0]!)).toEqual(planar(data,1,2)[0]);
    expect(Buffer.from(decoded.streamInfo.md5).equals(createHash('md5').update(data).digest())).toBe(true);
  });
  it('aborts once and never commits when the replay differs, counts mismatch, packets are misaligned or the signal aborts',async()=>{
    const data=pcm(100);
    for(const [label,run,message] of [
      ['replay differs',(output:WriteHandle,signal:AbortSignal)=>muxFlacEncoded(output,stream(),packets(data,10),{maxWriteBytes:64,signal,encoding:{frameSize:32,replay:()=>packets(pcm(100,1),10)}}),'FLAC encoder passes produced different streams'],
      ['count',(output:WriteHandle,signal:AbortSignal)=>muxFlacEncoded(output,stream({samples:99n}),packets(data,10),{maxWriteBytes:64,signal,encoding:{frameSize:32,replay:()=>packets(data,10)}}),'planned sample count'],
      ['alignment',(output:WriteHandle,signal:AbortSignal)=>muxFlacEncoded(output,stream(),packets(data,3),{maxWriteBytes:64,signal,encoding:{frameSize:32,replay:()=>packets(data,3)}}),'Invalid FLAC encoder PCM packet'],
      ['write budget',(output:WriteHandle,signal:AbortSignal)=>muxFlacEncoded(output,stream(),packets(data,10),{maxWriteBytes:0,signal,encoding:{frameSize:32,replay:()=>packets(data,10)}}),'Invalid FLAC write budget']
    ] as const){
      let aborts=0,commits=0;const output:WriteHandle={async write(){},async commit(){commits++;},async abort(){aborts++;}};
      await expect(run(output,new AbortController().signal),label).rejects.toThrow(message);expect([aborts,commits],label).toEqual([1,0]);
    }
    const controller=new AbortController();let aborts=0,writes=0;
    const output:WriteHandle={async write(){if(++writes===3)controller.abort(new Error('stop'));},async commit(){throw new Error('no commit');},async abort(){aborts++;}};
    await expect(muxFlacEncoded(output,stream(),packets(data,10),{maxWriteBytes:16,signal:controller.signal,encoding:{frameSize:32,replay:()=>packets(data,10)}})).rejects.toThrow('stop');expect(aborts).toBe(1);
    const failing:WriteHandle={async write(){throw new Error('disk');},async commit(){},async abort(){throw new Error('abort failed');}};
    await expect(muxFlacEncoded(failing,stream(),packets(data,10),{maxWriteBytes:64,signal:new AbortController().signal,encoding:{frameSize:32,replay:()=>packets(data,10)}})).rejects.toThrow('FLAC output and abort failed');
  });
});

describe('WAV metadata detection for the FLAC encoder',()=>{
  const chunk=(id:string,payload:Uint8Array)=>{const out=new Uint8Array(8+payload.length+(payload.length&1));out.set(Buffer.from(id,'latin1'));new DataView(out.buffer).setUint32(4,payload.length,true);out.set(payload,8);return out;};
  const concat=(...parts:Uint8Array[])=>{const out=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;};
  const list=(type:string,...entries:Uint8Array[])=>chunk('LIST',concat(Buffer.from(type,'latin1'),...entries));
  function wav(...extra:Uint8Array[]):Uint8Array{
    const fmt=new Uint8Array(16),view=new DataView(fmt.buffer);view.setUint16(0,1,true);view.setUint16(2,1,true);view.setUint32(4,8000,true);view.setUint32(8,16000,true);view.setUint16(12,2,true);view.setUint16(14,16,true);
    const body=concat(Buffer.from('WAVE','latin1'),chunk('fmt ',fmt),...extra,chunk('data',new Uint8Array(8)));
    return concat(Buffer.from('RIFF','latin1'),Uint8Array.from([body.length&255,(body.length>>8)&255,0,0]),body);
  }
  it('marks LIST/INFO entries other than ISFT, other LIST types and unknown chunks as tags',async()=>{
    const software=chunk('ISFT',Buffer.from('Lavf63.1.102\0','latin1')),title=chunk('INAM',Buffer.from('Hello\0','latin1'));
    const rows:[string,Uint8Array,boolean][]=[
      ['plain',wav(),false],['JUNK and PAD',wav(chunk('JUNK',new Uint8Array(3)),chunk('PAD ',new Uint8Array(2))),false],['fact',wav(chunk('fact',new Uint8Array(4))),false],
      ['ISFT only',wav(list('INFO',software)),false],['two ISFT lists',wav(list('INFO',software),list('INFO',software)),false],['empty INFO',wav(list('INFO')),false],
      ['INAM',wav(list('INFO',software,title)),true],['adtl',wav(list('adtl',title)),true],['bext',wav(chunk('bext',new Uint8Array(602))),true],['id3',wav(chunk('id3 ',new Uint8Array(10))),true],['short LIST',wav(chunk('LIST',new Uint8Array(2))),true]
    ];
    for(const [label,bytes,tagged] of rows){
      const opened=await openWav({size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+length);}},{maxReadBytes:5});
      expect(opened.info.tags===true,label).toBe(tagged);expect('tags' in opened.info,label).toBe(tagged);
    }
  });
});

describe('FLAC encoding CLI routing',()=>{
  // Raw s16le mono at 8 kHz: 300 samples, so frames are one 300-sample block.
  const input=new Uint8Array(600);for(let i=0;i<300;i++)new DataView(input.buffer).setInt16(i*2,Math.round(8000*Math.sin(i/7)),true);
  function memory(bytes:Uint8Array):ReadHandle{return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+Math.min(length,5));}};}
  async function run(args:readonly string[],options:{numericProfile?:'darwin-arm64'|'linux-x64';source?:Uint8Array}={}){
    const sink=collectingOutput();let opens=0;
    const filesystem:VirtualFileSystem={async openRead(){return memory(options.source??input);},async openWrite(){opens++;return sink.output;}};
    const result=await new FFmpeg({filesystem,backend:createMediaBackend(options.numericProfile?{numericProfile:options.numericProfile}:{}),budget:{maxResidentBytes:4*1024*1024,maxBufferBytes:96,maxPendingPackets:4,maxCpuTimeMs:10000}}).exec(args);
    return {result,opens,sink,last:result.diagnostics.at(-1)};
  }
  const raw=['-f','s16le','-ar','8000','-i','/in.raw'];
  it('encodes raw PCM to .flac or -f flac with the first frame as block size and lossless samples',async()=>{
    for(const args of [[...raw,'/out.flac'],[...raw,'-c:a','flac','-f','flac','/out.bin'],[...raw,'-compression_level','8','-bitexact','/out.flac'],[...raw,'-t','0.02','/out.flac']]){
      const {result,sink}=await run(args);expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(sink.committed).toBe(true);
      const decoded=naiveDecodeFlac(sink.bytes()),count=args.includes('-t')?160:300;
      expect(decoded.frames.map(frame=>frame.blocksize)).toEqual([count]);expect(decoded.streamInfo.minBlock).toBe(count);
      expect(decoded.frames[0]!.samples[0]).toEqual(planar(input.subarray(0,count*2),1,2)[0]);
      expect(Buffer.from(decoded.blocks[1]!.data).toString('latin1')).toContain(args.includes('-bitexact')?'ffmpeg':'encoder=Lavf63.1.102');
    }
    // Output -t 0: no frames, but ffmpeg opens the encoder with the first decoded frame (the whole 300-sample file, below
    // the 512-sample span) before dropping it, so STREAMINFO carries block size 300 and no frame sizes.
    const trimmed=await run([...raw,'-t','0','/out.flac']);expect(trimmed.result.exitCode).toBe(0);
    const decoded=naiveDecodeFlac(trimmed.sink.bytes());expect(decoded.frames).toEqual([]);expect(decoded.streamInfo).toMatchObject({minBlock:300,maxBlock:300,minFrame:flacMaxFrameSize(300,1,16),maxFrame:0,samples:0n});
    // A source with no samples: close_output's 0-sample dummy frame leaves frame_size 0, so flac_encode_init picks the
    // largest table size within block_time_ms[level] at 8 kHz: 105 ms -> 840 -> 576 (level 5), 27 ms -> 216 -> 192 (level 0).
    for(const [level,block] of [['5',576],['0',192]] as const){
      const empty=await run([...raw,'-compression_level',level,'/out.flac'],{source:new Uint8Array(0)});expect(empty.result.exitCode,JSON.stringify(empty.result.diagnostics)).toBe(0);
      const none=naiveDecodeFlac(empty.sink.bytes());expect(none.frames).toEqual([]);expect(none.streamInfo).toMatchObject({minBlock:block,maxBlock:block,minFrame:flacMaxFrameSize(block,1,16),maxFrame:0,samples:0n});
    }
    // Output -t 0 on a 10-sample file opens the encoder with 10 samples: Native's invalid block size (234), no output.
    const tiny=await run([...raw,'-t','0','/out.flac'],{source:input.subarray(0,20)});
    expect([tiny.result.exitCode,tiny.last?.message,tiny.opens]).toEqual([234,'invalid block size: 10',0]);
  });
  it('refuses unsupported FLAC encoding requests before opening the output',async()=>{
    for(const [args,code,message,status] of [
      [[...raw,'-c:a','pcm_s16le','/out.flac'],'unsupported-command','Invalid audio stream. Exactly one FLAC audio stream is required.',234],
      [[...raw,'-c:a','copy','/out.flac'],'unsupported-command','Exactly one FLAC audio stream is required',234],
      [[...raw,'-compression_level','13','/out.flac'],'unsupported-command','invalid compression level: 13',234],
      [[...raw,'-af','volume=0.5','/out.flac'],'unsupported-command','FLAC encoding with -af is not implemented',1],
      [[...raw,'-ar','16000','/out.flac'],'unsupported-command','FLAC encoding with -ar is not implemented',1],
      [[...raw,'-ac','2','/out.flac'],'unsupported-command','FLAC encoding with -ac is not implemented',1],
      [[...raw,'-ss','0.01','/out.flac'],'unsupported-command','FLAC encoding with -ss is not implemented',1],
      [['-ss','0','-f','s16le','-i','/in.raw','/out.flac'],'unsupported-command','FLAC encoding with -ss is not implemented',1],
      [[...raw,'-frames:a','1','/out.flac'],'unsupported-command','FLAC encoding with -frames is not implemented',1],
      [['-f','u8','-i','/in.raw','/out.flac'],'unsupported-command','FLAC encoding from pcm_u8 needs a sample format conversion, which is not implemented',1],
      [['-f','f32le','-i','/in.raw','/out.flac'],'unsupported-command','FLAC encoding from pcm_f32le',1],
      [[...raw,'-ch_mode','indep','/out.flac'],'unsupported-command','ch_mode other than auto',1],
      [[...raw,'-lpc_type','cholesky','/out.flac'],'unsupported-command','Cholesky',1],
      [[...raw,'-compression_level','5','/out.wav'],'unsupported-command','Unsupported output option: -compression_level',1],
      [['-f','s16le','-ar','8000','-ac','9','-i','/in.raw','/out.flac'],'unsupported-command','9 channels not supported (max 8)',234],
      [['-f','s16le','-ar','1048576','-i','/in.raw','/out.flac'],'unsupported-command','1048576 Hz not supported',234],
      [['-f','s16le','-ar','8000','-i','/in.raw','-t','0.001','/out.flac'],'unsupported-command','invalid block size: 8',234]
    ] as const){
      const {result,opens,last}=await run(args,{source:(args as readonly string[]).includes('9')?new Uint8Array(18*300):input});
      expect([result.exitCode,last?.code,opens],args.join(' ')).toEqual([status,code,0]);expect(last?.message).toContain(message);
    }
  });
  it('keeps Levinson LPC to the darwin-arm64 reference profile and allows the integer paths elsewhere',async()=>{
    const linux=await run([...raw,'/out.flac'],{numericProfile:'linux-x64'});
    expect([linux.result.exitCode,linux.opens]).toEqual([1,0]);expect(linux.last?.message).toBe('FLAC Levinson LPC arithmetic is only verified against the darwin-arm64 reference, not linux-x64; use -compression_level 0-2 or -lpc_type fixed');
    for(const extra of [['-compression_level','2'],['-lpc_type','fixed'],['-lpc_type','none','-compression_level','8']]){
      const ok=await run([...raw,...extra,'/out.flac'],{numericProfile:'linux-x64'}),reference=await run([...raw,...extra,'/out.flac']);
      expect(ok.result.exitCode).toBe(0);expect(Buffer.from(ok.sink.bytes()).equals(Buffer.from(reference.sink.bytes()))).toBe(true);
    }
  });
});
