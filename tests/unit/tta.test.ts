import {expect,it} from 'vitest';
import {crc32} from 'node:zlib';
import {decodeTtaFrame,encodeTtaFrame,parseTtaExtradata,ttaCrc32,ttaEncoderParameters,ttaFrameBytes,TtaError} from '@edge-ffmpeg/avcodec';
import type {TtaSampleFormat} from '@edge-ffmpeg/avcodec';
import {muxTta,openTta,planTtaMux,probeTta,ttaSeekFrame,validateTtaMux,TtaDemuxError,TtaMuxError} from '@edge-ffmpeg/containers';
import {ttaPredict} from '../../packages/avcodec/src/tta/data.js';
import {memoryInput} from '../helpers/wav.js';
import {collectingOutput} from '../helpers/output.js';

// ---- Independent naive restatement of ttaenc.c with C integer semantics (BigInt int32/uint32/uint64) and the
// word-based little-endian PutBitContext of put_bits.h (bit_buf, bit_left, buf_ptr, buf_end).
const i32=(x:bigint)=>BigInt.asIntN(32,x),u32=(x:bigint)=>BigInt.asUintN(32,x);
const SHIFT_1=[...Array.from({length:32},(_,k)=>1n<<BigInt(k)),...Array(8).fill(0x80000000n),0xffffffffn];
const shift16=(k:number)=>SHIFT_1[k+4]!;
function naivePred(x:bigint,k:bigint){return i32(BigInt.asUintN(64,(BigInt.asUintN(64,x)<<k)-BigInt.asUintN(64,x))>>k);}
type NaiveResult={packet:Uint8Array}|{refused:'uninitialized'|'assert'};
function naiveEncode(format:TtaSampleFormat,channels:number,data:Uint8Array,samples:number,BUF_BITS:32|64):NaiveResult{
 const bps=format==='u8'?1:format==='s16'?2:3,view=new DataView(data.buffer,data.byteOffset,data.byteLength);
 const get=(n:number)=>BigInt(format==='u8'?data[n]!-0x80:format==='s16'?view.getInt16(n*2,true):view.getInt32(n*4,true)>>8);
 let pktSize=samples*2*channels*bps;
 restart: for(;;){
  const buf=new Uint8Array(pktSize+64);let bitBuf=0n,bitLeft=BUF_BITS,bufPtr=0;const bufEnd=pktSize,W=BUF_BITS/8,mask=(1n<<BigInt(BUF_BITS))-1n;
  const store=()=>{if(bufEnd-bufPtr>=W){for(let i=0;i<W;i++)buf[bufPtr+i]=Number((bitBuf>>BigInt(8*i))&255n);bufPtr+=W;}};
  const putBits=(n:number,value:bigint)=>{
   bitBuf=(bitBuf|(value<<BigInt(BUF_BITS-bitLeft)))&mask;
   if(n>=bitLeft){store();bitBuf=value>>BigInt(bitLeft);bitLeft+=BUF_BITS;}
   bitLeft-=n;
  };
  const flush=():boolean=>{while(bitLeft<BUF_BITS){if(!(bufPtr<bufEnd))return false;buf[bufPtr++]=Number(bitBuf&255n);bitBuf>>=8n;bitLeft+=8;}bitLeft=BUF_BITS;bitBuf=0n;return true;};
  const ch=Array.from({length:channels},()=>({pred:0n,qm:new Array<bigint>(8).fill(0n),dx:new Array<bigint>(8).fill(0n),dl:new Array<bigint>(8).fill(0n),error:0n,k0:10,k1:10,sum0:shift16(10),sum1:shift16(10)}));
  const shift=BigInt([10,9,10][bps-1]!),round0=SHIFT_1[Number(shift)-1]!;
  let cur=0,res=0n,idx=0;
  for(let i=0;i<samples*channels;i++){
   const c=ch[cur]!;let value=get(idx++);
   if(channels>1){if(cur<channels-1){value=res=i32(get(idx)-value);}else value=i32(value-(res<0n?-(-res/2n):res/2n));}
   const temp=value;value=i32(value-naivePred(c.pred,bps===1?4n:5n));c.pred=temp;
   // ttaenc_filter_process_c
   if(c.error<0n)for(let j=0;j<8;j++)c.qm[j]=i32(c.qm[j]!-c.dx[j]!);else if(c.error>0n)for(let j=0;j<8;j++)c.qm[j]=i32(c.qm[j]!+c.dx[j]!);
   let round=round0;for(let j=0;j<8;j++)round=i32(round+i32(c.dl[j]!*c.qm[j]!));
   for(let j=0;j<4;j++){c.dx[j]=c.dx[j+1]!;c.dl[j]=c.dl[j+1]!;}
   c.dx[4]=(c.dl[4]!>>30n)|1n;c.dx[5]=((c.dl[5]!>>30n)|2n)&~1n;c.dx[6]=((c.dl[6]!>>30n)|2n)&~1n;c.dx[7]=((c.dl[7]!>>30n)|4n)&~3n;
   c.dl[4]=i32(-c.dl[5]!);c.dl[5]=i32(-c.dl[6]!);c.dl[6]=i32(value-c.dl[7]!);c.dl[7]=value;c.dl[5]=i32(c.dl[5]!+c.dl[6]!);c.dl[4]=i32(c.dl[4]!+c.dl[5]!);
   value=i32(value-(round>>shift));c.error=value;
   let outval=u32(value>0n?i32(value*2n)-1n:i32(-value*2n));
   let k=c.k0;
   c.sum0=u32(c.sum0+u32(outval-(c.sum0>>4n)));
   if(c.k0>0&&c.sum0<shift16(c.k0))c.k0--;else if(c.sum0>shift16(c.k0+1))c.k0++;
   if(outval>=SHIFT_1[k]!){
    outval=u32(outval-SHIFT_1[k]!);k=c.k1;
    c.sum1=u32(c.sum1+u32(outval-(c.sum1>>4n)));
    if(c.k1>0&&c.sum1<shift16(c.k1))c.k1--;else if(c.sum1>shift16(c.k1+1))c.k1++;
    let unary=u32(1n+(outval>>BigInt(k&31)));
    if(unary+100n>BigInt((bufEnd-bufPtr)*8-BUF_BITS+bitLeft)){pktSize*=2;continue restart;}
    do{if(unary>31n){putBits(31,0x7fffffffn);unary-=31n;}else{putBits(Number(unary),(1n<<unary)-1n);unary=0n;}}while(unary);
   }
   putBits(1,0n);
   if(k)putBits(k,outval&(SHIFT_1[k]!-1n));
   cur=cur<channels-1?cur+1:0;
  }
  if(!flush())return {refused:'assert'};
  const outBytes=bufPtr,crc=BigInt(crc32(buf.subarray(0,outBytes)));
  const before=bufPtr;
  if(BUF_BITS===64)putBits(32,crc);else{bitBuf|=crc<<BigInt(32-bitLeft);store();bitBuf=crc>>BigInt(bitLeft);}
  if(!flush())return {refused:'assert'};
  const stored=bufPtr>before;
  if(!stored&&outBytes<pktSize)return {refused:'uninitialized'};
  return {packet:buf.slice(0,outBytes+4)};
 }
}
function signal(format:TtaSampleFormat,channels:number,samples:number,seed:number){
 const width=format==='u8'?1:format==='s16'?2:4,out=new Uint8Array(samples*channels*width),view=new DataView(out.buffer);let s=seed>>>0;
 for(let i=0;i<samples*channels;i++){
  s=(Math.imul(s,1103515245)+12345)>>>0;const shape=(seed+i>>9)%3,r=s/4294967296*2-1,x=shape===0?Math.sin(i*0.05):shape===1?r:r*0.001;
  if(width===1)out[i]=Math.round(x*127)+128;else if(width===2)view.setInt16(i*2,Math.round(x*32767),true);else view.setInt32(i*4,Math.round(x*8388607)*256+(s&255),true);
 }
 return out;
}
it('encodes exactly like a naive C-semantics restatement, including tiny frames on 32- and 64-bit bit buffers',()=>{
 let compared=0,refused=0;
 for(const format of ['u8','s16','s32'] as const)for(const channels of [1,2,3,8])for(const samples of [1,2,3,5,7,64,1000])for(const bits of [32,64] as const){
  const data=signal(format,channels,samples,samples*31+channels),naive=naiveEncode(format,channels,data,samples,bits);
  const run=()=>encodeTtaFrame({channels,sampleRate:44100,sampleFormat:format},data,samples,{maxPacketBytes:1<<24,bitBufferBits:bits});
  if('packet' in naive){expect([...run()],`${format}/${channels}/${samples}/${bits}`).toEqual([...naive.packet]);compared++;}
  else{expect(run,`${format}/${channels}/${samples}/${bits}`).toThrow(naive.refused==='assert'?'flush_put_bits asserts':'uninitialized');refused++;}
 }
 expect(compared+refused).toBe(3*4*7*2);expect(refused).toBeGreaterThan(0);expect(compared).toBeGreaterThan(refused);
});
it('round-trips every sample format and channel count through the decoder, with the header-driven last frame',()=>{
 for(const format of ['u8','s16','s32'] as const)for(const channels of [1,2,5,8]){
  const rate=8000,{frameSize,bitsPerRawSample}=ttaEncoderParameters({channels,sampleRate:rate,sampleFormat:format}),total=frameSize+321;
  const data=signal(format,channels,total,channels*7),width=format==='u8'?1:format==='s16'?2:4;
  const header=new Uint8Array(22),view=new DataView(header.buffer);header.set([0x54,0x54,0x41,0x31]);view.setUint16(4,1,true);view.setUint16(6,channels,true);view.setUint16(8,bitsPerRawSample,true);view.setUint32(10,rate,true);view.setUint32(14,total,true);view.setUint32(18,ttaCrc32(header,0,18),true);
  const config=parseTtaExtradata(header);expect(config).toMatchObject({channels,sampleFormat:format,frameLength:frameSize,lastFrameLength:321,totalFrames:2});
  const decoded:Uint8Array[]=[];
  for(const [start,count] of [[0,frameSize],[frameSize,321]] as const){
   const packet=encodeTtaFrame({channels,sampleRate:rate,sampleFormat:format},data.subarray(start*channels*width,(start+count)*channels*width),count,{maxPacketBytes:1<<24});
   const frame=decodeTtaFrame(config,packet,{maxFrameBytes:ttaFrameBytes(config)});expect(frame.samples).toBe(count);decoded.push(frame.data);
  }
  // S32 input is encoded as its top 24 bits and decoded back left-justified.
  const expected=format==='s32'?data.map((byte,i)=>i%4===0?0:byte):data,joined=new Uint8Array(expected.length);let at=0;for(const part of decoded){joined.set(part,at);at+=part.length;}
  expect(at).toBe(expected.length);expect(Buffer.from(joined).equals(Buffer.from(expected)),`${format}/${channels}`).toBe(true);
 }
});
it('ports the predictor, CRC and tta_decode_init refusals with Native messages and layouts',()=>{
 for(const x of [0,1,-1,12345,-12345,2147483647,-2147483648,0x40000000,-0x40000001])for(const k of [4,5])expect(ttaPredict(x,k),`${x}/${k}`).toBe(Number(naivePred(BigInt(x),BigInt(k))));
 const bytes=new Uint8Array(1000).map((_,i)=>i*7&255);expect(ttaCrc32(bytes)).toBe(crc32(bytes));expect(ttaCrc32(bytes,10,500)).toBe(crc32(bytes.subarray(10,500)));
 const header=(fields:{format?:number;channels?:number;bits?:number;rate?:number;samples?:number;magic?:number})=>{const h=new Uint8Array(22),v=new DataView(h.buffer);v.setUint32(0,fields.magic??0x31415454,true);v.setUint16(4,fields.format??1,true);v.setUint16(6,fields.channels??2,true);v.setUint16(8,fields.bits??16,true);v.setUint32(10,fields.rate??44100,true);v.setUint32(14,fields.samples??100000,true);return h;};
 const failure=(fields:Parameters<typeof header>[0])=>{try{parseTtaExtradata(header(fields));return null;}catch(error){return error instanceof TtaError?[error.code,error.message]:error;}};
 expect(failure({magic:0})).toEqual(['invalid-data','Wrong extradata present']);
 expect(failure({format:3})).toEqual(['invalid-data','Invalid format']);
 expect(failure({format:2})).toEqual(['invalid-argument','Missing password for encrypted stream. Please use the -password option']);
 expect(failure({channels:0})).toEqual(['invalid-data','Invalid number of channels']);expect(failure({channels:17})).toEqual(['invalid-data','Invalid number of channels']);
 expect(failure({rate:0})).toEqual(['invalid-data','Invalid samplerate']);
 expect(failure({bits:32})).toEqual(['invalid-data','Invalid/unsupported sample format.']);expect(failure({bits:0})).toEqual(['invalid-data','Invalid/unsupported sample format.']);
 expect(failure({rate:0x800000})).toEqual(['invalid-argument','sample_rate too large']);expect(failure({rate:0x80000000})).toEqual(['invalid-argument','sample_rate too large']);
 expect(()=>parseTtaExtradata(new Uint8Array(21))).toThrow('Invalid data');
 expect(parseTtaExtradata(header({format:0,bits:20})).sampleFormat).toBe('s32');expect(parseTtaExtradata(header({bits:12})).sampleFormat).toBe('s16');
 expect([1,2,3,4,5,6,7,8].map(channels=>parseTtaExtradata(header({channels})).channelMask)).toEqual([null,0x3n,0xbn,0x33n,null,0x3fn,0x13fn,0x6cfn]);
 expect(parseTtaExtradata(header({samples:46080*2})).lastFrameLength).toBe(0);
});
it('fails explicitly on damaged bitstreams, budgets and cancellation instead of recovering',()=>{
 const h=new Uint8Array(22),v=new DataView(h.buffer);h.set([0x54,0x54,0x41,0x31]);v.setUint16(4,1,true);v.setUint16(6,1,true);v.setUint16(8,16,true);v.setUint32(10,8000,true);v.setUint32(14,100,true);
 const config=parseTtaExtradata(h);
 expect(()=>decodeTtaFrame(config,new Uint8Array(3),{maxFrameBytes:1<<20})).toThrow('Invalid data');
 expect(()=>decodeTtaFrame(config,new Uint8Array(64).fill(255),{maxFrameBytes:1<<20})).toThrow('Invalid data');
 expect(()=>decodeTtaFrame(config,new Uint8Array(64),{maxFrameBytes:16})).toThrow('allocation limit');
 const controller=new AbortController();controller.abort(new Error('stop'));
 expect(()=>decodeTtaFrame(config,new Uint8Array(64),{maxFrameBytes:1<<20,signal:controller.signal})).toThrow('stop');
 expect(()=>encodeTtaFrame({channels:1,sampleRate:8000,sampleFormat:'s16'},new Uint8Array(3),1,{maxPacketBytes:64})).toThrow('Invalid TTA encoder frame');
 expect(()=>encodeTtaFrame({channels:1,sampleRate:8000,sampleFormat:'s16'},new Uint8Array(2000),1000,{maxPacketBytes:64})).toThrow('allocation limit');
 expect(()=>ttaEncoderParameters({channels:1,sampleRate:0x800000,sampleFormat:'s16'})).toThrow('sample rate');
 expect(ttaEncoderParameters({channels:2,sampleRate:44100,sampleFormat:'s32'})).toEqual({bitsPerRawSample:24,bytesPerSample:3,frameSize:46080});
});
// ---- Container: demuxer and muxer.
function ttaFile(frames:number[][],{format=1,channels=2,bits=16,rate=8000,samples,tail=[] as number[]}:{format?:number;channels?:number;bits?:number;rate?:number;samples?:number;tail?:number[]}={}){
 const fs=Math.trunc(rate*256/245),total=samples??frames.length*fs;
 const header=new Uint8Array(22),v=new DataView(header.buffer);header.set([0x54,0x54,0x41,0x31]);v.setUint16(4,format,true);v.setUint16(6,channels,true);v.setUint16(8,bits,true);v.setUint32(10,rate,true);v.setUint32(14,total,true);v.setUint32(18,ttaCrc32(header,0,18),true);
 const table=new Uint8Array(frames.length*4+4),t=new DataView(table.buffer);frames.forEach((frame,i)=>t.setUint32(i*4,frame.length,true));t.setUint32(frames.length*4,ttaCrc32(table,0,frames.length*4),true);
 return new Uint8Array([...header,...table,...frames.flat(),...tail]);
}
it('demuxes with bounded reads, seek-table positions, packet timing and tta_probe',async()=>{
 const fs=8359,requests:{offset:bigint;length:number}[]=[],file=ttaFile([[1,2,3],[4,5],[6]],{samples:2*fs+10});
 const input=await openTta(memoryInput(file,requests),{maxReadBytes:5,maxTableBytes:1024});
 expect(requests.every(request=>request.length<=5)).toBe(true);
 expect(input.info).toMatchObject({format:1,channels:2,bitsPerCodedSample:16,sampleRate:8000,durationSamples:BigInt(2*fs+10),frameSize:fs,lastFrameSize:10,totalFrames:3,dataOffset:38n,tags:{id3v1:false,ape:null,apeBinary:false}});
 const packets=[];for await(const packet of input.packets())packets.push([packet.pts,packet.dts,packet.duration,[...packet.data]]);
 expect(packets).toEqual([[0n,0n,BigInt(fs),[1,2,3]],[BigInt(fs),BigInt(fs),BigInt(fs),[4,5]],[BigInt(2*fs),BigInt(2*fs),10n,[6]]]);
 expect([0,1,2].map(frame=>input.framePosition(frame))).toEqual([38n,41n,43n]);
 const tail=[];for await(const packet of input.packets(2))tail.push(packet.dts);expect(tail).toEqual([BigInt(2*fs)]);
 expect([-1n,0n,BigInt(fs-1),BigInt(fs),BigInt(10*fs)].map(ts=>ttaSeekFrame(input.info,ts))).toEqual([-1,0,0,1,2]);
 expect(probeTta(file)).toBe(true);expect(probeTta(ttaFile([[1]],{format:3}))).toBe(false);expect(probeTta(ttaFile([[1]],{channels:0}))).toBe(false);expect(probeTta(file.subarray(0,13))).toBe(false);
 // An exact multiple of frame_size makes every packet frame_size long.
 const exact=await openTta(memoryInput(ttaFile([[1],[2]])),{maxReadBytes:64,maxTableBytes:64});expect(exact.info).toMatchObject({lastFrameSize:fs,totalFrames:2});
});
it('reads APEv2 footer items and flags ID3 tags, and refuses ID3v2 prefixes',async()=>{
 const item=(key:string,value:string,flags=0)=>{const k=new TextEncoder().encode(key),val=new TextEncoder().encode(value),h=new Uint8Array(8),v=new DataView(h.buffer);v.setUint32(0,val.length,true);v.setUint32(4,flags,true);return [...h,...k,0,...val];};
 const ape=(items:number[][],flags=0x80000000)=>{const body=items.flat(),footer=new Uint8Array(32),v=new DataView(footer.buffer);footer.set(new TextEncoder().encode('APETAGEX'));v.setUint32(8,2000,true);v.setUint32(12,body.length+32,true);v.setUint32(16,items.length,true);v.setUint32(20,flags,true);return [...body,...footer];};
 const open=async(tail:number[])=>(await openTta(memoryInput(ttaFile([[1,2]],{tail})),{maxReadBytes:64,maxTableBytes:4096})).info.tags;
 expect(await open(ape([item('encoder','Lavf63.1.102'),item('Title','x')]))).toEqual({id3v1:false,ape:[{key:'encoder',value:'Lavf63.1.102'},{key:'Title',value:'x'}],apeBinary:false});
 expect((await open(ape([item('Cover Art (Front)','a.jpg\0xx',2)]))).apeBinary).toBe(true);
 expect((await open(ape([item('k','v')],0xa0000000))).ape).toBeNull();
 expect((await open([...new TextEncoder().encode('TAG'),...new Uint8Array(125)])).id3v1).toBe(true);
 const id3=new Uint8Array([0x49,0x44,0x33,4,0,0,0,0,0,0,...ttaFile([[1]])]);
 await expect(openTta(memoryInput(id3),{maxReadBytes:64,maxTableBytes:64})).rejects.toThrow('ID3v2');
});
it('refuses malformed headers with the pinned statuses, and budgets and cancellation explicitly',async()=>{
 const good=ttaFile([[1,2,3]]);
 const status=async(bytes:Uint8Array,maxTableBytes=4096)=>openTta(memoryInput(bytes),{maxReadBytes:64,maxTableBytes}).then(()=>null,(error:unknown)=>error instanceof TtaDemuxError?[error.exitCode,error.message]:error);
 const patch=(edit:(view:DataView)=>void,crc=true)=>{const out=good.slice(),view=new DataView(out.buffer);edit(view);if(crc)view.setUint32(18,ttaCrc32(out,0,18),true);return out;};
 expect(await status(good.subarray(0,21))).toEqual([183,'Invalid data found when processing input']);
 expect(await status(patch(view=>view.setUint32(0,0)))).toEqual([183,'Invalid data found when processing input']);
 expect(await status(patch(view=>view.setUint32(10,0,true)))).toEqual([183,'nonsense samplerate']);
 expect(await status(patch(view=>view.setUint32(10,0x80000000,true)))).toEqual([183,'nonsense samplerate']);
 expect(await status(patch(view=>view.setUint32(14,0,true)))).toEqual([183,'invalid number of samples']);
 expect(await status(patch(view=>view.setUint32(18,1,true),false))).toEqual([183,'Header CRC error']);
 expect(await status(patch(view=>view.setUint32(22,0x40000000,true)))).toEqual([234,'Invalid argument']);
 expect(await status(patch(view=>view.setUint32(22,4,true)))).toEqual([183,'Seek table CRC error']);
 expect(await status(good.subarray(0,25))).toEqual([183,'Invalid data found when processing input']);
 expect(await status(good,4)).toEqual([1,'TTA seek table exceeds the metadata budget']);
 const truncated=await openTta(memoryInput(good.subarray(0,good.length-1)),{maxReadBytes:64,maxTableBytes:64});
 await expect((async()=>{for await(const packet of truncated.packets())void packet;})()).rejects.toThrow('Truncated TTA frame');
 const controller=new AbortController();controller.abort(new Error('cancelled'));
 await expect(openTta(memoryInput(good),{maxReadBytes:64,maxTableBytes:64,signal:controller.signal})).rejects.toThrow('cancelled');
});
async function* chunks(...packets:number[][]){for(const packet of packets)yield new Uint8Array(packet);}
it('muxes the header, seek table, queued packets and APEv2 tag like ttaenc.c in bounded writes',async()=>{
 const sink=collectingOutput(),parameters={format:1,channels:2,bitsPerRawSample:16,sampleRate:8000};
 await muxTta(sink.output,parameters,[{size:3,duration:8359},{size:2,duration:10}],chunks([1,2,3],[4,5]),{maxWriteBytes:7,metadata:[['encoder','Lavf63.1.102'],['kéy','skipped']]});
 expect(sink.committed).toBe(true);expect(sink.lengths.every(length=>length<=7)).toBe(true);
 const bytes=sink.bytes(),reread=await openTta(memoryInput(bytes),{maxReadBytes:64,maxTableBytes:64});
 expect(reread.info).toMatchObject({durationSamples:8369n,totalFrames:2,lastFrameSize:10,tags:{ape:[{key:'encoder',value:'Lavf63.1.102'}]}});
 expect([...bytes.subarray(0,22)]).toEqual([...ttaFile([[1,2,3],[4,5]],{samples:8369}).subarray(0,22)]);
 const apeStart=bytes.length-32-(8+8+12)-32;expect(new TextDecoder().decode(bytes.subarray(apeStart,apeStart+8))).toBe('APETAGEX');
 expect(new DataView(bytes.buffer).getUint32(apeStart+20,true)).toBe(0xa0000000);expect(new DataView(bytes.buffer).getUint32(bytes.length-12,true)).toBe(0x80000000);
 // No metadata: no tag. Zero packets: nb_samples 0 with an empty seek table.
 const empty=collectingOutput();await muxTta(empty.output,parameters,[],chunks(),{maxWriteBytes:64});expect(empty.bytes().length).toBe(26);
 expect(()=>planTtaMux(parameters,[{size:1,duration:5},{size:1,duration:6}])).toThrow('Invalid frame durations');
 expect(planTtaMux(parameters,[{size:1,duration:8359},{size:1,duration:6}])).toBe(8365);
 expect(()=>validateTtaMux({...parameters,sampleRate:0x800000})).toThrow(TtaMuxError);
 try{validateTtaMux({...parameters,sampleRate:0x800000});}catch(error){expect([(error as TtaMuxError).exitCode,(error as Error).message]).toEqual([234,'Sample rate too large']);}
 expect(()=>validateTtaMux(parameters,21)).toThrow('Invalid TTA extradata');
 const mismatch=collectingOutput();
 await expect(muxTta(mismatch.output,parameters,[{size:3,duration:8359}],chunks([1,2]),{maxWriteBytes:64})).rejects.toThrow('planned seek table');
 expect(mismatch.aborted).toBe(true);expect(mismatch.committed).toBe(false);
});
