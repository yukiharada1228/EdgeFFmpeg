import {describe,expect,it} from 'vitest';
import {ExecutionError,ExecutionExit} from '@edge-ffmpeg/core';
import type {BackendContext,WriteHandle} from '@edge-ffmpeg/core';
import type {ParsedCommand} from '@edge-ffmpeg/cli';
import {H264BitstreamFilterError,H264Mp4ToAnnexB,h264NeedsMp4ToAnnexB} from '@edge-ffmpeg/avcodec';
import {assertH264RawStreams,h264RawCodecOption,h264RawOutputRequested,isH264RawOutput,limitH264RawPackets,outputFormatFlags,preflightH264RawOutput,writeH264Raw} from '../../packages/avformat/src/h264-raw-output.js';
import type {H264RawPacket,H264RawStream} from '../../packages/avformat/src/h264-raw-output.js';
import {preflightH264RawMp4} from '../../packages/avformat/src/h264-raw-mp4.js';

// ---- Independent naive restatement of libavcodec/bsf/h264_mp4toannexb.c ----
// Bytes past the end of extradata or a packet read as the zero AV_INPUT_BUFFER_PADDING_SIZE padding.
type NaiveState={sps:number[];pps:number[];lengthSize:number;newIdr:boolean;spsSeen:boolean;ppsSeen:boolean;parsed:boolean};
const SC=[0,0,0,1];
class NaiveError extends Error {}
function naiveExtradata(state:NaiveState,x:Uint8Array):void{
  if(x.length<7)throw new NaiveError('size');
  const byte=(i:number)=>i<x.length?x[i]!:0;
  let pos=6;const sps:number[][]=[],pps:number[][]=[];
  const group=(count:number,target:number[][],extra:number)=>{
    for(let k=0;k<count;k++){
      const size=byte(pos)*256+byte(pos+1);pos+=2;
      // The SPS check also reserves the PPS count byte.
      if(x.length-pos<size+extra)throw new NaiveError('truncated');
      target.push([...x.subarray(pos,pos+size)]);pos+=size;
    }
  };
  group(x[5]!&31,sps,1);
  const ppsCount=byte(pos);pos++;
  group(ppsCount,pps,0);
  // Unchanged sets survive a record that has none (re-parse from new extradata side data).
  if(sps.length)state.sps=sps.flatMap(unit=>[...SC,...unit]);
  if(pps.length)state.pps=pps.flatMap(unit=>[...SC,...unit]);
  state.lengthSize=(x[4]!&3)+1;state.newIdr=true;state.spsSeen=false;state.ppsSeen=false;state.parsed=true;
}
function naiveInit(extradata:Uint8Array):NaiveState{
  const state:NaiveState={sps:[],pps:[],lengthSize:0,newIdr:false,spsSeen:false,ppsSeen:false,parsed:false};
  const annexB=extradata.length>=3&&extradata[0]===0&&extradata[1]===0&&extradata[2]===1||extradata.length>=4&&extradata[0]===0&&extradata[1]===0&&extradata[2]===0&&extradata[3]===1;
  if(extradata.length&&!annexB)naiveExtradata(state,extradata);
  return state;
}
/** Splits a length-prefixed packet into NAL units, as the do/while walk sees them; `broken` when a size overruns the packet. */
function naiveUnits(packet:Uint8Array,lengthSize:number):{units:Uint8Array[];broken:boolean}{
  const units:Uint8Array[]=[];let pos=0;
  const byte=(i:number)=>i<packet.length?packet[i]!:0;
  for(;;){
    let size=0;for(let i=0;i<lengthSize;i++)size=size*256+byte(pos+i);
    pos+=lengthSize;
    if(size>packet.length-pos)return {units,broken:true};
    units.push(packet.subarray(pos,pos+size));pos+=size;
    if(pos>=packet.length)return {units,broken:false};
  }
}
function naiveFilter(state:NaiveState,packet:Uint8Array):Uint8Array{
  if(!state.parsed)return packet;
  const walk=naiveUnits(packet,state.lengthSize),units=walk.units.filter(unit=>unit.length);
  // In-band parameter sets replace the saved ones before the packet is rewritten, even those before a broken size.
  const inSps=units.filter(unit=>(unit[0]!&31)===7),inPps=units.filter(unit=>(unit[0]!&31)===8);
  if(inSps.length)state.sps=inSps.flatMap(unit=>[...SC,...unit]);
  if(inPps.length)state.pps=inPps.flatMap(unit=>[...SC,...unit]);
  if(walk.broken)throw new NaiveError('nal');
  const out:number[]=[];let{newIdr,spsSeen,ppsSeen}=state;
  const second=(unit:Uint8Array)=>{const index=unit.byteOffset-packet.byteOffset+1;return index<packet.length?packet[index]!:0;};
  for(const unit of units){
    const type=unit[0]!&31,next=second(unit);
    if(type===7){spsSeen=true;newIdr=true;}
    if(type===8){ppsSeen=true;newIdr=true;if(!spsSeen&&state.sps.length){out.push(...state.sps);spsSeen=true;}}
    if(type===5&&!newIdr&&next&0x80)newIdr=true;
    if(type===6&&next===0&&!spsSeen&&!ppsSeen){if(state.sps.length){out.push(...state.sps);spsSeen=true;}if(state.pps.length){out.push(...state.pps);ppsSeen=true;}}
    if(type===5&&newIdr&&!spsSeen&&!ppsSeen){out.push(...state.sps,...state.pps);newIdr=false;}
    else if(type===5&&newIdr&&spsSeen&&!ppsSeen)out.push(...state.pps);
    out.push(...(type===7||type===8||out.length===0?SC:SC.slice(1)),...unit);
    if(type===1){newIdr=true;spsSeen=false;ppsSeen=false;}
  }
  Object.assign(state,{newIdr,spsSeen,ppsSeen});
  return Uint8Array.from(out);
}

// ---- Generators ----
function rng(seed:number){let x=seed>>>0||1;return (n:number)=>{x^=x<<13;x^=x>>>17;x^=x<<5;return (x>>>0)%n;};}
function nal(random:(n:number)=>number,type:number,maxSize:number):number[]{
  const size=1+random(Math.max(1,Math.min(maxSize,40)));const bytes=[(random(4)<<5)|type];
  for(let i=1;i<size;i++)bytes.push(random(256));
  if(type===6&&size>1&&random(2))bytes[1]=0;
  return bytes;
}
function lengthPrefixed(units:number[][],lengthSize:number):Uint8Array{
  const out:number[]=[];for(const unit of units){for(let i=lengthSize-1;i>=0;i--)out.push(Math.floor(unit.length/256**i)%256);out.push(...unit);}return Uint8Array.from(out);
}
function avcc(lengthSize:number,sps:number[][],pps:number[][],extra:number[]=[]):Uint8Array{
  const out=[1,0x4d,0,0x1e,0xfc|(lengthSize-1),0xe0|sps.length];
  for(const unit of sps)out.push(unit.length>>8,unit.length&255,...unit);
  out.push(pps.length);for(const unit of pps)out.push(unit.length>>8,unit.length&255,...unit);
  return Uint8Array.from([...out,...extra]);
}
const budget={maxOutputBytes:1<<20};

describe('h264_mp4toannexb against the naive restatement',()=>{
  it('matches known Annex B output: out-of-band sets before the first IDR slice, 4/3-byte start codes',()=>{
    const filter=new H264Mp4ToAnnexB(avcc(4,[[0x67,0xaa]],[[0x68,0xbb]]),budget);
    expect(filter.converting).toBe(true);expect(filter.lengthSize).toBe(4);
    expect([...filter.outputExtradata!]).toEqual([0,0,0,1,0x67,0xaa,0,0,0,1,0x68,0xbb]);
    expect([...filter.filter(lengthPrefixed([[0x06,0x05,0x01],[0x65,0x88,0x80]],4))]).toEqual([0,0,0,1,0x06,0x05,0x01,0,0,0,1,0x67,0xaa,0,0,0,1,0x68,0xbb,0,0,1,0x65,0x88,0x80]);
    // A non-IDR picture resets the IDR state; the next IDR gets the sets again.
    expect([...filter.filter(lengthPrefixed([[0x41,0x9a],[0x41,0x9b]],4))]).toEqual([0,0,0,1,0x41,0x9a,0,0,1,0x41,0x9b]);
    expect([...filter.filter(lengthPrefixed([[0x65,0x88],[0x65,0x08]],4))]).toEqual([0,0,0,1,0x67,0xaa,0,0,0,1,0x68,0xbb,0,0,1,0x65,0x88,0,0,1,0x65,0x08]);
    // Consecutive IDR pictures: first_mb_in_slice 0 (top bit set) starts a new IDR picture.
    expect([...filter.filter(lengthPrefixed([[0x65,0x88]],4))]).toEqual([0,0,0,1,0x67,0xaa,0,0,0,1,0x68,0xbb,0,0,1,0x65,0x88]);
    expect([...filter.filter(lengthPrefixed([[0x65,0x08]],4))]).toEqual([0,0,0,1,0x65,0x08]);
    expect(filter.warnings).toEqual([]);
  });
  it('replaces saved sets with in-band SPS/PPS, concatenates several per packet and never duplicates in-band sets',()=>{
    const filter=new H264Mp4ToAnnexB(avcc(2,[[0x67,1]],[[0x68,1]]),budget);
    expect([...filter.filter(lengthPrefixed([[0x67,2],[0x67,3],[0x68,2],[0x65,0x80]],2))]).toEqual([0,0,0,1,0x67,2,0,0,0,1,0x67,3,0,0,0,1,0x68,2,0,0,1,0x65,0x80]);
    expect([...filter.filter(lengthPrefixed([[0x01,0]],2))]).toEqual([0,0,0,1,1,0]);
    expect([...filter.filter(lengthPrefixed([[0x65,0x80]],2))]).toEqual([0,0,0,1,0x67,2,0,0,0,1,0x67,3,0,0,0,1,0x68,2,0,0,1,0x65,0x80]);
    // An in-band PPS without an SPS gets the saved SPS; an SPS without a PPS gets the saved PPS before the slice.
    expect([...filter.filter(lengthPrefixed([[0x01,0],[0x68,9],[0x65,0x80]],2))]).toEqual([0,0,0,1,1,0,0,0,0,1,0x67,2,0,0,0,1,0x67,3,0,0,0,1,0x68,9,0,0,1,0x65,0x80]);
    expect([...filter.filter(lengthPrefixed([[0x01,0],[0x67,7],[0x65,0x80]],2))]).toEqual([0,0,0,1,1,0,0,0,0,1,0x67,7,0,0,0,1,0x68,9,0,0,1,0x65,0x80]);
  });
  it('warns about missing sets, passes Annex B or empty extradata through and refuses malformed records and packets',()=>{
    const none=new H264Mp4ToAnnexB(avcc(4,[],[]),budget);
    expect(none.warnings).toEqual(['Warning: SPS NALU missing or invalid. The resulting stream may not play.','Warning: PPS NALU missing or invalid. The resulting stream may not play.']);
    expect([...none.filter(lengthPrefixed([[0x68,1],[0x65,0x80]],4))]).toEqual([0,0,0,1,0x68,1,0,0,1,0x65,0x80]);
    expect(none.warnings.at(-1)).toBe('SPS not present in the stream, nor in AVCC, stream may be unreadable');
    const spsOnly=new H264Mp4ToAnnexB(avcc(4,[[0x67,1]],[]),budget);
    spsOnly.filter(lengthPrefixed([[0x67,1],[0x65,0x80]],4));
    expect(spsOnly.warnings.at(-1)).toBe('PPS not present in the stream, nor in AVCC, stream may be unreadable');
    for(const annexB of [Uint8Array.of(0,0,1,0x67),Uint8Array.of(0,0,0,1,0x67),new Uint8Array(0)]){
      const filter=new H264Mp4ToAnnexB(annexB,budget),packet=Uint8Array.of(0,0,0,2,0x65,0x80);
      expect(filter.converting).toBe(false);expect(filter.filter(packet)).toBe(packet);
    }
    expect(new H264Mp4ToAnnexB(null,budget).outputExtradata).toBe(null);
    expect(()=>new H264Mp4ToAnnexB(Uint8Array.of(1,2,3,4,5,6),budget)).toThrow('Invalid extradata size: 6');
    expect(()=>new H264Mp4ToAnnexB(Uint8Array.of(1,0x4d,0,0x1e,0xff,0xe1,0,5,0x67),budget)).toThrow('Global extradata truncated, corrupted stream or invalid MP4/AVCC bitstream');
    // The SPS check reserves the PPS count byte: an SPS that ends the record exactly is truncated.
    expect(()=>new H264Mp4ToAnnexB(Uint8Array.of(1,0x4d,0,0x1e,0xff,0xe1,0,2,0x67,1),budget)).toThrow(H264BitstreamFilterError);
    const filter=new H264Mp4ToAnnexB(avcc(4,[[0x67,1]],[[0x68,1]]),budget);
    expect(()=>filter.filter(Uint8Array.of(0,0,0,9,0x65,0x80))).toThrow(H264BitstreamFilterError);
    // A failed packet keeps the IDR state: the next IDR still gets the sets.
    expect([...filter.filter(lengthPrefixed([[0x65,0x80]],4))].slice(0,5)).toEqual([0,0,0,1,0x67]);
    expect(()=>new H264Mp4ToAnnexB(avcc(4,[[0x67,...new Array(200).fill(1)]],[]),{maxOutputBytes:100})).toThrow(/allocation budget/);
    expect(()=>new H264Mp4ToAnnexB(null,{maxOutputBytes:0})).toThrow(RangeError);
  });
  it('parses new extradata side data, keeps sets a record lacks and resets the IDR state on flush',()=>{
    const filter=new H264Mp4ToAnnexB(avcc(4,[[0x67,1]],[[0x68,1]]),budget);
    filter.filter(lengthPrefixed([[0x65,0x80]],4));
    const out=filter.filter(lengthPrefixed([[0x65,0x80]],2),avcc(2,[[0x67,2]],[]));
    expect([...out]).toEqual([0,0,0,1,0x67,2,0,0,0,1,0x68,1,0,0,1,0x65,0x80]);
    expect(filter.lengthSize).toBe(2);
    filter.filter(lengthPrefixed([[0x65,0x00]],2));
    filter.flush();
    expect([...filter.filter(lengthPrefixed([[0x65,0x00]],2))].slice(0,6)).toEqual([0,0,0,1,0x67,2]);
  });
  it('agrees with the restatement byte for byte on 4000 generated streams, malformed packets included',()=>{
    let compared=0,failures=0;
    for(let seed=1;seed<=4000;seed++){
      const random=rng(seed*7919),lengthSize=1+random(4),maxSize=lengthSize===1?255:1000;
      const sps=Array.from({length:random(3)},()=>nal(random,7,maxSize)),pps=Array.from({length:random(3)},()=>nal(random,8,maxSize));
      let extradata=avcc(lengthSize,sps,pps,random(4)===0?[random(256)]:[]);
      if(random(25)===0)extradata=extradata.subarray(0,random(extradata.length));
      let actual:H264Mp4ToAnnexB|null=null,expected:NaiveState|null=null,actualError=false,expectedError=false;
      try{actual=new H264Mp4ToAnnexB(extradata,budget);}catch(error){expect(error).toBeInstanceOf(H264BitstreamFilterError);actualError=true;}
      try{expected=naiveInit(extradata);}catch(error){expect(error).toBeInstanceOf(NaiveError);expectedError=true;}
      expect(actualError,`seed ${seed} init`).toBe(expectedError);
      if(!actual||!expected)continue;
      for(let p=0;p<1+random(6);p++){
        const units=Array.from({length:1+random(5)},()=>{const type=[1,1,5,5,6,7,8,9,12][random(9)]!;return random(30)===0?[]:nal(random,type,maxSize);});
        let packet=lengthPrefixed(units,lengthSize);
        if(random(20)===0)packet=packet.subarray(0,Math.max(1,random(packet.length)));
        let a:Uint8Array|null=null,b:Uint8Array|null=null;
        try{a=actual.filter(packet);}catch(error){expect(error).toBeInstanceOf(H264BitstreamFilterError);}
        try{b=naiveFilter(expected,packet);}catch(error){expect(error).toBeInstanceOf(NaiveError);}
        if(a===null||b===null){expect(a===null,`seed ${seed} packet ${p} error`).toBe(b===null);if(a===null)failures++;continue;}
        expect(Buffer.from(a).toString("hex"),`seed ${seed} packet ${p} ${Buffer.from(packet).toString("hex")} ls ${lengthSize} x ${Buffer.from(extradata).toString("hex")}`).toBe(Buffer.from(b).toString("hex"));compared++;
      }
    }
    expect(compared).toBeGreaterThan(10000);expect(failures).toBeGreaterThan(50);
  });
});

describe('the raw h264 muxer',()=>{
  it('inserts the filter only for a first packet of at least five bytes without a start code',()=>{
    expect(h264NeedsMp4ToAnnexB(Uint8Array.of(0,0,0,1,0x65))).toBe(false);
    expect(h264NeedsMp4ToAnnexB(Uint8Array.of(0,0,1,0x65,0))).toBe(false);
    expect(h264NeedsMp4ToAnnexB(Uint8Array.of(0,0,0,2,0x65))).toBe(true);
    expect(h264NeedsMp4ToAnnexB(Uint8Array.of(0,0,2,0x65))).toBe(false);
    expect(h264NeedsMp4ToAnnexB(Uint8Array.of(1,0,0,1,0x65))).toBe(true);
  });
  it('resolves the format, the -fflags AVOption syntax and codec specifiers like Native',()=>{
    const file=(url:string,options:[string,string|null][]=[])=>({url,options:options.map(([name,value])=>({name,value}))});
    expect(isH264RawOutput(file('/a.h264'))).toBe(true);expect(isH264RawOutput(file('/a.264'))).toBe(true);expect(isH264RawOutput(file('/a.H264'))).toBe(true);
    expect(isH264RawOutput(file('/a.raw',[['-f','h264']]))).toBe(true);expect(isH264RawOutput(file('/a.h264',[['-f','matroska']]))).toBe(false);expect(isH264RawOutput(file('/a.mp4'))).toBe(false);
    expect(h264RawOutputRequested({global:[],inputs:[],outputs:[file('/x.264')]})).toBe(true);
    const AUTO=0x200000,EXACT=0x400;
    expect(outputFormatFlags('+bitexact')).toBe(AUTO|EXACT);expect(outputFormatFlags('bitexact')).toBe(EXACT);expect(outputFormatFlags('-autobsf')).toBe(0);
    expect(outputFormatFlags('bitexact+autobsf')).toBe(AUTO|EXACT);expect(outputFormatFlags('autobsf-autobsf+bitexact')).toBe(EXACT);expect(()=>outputFormatFlags('')).toThrow(/Unsupported -fflags/);
    expect(()=>outputFormatFlags('+genpts')).toThrow(/only bitexact and autobsf/);
    const command=(options:[string,string|null][],global:[string,string|null][]=[]):ParsedCommand=>({global:global.map(([name,value])=>({name,value})),inputs:[file('/in.mp4')],outputs:[file('/out.h264',options)]});
    const plan=preflightH264RawOutput(command([['-c','copy'],['-c:v','x'],['-codec:v:0','copy'],['-frames:v','7'],['-fflags','-autobsf'],['-an',null],['-map','0:v']],[['-y',null]]),'MP4');
    expect(plan).toMatchObject({overwrite:true,frames:7n,autoBsf:false,audio:false,video:true,maps:['0:v']});
    expect(h264RawCodecOption(plan,'video',0,0)).toBe('copy');expect(h264RawCodecOption(plan,'audio',0,1)).toBe('copy');
    expect(h264RawCodecOption(preflightH264RawOutput(command([['-c:1','copy']]),'MP4'),'video',0,0)).toBe(null);
    expect(preflightH264RawOutput(command([['-vframes','-1']]),'MP4').frames).toBe(null);
    const refusals:[[string,string|null][],RegExp][]=[[[['-b:v','1M']],/Unsupported output option/],[[['-f','mp4']],/requires -f h264/],[[['-c:v:x','copy']],/stream specifier/],[[['-frames','x']],/decimal/]];
    for(const [options,message] of refusals)expect(()=>preflightH264RawOutput(command(options),'MP4')).toThrow(message);
    expect(()=>preflightH264RawOutput(command([],[['-filter_complex','null']]),'MP4')).toThrow(/Unsupported global option/);
    expect(()=>preflightH264RawOutput({global:[],inputs:[file('/in.mp4')],outputs:[file('/in.mp4',[['-f','h264']])]},'MP4')).toThrow(/must differ/);
    expect(()=>preflightH264RawOutput({global:[],inputs:[file('/in.mp4')],outputs:[file('-',[['-f','h264']])]},'MP4')).toThrow(/absolute virtual paths/);
    expect(()=>preflightH264RawMp4({global:[],inputs:[file('/in.mp4',[['-ss','1']])],outputs:[file('/o.h264',[['-c','copy']])]})).toThrow(/Unsupported MP4 input option/);
    expect(()=>preflightH264RawMp4({global:[],inputs:[file('/in.mp4')],outputs:[file('/o.h264',[['-map','1:v']])]})).toThrow(/Unsupported MP4 mapping/);
  });
  it('reports encoder selection and init_muxer stream errors with the Native messages and statuses',()=>{
    const fail=(streams:H264RawStream[])=>{try{assertH264RawStreams(streams);}catch(error){expect(error).toBeInstanceOf(ExecutionError);return [(error as ExecutionError).message,(error as ExecutionError).exitCode];}return null;};
    const copy=(kind:H264RawStream['kind'],codec='h264'):H264RawStream=>({kind,codec,codecOption:'copy'});
    expect(fail([copy('video')])).toBe(null);
    expect(fail([])).toEqual(['Output file does not contain any stream',234]);
    expect(fail([{kind:'video',codec:'h264',codecOption:null}])).toEqual(['Automatic encoder selection failed Default encoder for format h264 (codec h264) is probably disabled. Please choose an encoder manually.',8]);
    expect(fail([copy('video'),{kind:'audio',codec:'aac',codecOption:null}])).toEqual(['Automatic encoder selection failed Default encoder for format h264 (codec none) is probably disabled. Please choose an encoder manually.',8]);
    expect(fail([{kind:'video',codec:'h264',codecOption:'libx264'}])).toEqual(["Unknown encoder 'libx264'",8]);
    expect(fail([{kind:'video',codec:'h264',codecOption:'h264'}])).toEqual(["Unknown encoder 'h264'",8]);
    expect(fail([{kind:'video',codec:'h264',codecOption:'mpeg4'}])?.[1]).toBe(1);
    expect(fail([copy('video','rawvideo')])).toEqual(['h264 muxer supports only codec h264 for type video',234]);
    expect(fail([copy('video'),copy('video')])).toEqual(['h264 muxer does not support more than one stream of type video',234]);
    expect(fail([copy('audio','aac')])).toEqual(['h264 muxer does not support any stream of type audio',234]);
    expect(fail([copy('video'),copy('subtitle','dvb_subtitle')])).toEqual(['h264 muxer does not support any stream of type subtitle',234]);
  });
  function context(options:{exists?:boolean;maxBufferBytes?:number;signal?:AbortSignal}={}){
    const writes:Uint8Array[]=[];const state={opened:0,committed:false,aborted:null as unknown};const diagnostics:string[]=[];
    const handle:WriteHandle={async write(chunk){writes.push(chunk.slice());},async commit(){state.committed=true;},async abort(reason){state.aborted=reason??'aborted';}};
    const ctx:BackendContext={signal:options.signal??new AbortController().signal,budget:{maxResidentBytes:1<<20,maxBufferBytes:options.maxBufferBytes??4,maxCpuTimeMs:1000,maxPendingPackets:8},reportDiagnostic:diagnostic=>diagnostics.push(diagnostic.message),
      filesystem:{async openRead(){throw new Error('unused');},async openWrite(){state.opened++;return handle;},async outputExists(){return options.exists??false;}}};
    return {ctx,state,diagnostics,get bytes(){return Buffer.concat(writes);},writes};
  }
  const plan=(overrides:Partial<ReturnType<typeof preflightH264RawOutput>>={})=>({...preflightH264RawOutput({global:[{name:'-y',value:null}],inputs:[{url:'/i.mp4',options:[]}],outputs:[{url:'/o.h264',options:[]}]},'MP4'),...overrides});
  async function* from(packets:readonly Uint8Array[]):AsyncIterable<H264RawPacket>{for(const data of packets)yield {data};}
  const extradata=avcc(4,[[0x67,1]],[[0x68,1]]);
  it('writes filtered packets in write-size chunks, or passes Annex B, short first packets and -autobsf through',async()=>{
    const first=lengthPrefixed([[0x65,0x80]],4),second=lengthPrefixed([[0x41,0x9a]],4);
    let run=context();expect(await writeH264Raw(run.ctx,plan(),extradata,from([first,second]))).toEqual(['/o.h264']);
    expect([...run.bytes]).toEqual([0,0,0,1,0x67,1,0,0,0,1,0x68,1,0,0,1,0x65,0x80,0,0,0,1,0x41,0x9a]);
    expect(run.writes.every(chunk=>chunk.length<=4)).toBe(true);expect(run.state.committed).toBe(true);
    run=context();await writeH264Raw(run.ctx,plan({autoBsf:false}),extradata,from([first,second]));expect(run.bytes.equals(Buffer.concat([first,second]))).toBe(true);
    const annexB=Uint8Array.of(0,0,0,1,0x65,0x80);
    run=context();await writeH264Raw(run.ctx,plan(),extradata,from([annexB,second]));expect(run.bytes.equals(Buffer.concat([annexB,second]))).toBe(true);
    const tiny=Uint8Array.of(0,0,0,1);
    run=context();await writeH264Raw(run.ctx,plan(),extradata,from([tiny,second]));expect(run.bytes.equals(Buffer.concat([tiny,second]))).toBe(true);
    run=context();await writeH264Raw(run.ctx,plan(),Uint8Array.of(0,0,1,0x67,1),from([first]));expect(run.bytes.equals(Buffer.from(first))).toBe(true);
    const limited:Uint8Array[]=[];for await(const packet of limitH264RawPackets(from([first,second,first]),2n))limited.push(packet.data);expect(limited).toEqual([first,second]);
    for await(const packet of limitH264RawPackets(from([first]),0n))throw new Error('unexpected '+packet.data.length);
  });
  it('initialises the filter at the first packet (status 183 on bad extradata), aborts on a rejected packet (183) and honours the output policy and cancellation',async()=>{
    // check_bitstream only runs for a packet: without one the bad extradata is never read and the file is empty.
    let run=context();
    await writeH264Raw(run.ctx,plan(),Uint8Array.of(1,2,3),from([]));expect(run.state.committed).toBe(true);expect(run.bytes.length).toBe(0);
    run=context();
    const uninitialised=await writeH264Raw(run.ctx,plan(),Uint8Array.of(1,2,3),from([lengthPrefixed([[0x65,0x80]],4)])).catch(error=>error as ExecutionError);
    expect(uninitialised).toBeInstanceOf(ExecutionError);expect((uninitialised as ExecutionError).exitCode).toBe(183);
    expect((uninitialised as ExecutionError).message).toBe('Error submitting a packet to the muxer: Invalid data found when processing input');
    expect(run.diagnostics).toEqual(['Invalid extradata size: 3']);expect(run.state.committed).toBe(false);expect(run.state.aborted).not.toBe(null);expect(run.bytes.length).toBe(0);
    // An Annex B first packet never initialises the filter, so the same extradata passes.
    run=context();await writeH264Raw(run.ctx,plan(),Uint8Array.of(1,2,3),from([Uint8Array.of(0,0,0,1,0x65,0x80)]));expect(run.state.committed).toBe(true);
    run=context();
    const rejected=await writeH264Raw(run.ctx,plan(),extradata,from([lengthPrefixed([[0x65,0x80]],4),Uint8Array.of(0,0,0,9,1)])).catch(error=>error as ExecutionError);
    expect(rejected).toBeInstanceOf(ExecutionError);expect((rejected as ExecutionError).exitCode).toBe(183);expect(run.state.committed).toBe(false);expect(run.state.aborted).not.toBe(null);
    run=context();
    await expect(writeH264Raw(run.ctx,plan(),extradata,from([lengthPrefixed([[0x65,0x80]],4),new Uint8Array(0)]))).rejects.toThrow(/Empty packets/);expect(run.state.committed).toBe(false);
    run=context({exists:true});
    await expect(writeH264Raw(run.ctx,plan({overwrite:false}),extradata,from([]))).rejects.toBeInstanceOf(ExecutionExit);expect(run.state.opened).toBe(0);
    const controller=new AbortController();run=context({signal:controller.signal});
    async function* cancelling(){yield {data:lengthPrefixed([[0x65,0x80]],4)};controller.abort(new Error('stop'));yield {data:lengthPrefixed([[0x41,0x80]],4)};}
    await expect(writeH264Raw(run.ctx,plan(),extradata,cancelling())).rejects.toThrow('stop');expect(run.state.committed).toBe(false);expect(run.state.aborted).not.toBe(null);
    run=context();
    await expect(writeH264Raw({...run.ctx,budget:{...run.ctx.budget,maxResidentBytes:40}},plan(),extradata,from([lengthPrefixed([[0x65,...new Array(30).fill(1)]],4)]))).rejects.toThrow(/allocation budget/);
    expect(run.state.committed).toBe(false);
  });
});
