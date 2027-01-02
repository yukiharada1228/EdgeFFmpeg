import {describe,it,expect} from 'vitest';
import {muxMovVideo,buildMovVideoMoov,movChunkPlan,MovMuxError} from '@edge-ffmpeg/containers';
import type {MovVideoStream} from '@edge-ffmpeg/containers';
import type {MediaPacket} from '@edge-ffmpeg/avutil';

interface Box {type:string;start:number;body:number;end:number}
function boxes(data:Uint8Array,start:number,end:number):Box[]{
  const out:Box[]=[],view=new DataView(data.buffer,data.byteOffset,data.byteLength);
  for(let at=start;at<end;){const size=view.getUint32(at);out.push({type:String.fromCharCode(...data.subarray(at+4,at+8)),start:at,body:at+8,end:at+size});expect(size).toBeGreaterThanOrEqual(8);at+=size;}
  return out;
}
const containers=new Set(['moov','trak','edts','mdia','minf','dinf','stbl','udta']);
function find(data:Uint8Array,path:readonly string[]):Box{
  let list=boxes(data,0,data.length),found:Box|undefined;
  for(const [index,type] of path.entries()){found=list.find(box=>box.type===type);if(!found)throw new Error('missing '+path.slice(0,index+1).join('/'));list=containers.has(type)?boxes(data,found.body,found.end):[];}
  return found!;
}
const u32=(data:Uint8Array,at:number)=>new DataView(data.buffer,data.byteOffset).getUint32(at);
const u16=(data:Uint8Array,at:number)=>new DataView(data.buffer,data.byteOffset).getUint16(at);
const stream=(override:Partial<MovVideoStream>={}):MovVideoStream=>({codecTag:'apch',width:70,height:38,timeBase:{num:1n,den:25n},compressorName:'Lavc prores_aw',bitsPerCodedSample:0,fieldOrder:1,...override});

/** build_chunks restated: a new chunk starts whenever adding the sample would reach 1 MiB. */
function naiveChunks(sizes:readonly number[]):number[][]{
  const chunks:number[][]=[];let current:number[]=[],bytes=0;
  for(const size of sizes){if(current.length&&bytes+size<1048576){current.push(size);bytes+=size;}else{if(current.length)chunks.push(current);current=[size];bytes=size;}}
  if(current.length)chunks.push(current);return chunks;
}

describe('MOV video layout',()=>{
  it('plans chunks like build_chunks',()=>{
    let s=11;const next=()=>{s=(Math.imul(s,1103515245)+12345)>>>0;return s>>>8;};
    for(let n=0;n<200;n++){
      const sizes=Array.from({length:1+n%17},()=>1+next()%600000),plan=movChunkPlan(sizes),chunks=naiveChunks(sizes);
      expect(plan.samplesPerChunk).toEqual(chunks.map(chunk=>chunk.length));
      let offset=0;expect(plan.chunkOffsets).toEqual(chunks.map(chunk=>{const at=BigInt(offset);offset+=chunk.reduce((a,b)=>a+b,0);return at;}));
    }
    expect(movChunkPlan([1048575,1]).samplesPerChunk).toEqual([1,1]);expect(movChunkPlan([1048574,1]).samplesPerChunk).toEqual([2]);
  });
  it('writes the QuickTime track boxes with movenc field values',()=>{
    const sizes=[100,200,300],moov=buildMovVideoMoov(stream(),sizes,36n,{bitexact:true});
    expect(boxes(moov,0,moov.length).map(box=>box.type)).toEqual(['moov']);
    expect(boxes(moov,8,moov.length).map(box=>box.type)).toEqual(['mvhd','trak']);
    const mvhd=find(moov,['moov','mvhd']);expect(u32(moov,mvhd.body+12)).toBe(1000);expect(u32(moov,mvhd.body+16)).toBe(120);expect(u32(moov,mvhd.end-4)).toBe(2);
    const tkhd=find(moov,['moov','trak','tkhd']);expect(u32(moov,tkhd.body)).toBe(3);expect(u32(moov,tkhd.body+20)).toBe(120);expect(u32(moov,tkhd.end-8)).toBe(70*65536);expect(u32(moov,tkhd.end-4)).toBe(38*65536);
    const elst=find(moov,['moov','trak','edts','elst']);expect([u32(moov,elst.body+4),u32(moov,elst.body+8),u32(moov,elst.body+12),u32(moov,elst.body+16)]).toEqual([1,120,0,65536]);
    const mdhd=find(moov,['moov','trak','mdia','mdhd']);expect([u32(moov,mdhd.body+12),u32(moov,mdhd.body+16),u16(moov,mdhd.body+20)]).toEqual([12800,1536,32767]);
    const stsd=find(moov,['moov','trak','mdia','minf','stbl','stsd']),entry=stsd.body+8;
    expect(String.fromCharCode(...moov.subarray(entry+4,entry+8))).toBe('apch');expect(String.fromCharCode(...moov.subarray(entry+20,entry+24))).toBe('FFMP');
    expect(moov[entry+50]).toBe(14);expect(Buffer.from(moov.subarray(entry+51,entry+65)).toString('latin1')).toBe('Lavc prores_aw');expect(u16(moov,entry+82)).toBe(0x18);
    expect(String.fromCharCode(...moov.subarray(entry+90,entry+94))).toBe('fiel');expect(u16(moov,entry+94)).toBe(0x0100);
    const stts=find(moov,['moov','trak','mdia','minf','stbl','stts']);expect([u32(moov,stts.body+4),u32(moov,stts.body+8),u32(moov,stts.body+12)]).toEqual([1,3,512]);
    const stsz=find(moov,['moov','trak','mdia','minf','stbl','stsz']);expect([u32(moov,stsz.body+4),u32(moov,stsz.body+8),u32(moov,stsz.body+12),u32(moov,stsz.body+20)]).toEqual([0,3,100,300]);
    const stco=find(moov,['moov','trak','mdia','minf','stbl','stco']);expect([u32(moov,stco.body+4),u32(moov,stco.body+8)]).toEqual([1,36]);
  });
  it('derives movie and track clocks, constant sizes, chunk runs, depth, field order and udta',()=>{
    const ntsc=buildMovVideoMoov(stream({timeBase:{num:1001n,den:30000n},bitsPerCodedSample:32,fieldOrder:5,codecTag:'ap4x'}),[5,5],36n,{bitexact:false,software:'Lavf63.1.102'});
    expect(u32(ntsc,find(ntsc,['moov','mvhd']).body+12)).toBe(30000);expect(u32(ntsc,find(ntsc,['moov','trak','mdia','mdhd']).body+12)).toBe(30000);
    const stsz=find(ntsc,['moov','trak','mdia','minf','stbl','stsz']);expect([u32(ntsc,stsz.body+4),u32(ntsc,stsz.body+8)]).toEqual([5,2]);
    const entry=find(ntsc,['moov','trak','mdia','minf','stbl','stsd']).body+8;expect(u16(ntsc,entry+82)).toBe(32);expect(u16(ntsc,entry+94)).toBe(0x020e);
    const swr=find(ntsc,['moov','udta','©swr']);expect(Buffer.from(ntsc.subarray(swr.body+4,swr.end)).toString()).toBe('Lavf63.1.102');expect(u16(ntsc,swr.body+2)).toBe(0x55c4);
    const big=600000,chunked=buildMovVideoMoov(stream({timeBase:{num:1n,den:60n}}),[big,big,big,10,big],36n,{bitexact:true});
    expect(u32(chunked,find(chunked,['moov','trak','mdia','mdhd']).body+12)).toBe(15360);
    const stsc=find(chunked,['moov','trak','mdia','minf','stbl','stsc']),runs=u32(chunked,stsc.body+4);
    expect(runs).toBe(3);expect([0,1,2].map(i=>[u32(chunked,stsc.body+8+i*12),u32(chunked,stsc.body+12+i*12)])).toEqual([[1,1],[3,2],[4,1]]);
    const stco=find(chunked,['moov','trak','mdia','minf','stbl','stco']);expect(u32(chunked,stco.body+4)).toBe(4);expect([0,1,2,3].map(i=>u32(chunked,stco.body+8+i*4))).toEqual([36,36+big,36+2*big,36+3*big+10]);
    const empty=buildMovVideoMoov(stream(),[],36n,{bitexact:true});expect(boxes(empty,8,empty.length).map(box=>box.type)).toEqual(['mvhd']);expect(u32(empty,find(empty,['moov','mvhd']).body+16)).toBe(0);
  });
  it('refuses layouts outside the implemented boxes',()=>{
    const refuse=(action:()=>unknown,text:RegExp)=>{let caught:unknown;try{action();}catch(error){caught=error;}expect(caught).toBeInstanceOf(MovMuxError);expect(String(caught)).toMatch(text);};
    refuse(()=>buildMovVideoMoov(stream({timeBase:{num:0n,den:25n}}),[1],36n,{bitexact:true}),/time base/);
    refuse(()=>buildMovVideoMoov(stream({timeBase:{num:1n,den:5000000000n}}),[1],36n,{bitexact:true}),/timescale/);
    refuse(()=>buildMovVideoMoov(stream({timeBase:{num:100000n,den:1n}}),new Array(30000).fill(1),36n,{bitexact:true}),/64-bit/);
    refuse(()=>buildMovVideoMoov(stream({codecTag:'ap4'}),[1],36n,{bitexact:true}),/codec tag/);
    refuse(()=>buildMovVideoMoov(stream({width:65536}),[1],36n,{bitexact:true}),/too large/);
    refuse(()=>buildMovVideoMoov(stream({fieldOrder:7 as never}),[1],36n,{bitexact:true}),/field order/);
    refuse(()=>buildMovVideoMoov(stream(),[1],0x100000000n,{bitexact:true}),/co64/);
  });
});

describe('MOV video muxing',()=>{
  const packet=(index:number,size:number,override:Partial<MediaPacket>={}):MediaPacket=>({streamIndex:0,data:new Uint8Array(size).fill(index+1),pts:BigInt(index),dts:BigInt(index),duration:1n,timeBase:{num:1n,den:25n},flags:1,...override});
  async function* of(list:readonly MediaPacket[]){yield* list;}
  function sink(){const state={parts:[] as Uint8Array[],committed:false,aborted:false};return {state,handle:{async write(data:Uint8Array){state.parts.push(data.slice());},async commit(){state.committed=true;},async abort(){state.aborted=true;}}};}
  it('writes ftyp, wide, mdat payload and moov in bounded writes',async()=>{
    const {state,handle}=sink(),sizes=[10,20];
    await muxMovVideo(handle,stream(),sizes,of([packet(0,10),packet(1,20)]),{bitexact:true,maxWriteBytes:7,maxSamples:10});
    const file=Buffer.concat(state.parts);expect(state.committed).toBe(true);expect(state.parts.every(part=>part.length<=7)).toBe(true);
    expect(file.subarray(0,28).toString('latin1')).toBe('\0\0\0\x14ftypqt  \0\0\x02\0qt  \0\0\0\x08wide');
    expect(file.readUInt32BE(28)).toBe(38);expect(file.subarray(32,36).toString()).toBe('mdat');expect([...file.subarray(36,46)]).toEqual(new Array(10).fill(1));
    expect(Buffer.from(file.subarray(66)).equals(Buffer.from(buildMovVideoMoov(stream(),sizes,36n,{bitexact:true})))).toBe(true);
  });
  it.each([
    ['excess packet',[packet(0,10),packet(1,10)],[10],/Excess/],
    ['missing packet',[packet(0,10)],[10,10],/Missing/],
    ['size mismatch',[packet(0,9)],[10],/sample plan/],
    ['timestamp gap',[packet(0,10),packet(2,10)],[10,10],/sample plan/],
    ['time base change',[packet(0,10,{timeBase:{num:1n,den:50n}})],[10],/sample plan/],
    ['non-keyframe',[packet(0,10,{flags:0})],[10],/sample plan/],
    ['bad size plan',[],[0],/sample size/]
  ] as const)('aborts without commit on %s',async(_name,list,sizes,message)=>{
    const {state,handle}=sink();
    await expect(muxMovVideo(handle,stream(),sizes,of(list),{bitexact:true,maxWriteBytes:64,maxSamples:10})).rejects.toThrow(message);
    expect(state.aborted).toBe(true);expect(state.committed).toBe(false);
  });
  it('enforces budgets and cancellation',async()=>{
    const {state,handle}=sink();
    await expect(muxMovVideo(handle,stream(),[1,1],of([]),{bitexact:true,maxWriteBytes:64,maxSamples:1})).rejects.toThrow(/sample budget/);expect(state.aborted).toBe(true);
    const controller=new AbortController();controller.abort();const second=sink();
    await expect(muxMovVideo(second.handle,stream(),[1],of([packet(0,1)]),{bitexact:true,maxWriteBytes:64,maxSamples:1,signal:controller.signal})).rejects.toThrow();expect(second.state.committed).toBe(false);
  });
});
