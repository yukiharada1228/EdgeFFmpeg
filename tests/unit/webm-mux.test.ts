import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {BackendContext,VirtualFileSystem,WriteHandle} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {matroskaXiphCodecPrivate,muxMatroska,opusPacketSamples} from '@edge-ffmpeg/containers';
import type {MatroskaPacket,MatroskaTrack} from '@edge-ffmpeg/containers';
import {parseArgv} from '@edge-ffmpeg/cli';
import {WEBM_CODEC_ERROR,outputStreamCodec,parseWebmMuxerOptions,webmOutputFormat,webmOutputRequested} from '../../packages/avformat/src/webm-output.js';
import {matroskaOutputFormat,matroskaOutputRequested} from '../../packages/avformat/src/matroska-output.js';
import {assertVp9SuperframePassthrough,opusParserSamples,vp8ParserFrame,vp9DecoderColour,vp9ParserFrame} from '../../packages/avformat/src/matroska-webm-stream.js';

// ---- Independent naive restatement of the webm muxer layout (MODE_WEBM: no CRC32, bitexact, seekable). ----
const cat=(...parts:(Uint8Array|number[])[])=>Buffer.concat(parts.map(part=>Buffer.from(part)));
const idBytes=(id:number)=>{const out:number[]=[];for(let v=id;v>0;v=Math.floor(v/256))out.unshift(v%256);return out;};
const vint=(value:number,n:number)=>{const out:number[]=[];let v=BigInt(value)|(1n<<BigInt(7*n));for(let i=0;i<n;i++){out.unshift(Number(v&255n));v>>=8n;}return out;};
const minimal=(value:number)=>{let n=1;while(value>=2**(7*n)-1)n++;return n;};
const el=(id:number,payload:Uint8Array|number[],n?:number)=>cat(idBytes(id),vint(payload.length,n??minimal(payload.length)),payload);
const num=(value:number|bigint)=>{let v=BigInt(value);const out:number[]=[];do{out.unshift(Number(v&255n));v>>=8n;}while(v>0n);return out;};
const u=(id:number,value:number|bigint)=>el(id,num(value));
const s=(id:number,value:number)=>{let bytes=1;while(!(value>=-(2**(8*bytes-1))&&value<2**(8*bytes-1)))bytes++;const out:number[]=[];let v=BigInt.asUintN(8*bytes,BigInt(value));for(let i=0;i<bytes;i++){out.unshift(Number(v&255n));v>>=8n;}return el(id,out);};
const str=(id:number,value:string)=>el(id,Buffer.from(value,'latin1'));
const f64=(id:number,value:number)=>{const b=Buffer.alloc(8);b.writeDoubleBE(value);return el(id,b);};
const uid=(id:number,value:number)=>{const b=Buffer.alloc(8);b.writeBigUInt64BE(BigInt(value));return el(id,b);};
const voidEl=(size:number)=>size<10?cat([0xEC],vint(size-2,1),Buffer.alloc(size-2)):cat([0xEC],vint(size-9,8),Buffer.alloc(size-9));
const duration=(ms:number)=>{const sec=ms/1000,whole=Math.trunc(sec);return `${String(Math.trunc(whole/3600)).padStart(2,'0')}:${String(Math.trunc(whole/60)%60).padStart(2,'0')}:${(sec%60).toFixed(9).padStart(12,'0')}`;};

interface NaivePacket {pts:number;duration:number;data:Buffer;discard?:number}
/** One Opus track (CodecDelay in samples), one WebVTT subtitle track, or one VP9 video track (display width, colour). */
type NaiveTrack={kind:'opus';channels:number;padding:number;head:Buffer}|{kind:'vtt'}|{kind:'vp9';width:number;height:number;displayWidth:number;matrix:number;range:number;frameMs:number};
function naiveWebm(track:NaiveTrack,packets:readonly NaivePacket[]):Buffer{
  const header=el(0x1A45DFA3,cat(u(0x4286,1),u(0x42F7,1),u(0x42F2,4),u(0x42F3,8),str(0x4282,'webm'),u(0x4287,track.kind==='opus'?4:2),u(0x4285,2)));
  const segmentStart=header.length+12;
  const tsOffset=track.kind==='opus'?Math.round(track.padding/48):0;
  let entry=cat(u(0xD7,1),uid(0x73C5,1),u(0x9C,0),str(0x22B59C,'und'),u(0x88,0));
  if(track.kind==='opus')entry=cat(entry,str(0x86,'A_OPUS'),...(track.padding?[u(0x56AA,Math.round(track.padding*1e9/48000))]:[]),u(0x56BB,80000000),u(0x83,2),el(0xE1,cat(u(0x9F,track.channels),f64(0xB5,48000),u(0x6264,32)),1),u(0x55EE,0),el(0x63A2,track.head));
  else if(track.kind==='vtt')entry=cat(entry,str(0x86,'D_WEBVTT/SUBTITLES'),u(0x83,17),u(0x55EE,0));
  else entry=cat(entry,str(0x86,'V_VP9'),u(0x83,1),u(0x23E383,track.frameMs*1000000),el(0xE0,cat(u(0xB0,track.width),u(0xBA,track.height),u(0x54B0,track.displayWidth),u(0x54BA,track.height),el(0x55B0,cat(u(0x55B1,track.matrix),u(0x55B9,track.range))))),u(0x55EE,0),voidEl(11));
  const tracks=el(0x1654AE6B,el(0xAE,entry,8));
  // Clusters: a new one past 5000 ms; Opus packets wait one packet (the cached audio packet) before being written.
  const clusters:{pts:number;blocks:Buffer[];cues:[number,number,number][]}[]=[];let open=null as (typeof clusters)[number]|null,hasCue=false,total=0;
  const size=()=>u(0xE7,open!.pts).length+open!.blocks.reduce((sum,block)=>sum+block.length,0);
  const write=(p:NaivePacket)=>{
    const ts=p.pts+tsOffset;
    if(!open){open={pts:Math.max(0,ts),blocks:[],cues:[]};clusters.push(open);if(track.kind==='opus')hasCue=false;}
    const rel=ts-open.pts,relative=size(),payload=cat([0x81],[(rel>>8)&255,rel&255],[0],p.data);
    const toc=track.kind==='opus'?Math.round(opusPacketSamplesNaive(p.data)/48):0;
    const children:Buffer[]=[];
    if(track.kind==='vtt'&&p.duration>0)children.push(u(0x9B,p.duration));
    if(track.kind==='opus'&&toc!==p.duration)children.push(u(0x9B,p.duration));
    if(p.discard)children.push(s(0x75A2,Math.round(p.discard*1e9/48000)));
    if(children.length||track.kind==='vtt')open.blocks.push(el(0xA0,cat(el(0xA1,payload),...children)));
    else{payload[3]=0x80;open.blocks.push(el(0xA3,payload));}
    if(track.kind!=='opus'||!hasCue){open.cues.push([ts,relative,track.kind==='vtt'?p.duration:0]);hasCue=true;}
    total=Math.max(total,ts+Math.max(0,p.duration));
  };
  let pending:NaivePacket|null=null;
  for(const p of packets){
    if(open&&p.pts+tsOffset-open.pts>5000)open=null;
    if(pending){write(pending);pending=null;}
    if(track.kind==='opus')pending=p;else write(p);
  }
  if(pending)write(pending);
  const clusterBytes=clusters.map(cluster=>el(0x1F43B675,cat(u(0xE7,cluster.pts),...cluster.blocks)));
  const info=(dur:number)=>el(0x1549A966,cat(u(0x2AD7B1,1000000),str(0x4D80,'Lavf'),str(0x5741,'Lavf'),f64(0x4489,dur)));
  const simple=el(0x67C8,cat(str(0x45A3,'DURATION'),el(0x4487,(()=>{const b=Buffer.alloc(19);b.write(duration(total).slice(0,19),'latin1');return b;})())),1);
  const tags=el(0x1254C367,el(0x7373,cat(el(0x63C0,uid(0x63C5,1),1),simple)));
  const infoAt=161,tracksAt=infoAt+info(total).length,tagsAt=tracksAt+tracks.length,clustersAt=tagsAt+tags.length;
  const positions:number[]=[];let at=clustersAt;for(const bytes of clusterBytes){positions.push(at);at+=bytes.length;}
  // Cue points in timestamp order (stable); entries with one timestamp share a CuePoint.
  const entries=clusters.flatMap((cluster,index)=>cluster.cues.map(([ts,rel,dur])=>({ts,rel,dur,index}))).map((entry,order)=>({...entry,order})).sort((a,b)=>a.ts-b.ts||a.order-b.order);
  const points:Buffer[]=[];
  for(let i=0;i<entries.length;){const ts=entries[i]!.ts,group:Buffer[]=[];while(i<entries.length&&entries[i]!.ts===ts){const {rel,dur,index}=entries[i]!;group.push(el(0xB7,cat(u(0xF7,1),u(0xF1,positions[index]!),u(0xF0,rel),...(dur>0?[u(0xB2,dur)]:[])),1));i++;}points.push(el(0xBB,cat(u(0xB3,ts),...group)));}
  const cues=el(0x1C53BB6B,cat(...points));
  const seek=(id:number,pos:number)=>el(0x4DBB,cat(el(0x53AB,idBytes(id)),u(0x53AC,pos)),1);
  const seekHead=el(0x114D9B74,cat(seek(0x1549A966,infoAt),seek(0x1654AE6B,tracksAt),seek(0x1254C367,tagsAt),seek(0x1C53BB6B,at)));
  const body=cat(seekHead,voidEl(161-seekHead.length),info(total),tracks,tags,...clusterBytes,cues);
  expect(segmentStart).toBe(header.length+12);
  return cat(header,[0x18,0x53,0x80,0x67],vint(body.length,8),body);
}
const FRAME=[480,960,1920,2880,480,960,1920,2880,480,960,1920,2880,480,960,480,960,120,240,480,960,120,240,480,960,120,240,480,960,120,240,480,960];
function opusPacketSamplesNaive(data:Uint8Array):number{const code=data[0]!%4;const count=code===0?1:code===3?data[1]!%64:2;return count*FRAME[Math.floor(data[0]!/8)]!;}

function sink(){const parts:Uint8Array[]=[];let committed=false,aborted:unknown=null;const handle:WriteHandle={async write(chunk){parts.push(chunk.slice());},async commit(){committed=true;},async abort(reason){aborted=reason??'aborted';}};
  return {handle,get bytes(){return Buffer.concat(parts);},get committed(){return committed;},get aborted(){return aborted;}};}
async function* from(packets:readonly MatroskaPacket[]){for(const packet of packets)yield packet;}
async function mux(tracks:readonly MatroskaTrack[],packets:readonly MatroskaPacket[],extra:{clusterSizeLimit?:number;clusterTimeLimit?:bigint}={}){const out=sink();await muxMatroska(out.handle,tracks,from(packets),{globalTags:[],webm:true,...extra,maxOutputBytes:64*1024*1024,maxWriteBytes:777});expect(out.committed).toBe(true);return out.bytes;}
const opusHead=(channels:number,padding:number)=>Buffer.from([...Buffer.from('OpusHead'),1,channels,padding&255,padding>>8,0x80,0xbb,0,0,0,0,0]);
let seed=12345;const rand=(n:number)=>{seed=(seed*1103515245+12345)%2147483648;return seed%n;};

describe('webm muxer layout',()=>{
  it('matches the naive restatement for Opus tracks with CodecDelay, TOC BlockDurations, DiscardPadding and clusters',async()=>{
    for(let round=0;round<60;round++){
      const channels=1+rand(2),padding=[0,120,312,3840][rand(4)]!,config=rand(32),code=rand(4),head=opusHead(channels,padding);
      const packets:NaivePacket[]=[];let pts=-Math.round(padding/48);
      const count=1+rand(round%5===0?400:40);
      for(let i=0;i<count;i++){
        const data=Buffer.alloc(2+rand(60),i&255);data[0]=(config<<3)|code;if(code===3)data[1]=1+rand(3);
        const samples=opusPacketSamplesNaive(data),ms=Math.round(samples/48)||1,dur=i===count-1&&rand(2)?Math.max(1,ms-rand(ms)):ms;
        packets.push({pts,duration:dur,data,...(i===count-1&&rand(2)?{discard:1+rand(900)}:{})});pts+=ms;
      }
      const expected=naiveWebm({kind:'opus',channels,padding,head},packets);
      const actual=await mux([{type:'audio',codecId:'A_OPUS',codecPrivate:head,language:'und',isDefault:false,defaultDuration:null,audio:{channels,sampleRate:48000,bitDepth:32},...(padding?{initialPadding:padding}:{}),tags:[]}],
        packets.map(p=>({track:0,pts:BigInt(p.pts),dts:BigInt(p.pts),duration:BigInt(p.duration),keyframe:true,data:p.data,...(p.discard?{discardPadding:p.discard}:{})})));
      expect(actual.toString('hex'),`round ${round}`).toBe(expected.toString('hex'));
    }
  });
  it('matches the naive restatement for WebVTT tracks (forced BlockGroups, BlockDuration, CueDuration for every cue)',async()=>{
    for(let round=0;round<40;round++){
      const packets:NaivePacket[]=[];let pts=rand(3000);
      for(let i=0,count=1+rand(30);i<count;i++){const data=Buffer.from(`${i?'id'+i:''}\n${rand(2)?'line:0':''}\ncue ${i} ${'x'.repeat(rand(40))}`,'latin1');packets.push({pts,duration:rand(4)?1+rand(3000):0,data});pts+=rand(2)?0:rand(2500);}
      const expected=naiveWebm({kind:'vtt'},packets);
      const actual=await mux([{type:'subtitle',codecId:'D_WEBVTT/SUBTITLES',subtitleTrackType:17,codecPrivate:new Uint8Array(0),language:'und',isDefault:false,defaultDuration:null,tags:[]}],
        packets.map(p=>({track:0,pts:BigInt(p.pts),dts:BigInt(p.pts),duration:BigInt(p.duration),keyframe:false,data:p.data})));
      expect(actual.toString('hex'),`round ${round}`).toBe(expected.toString('hex'));
    }
  });
  it('matches the naive restatement for VP9 tracks (DisplayWidth without DisplayUnit, Colour, no CRC32)',async()=>{
    const data=Buffer.alloc(100,7);
    const packets:NaivePacket[]=Array.from({length:12},(_,i)=>({pts:i*100,duration:100,data}));
    const expected=naiveWebm({kind:'vp9',width:64,height:48,displayWidth:85,matrix:1,range:1,frameMs:100},packets);
    const actual=await mux([{type:'video',codecId:'V_VP9',codecPrivate:new Uint8Array(0),language:'und',isDefault:false,defaultDuration:{num:1n,den:10n},video:{width:64,height:48,fieldOrder:'unknown',colour:{matrix:1,range:1},sampleAspectRatio:{num:4n,den:3n}},tags:[]}],
      packets.map(p=>({track:0,pts:BigInt(p.pts),dts:BigInt(p.pts),duration:100n,keyframe:true,data:p.data})));
    expect(actual.toString('hex')).toBe(expected.toString('hex'));
  });
  it('applies cluster_time_limit and cluster_size_limit and rejects malformed WebM tracks and packets with an abort',async()=>{
    const track:MatroskaTrack={type:'subtitle',codecId:'D_WEBVTT/SUBTITLES',subtitleTrackType:17,codecPrivate:new Uint8Array(0),language:'und',isDefault:false,defaultDuration:null,tags:[]};
    const packets=Array.from({length:6},(_,i):MatroskaPacket=>({track:0,pts:BigInt(i*300),dts:BigInt(i*300),duration:100n,keyframe:true,data:Buffer.from('\n\nhello')}));
    const clusters=(bytes:Buffer)=>{let count=0;for(let i=0;i+4<=bytes.length;i++)if(bytes.readUInt32BE(i)===0x1F43B675)count++;return count;};
    expect(clusters(await mux([track],packets))).toBe(1);
    expect(clusters(await mux([track],packets,{clusterTimeLimit:500n}))).toBe(3);
    expect(clusters(await mux([track],packets,{clusterSizeLimit:20}))).toBe(6);
    for(const [tracks,list] of [[[{...track,audio:{channels:1,sampleRate:48000,bitDepth:32}}],packets],[[{...track,subtitleTrackType:5 as 17}],packets],[[{...track,initialPadding:10}],packets],[[track],[{...packets[0]!,discardPadding:10}]]] as const){
      const out=sink();await expect(muxMatroska(out.handle,tracks,from(list),{globalTags:[],webm:true,maxOutputBytes:1<<20,maxWriteBytes:100})).rejects.toThrow(/Invalid Matroska/);expect(out.aborted).not.toBeNull();expect(out.committed).toBe(false);
    }
  });
});

describe('webm helpers',()=>{
  it('restates parse_opus_packet_duration and the Opus parser limits for every TOC byte',()=>{
    for(let toc=0;toc<256;toc++)for(const second of [0,1,17,63,64,200]){
      const data=Uint8Array.of(toc,second);
      expect(opusPacketSamples(data)).toBe(opusPacketSamplesNaive(data));
      const samples=opusPacketSamplesNaive(data);
      if(samples>0&&samples<=5760)expect(opusParserSamples(data)).toBe(samples);else expect(()=>opusParserSamples(data)).toThrow(/Opus packets/);
    }
    expect(opusPacketSamples(Uint8Array.of(3))).toBeNull();expect(opusPacketSamples(new Uint8Array(0))).toBeNull();
  });
  it('builds the Xiph-laced Vorbis CodecPrivate from both avpriv_split_xiph_headers forms',()=>{
    for(const sizes of [[30,20,100],[30,254,3000],[30,255,1],[30,600,510]]){
      const headers=sizes.map((size,i)=>Buffer.alloc(size,i+1));
      const lace=(n:number)=>[...Array(Math.floor(n/255)).fill(255),n%255];
      const expected=cat([2],lace(sizes[0]!),lace(sizes[1]!),...headers);
      expect(Buffer.from(matroskaXiphCodecPrivate(expected,30)!).equals(expected)).toBe(true);
      const sixteen=cat(...headers.flatMap(h=>[[h.length>>8,h.length&255],h]));
      expect(Buffer.from(matroskaXiphCodecPrivate(sixteen,30)!).equals(expected)).toBe(true);
    }
    expect(matroskaXiphCodecPrivate(Uint8Array.of(1,2,3,4),30)).toBeNull();
  });
  it('reads the VP8/VP9 parser key frames, the VP9 decoder colour and the superframe passthrough rule',()=>{
    expect(vp8ParserFrame(Uint8Array.of(0x10,0,0)).key).toBe(true);expect(vp8ParserFrame(Uint8Array.of(0x11,0,0)).key).toBe(false);
    expect(()=>vp8ParserFrame(Uint8Array.of(0x10))).toThrow();expect(()=>vp8ParserFrame(Uint8Array.of(0x0e,0,0))).toThrow(/profile/);
    const bits=(fields:[number,number][])=>{let text='';for(const [value,width] of fields)text+=value.toString(2).padStart(width,'0');text=text.padEnd(Math.ceil(text.length/8)*8+8,'0');return Uint8Array.from(text.match(/.{8}/g)!.map(byte=>parseInt(byte,2)));};
    // marker 2, profile bits (low, high), show_existing, frame type, show_frame, error_res, sync code, colour.
    const key=(cs:number,full:number)=>bits([[2,2],[0,1],[0,1],[0,1],[0,1],[1,1],[0,1],[0x498342,24],[cs,3],[full,1]]);
    for(let cs=1;cs<7;cs++)for(const full of [0,1])expect(vp9DecoderColour(key(cs,full))).toEqual({matrix:[2,5,1,6,7,9,3,0][cs],range:full?2:1});
    expect(vp9DecoderColour(key(0,0))).toEqual({matrix:2,range:1});
    const rgb=bits([[2,2],[1,1],[0,1],[0,1],[0,1],[1,1],[0,1],[0x498342,24],[7,3],[0,1]]);
    expect(vp9DecoderColour(rgb)).toEqual({matrix:0,range:2});
    expect(vp9ParserFrame(key(1,0)).key).toBe(true);
    const inter=bits([[2,2],[0,1],[0,1],[0,1],[1,1],[1,1]]),hidden=bits([[2,2],[0,1],[0,1],[0,1],[1,1],[0,1]]),existing=bits([[2,2],[0,1],[0,1],[1,1],[0,3]]);
    expect(vp9ParserFrame(inter).key).toBe(false);expect(vp9ParserFrame(existing).key).toBe(false);
    expect(()=>vp9DecoderColour(inter)).toThrow(/not a key frame/);
    expect(()=>assertVp9SuperframePassthrough(inter)).not.toThrow();expect(()=>assertVp9SuperframePassthrough(existing)).not.toThrow();
    expect(()=>assertVp9SuperframePassthrough(hidden)).toThrow(/invisible/);
    const superframe=cat(hidden,inter,[0xc1,hidden.length,inter.length,0xc1]);
    expect(()=>assertVp9SuperframePassthrough(superframe)).not.toThrow();
  });
  it('resolves the webm muxer by name and extension and parses its options like av_opt_set',()=>{
    expect(webmOutputFormat('webm','/a.mkv')).toBe(true);expect(webmOutputFormat(null,'/a.WEBM')).toBe(true);expect(webmOutputFormat('matroska','/a.webm')).toBe(false);
    expect(webmOutputRequested(parseArgv(['-i','/a','/b.webm']))).toBe(true);expect(matroskaOutputRequested(parseArgv(['-i','/a','/b.webm']))).toBe(false);
    expect(matroskaOutputRequested(parseArgv(['-i','/a','/b.mkv']))).toBe(true);
    expect(()=>matroskaOutputFormat(null,'/b.webm')).toThrow(/WebM output of this route/);
    const diagnostics:string[]=[];const context={reportDiagnostic:(entry:{message:string})=>diagnostics.push(entry.message)} as unknown as BackendContext;
    expect(parseWebmMuxerOptions([{name:'-cluster_size_limit',value:'100'},{name:'-cluster_time_limit',value:'0'},{name:'-live',value:'OFF'},{name:'-dash',value:'0'}],context)).toEqual({clusterSizeLimit:100,clusterTimeLimit:0n});
    expect(parseWebmMuxerOptions([],context)).toEqual({clusterSizeLimit:-1,clusterTimeLimit:-1n});
    expect(()=>parseWebmMuxerOptions([{name:'-cluster_size_limit',value:'-5'}],context)).toThrow(/Result too large/);
    expect(diagnostics).toEqual(["Value -5.000000 for parameter 'cluster_size_limit' out of range [-1 - 2.14748e+09]",'Error setting option cluster_size_limit to value -5.']);
    expect(()=>parseWebmMuxerOptions([{name:'-live',value:'1'}],context)).toThrow(/-live 1/);
    expect(()=>parseWebmMuxerOptions([{name:'-dash',value:'yes'}],context)).toThrow(/-dash 1/);
    expect(()=>parseWebmMuxerOptions([{name:'-live',value:'auto'}],context)).toThrow(/Unsupported -live/);
    expect(()=>parseWebmMuxerOptions([{name:'-cluster_time_limit',value:'1k'}],context)).toThrow(/decimal integers/);
  });
});

function memory(files:Record<string,Uint8Array>){
  const written=new Map<string,Uint8Array>();let opens=0;
  const filesystem:VirtualFileSystem={
    async openRead(path){const bytes=files[path];if(!bytes)throw new Error('missing '+path);return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+Math.min(length,777));}};},
    async openWrite(path){opens++;const parts:Uint8Array[]=[];const handle:WriteHandle={async write(chunk){parts.push(chunk.slice());},async commit(){written.set(path,Buffer.concat(parts));},async abort(){}};return handle;},
  };
  return {filesystem,written,opens:()=>opens};
}
const budget={maxResidentBytes:16*1024*1024,maxBufferBytes:65536,maxPendingPackets:64,maxCpuTimeMs:60000};
const fixture=(path:string)=>new Uint8Array(readFileSync(path));

describe('backend routes over the committed Native recordings',()=>{
  it('writes the recorded Native WebM files for the Ogg, subtitle and Matroska routes',async()=>{
    const cases:[string,string,string[],string][]=[
      ['tests/fixtures/ogg','opus-short.opus',['-c','copy','-bitexact'],'opus-short.webm'],['tests/fixtures/ogg','vorbis-short.oga',['-c','copy','-fflags','+bitexact'],'vorbis-short.webm'],
      ['tests/fixtures/subtitles','styled.vtt',['-c','copy','-bitexact'],'styled-copy.webm'],['tests/fixtures/subtitles','styled.srt',['-bitexact'],'styled-srt.webm'],
      ['tests/fixtures/webm','vp9.webm',['-c','copy','-bitexact'],'vp9.webm'],['tests/fixtures/webm','vp8-sar.webm',['-c','copy','-bitexact'],'vp8-sar.webm'],['tests/fixtures/webm','opus-trim.webm',['-c','copy','-bitexact'],'opus-trim.webm'],
    ];
    for(const [dir,name,options,expected] of cases){
      const io=memory({['/'+name]:fixture(join(dir,name))});
      const result=await new FFmpeg({filesystem:io.filesystem,backend:createMediaBackend(),budget}).exec(['-i','/'+name,...options,'/out.webm']);
      expect(result.exitCode,`${name} ${JSON.stringify(result.diagnostics)}`).toBe(0);
      expect(Buffer.from(io.written.get('/out.webm')!).equals(Buffer.from(fixture(join('tests/fixtures/webm/native',expected)))),name).toBe(true);
    }
  });
  it('fails like Native for codecs outside WebM and refuses unported requests without opening the output',async()=>{
    const io=memory({'/s.srt':fixture('tests/fixtures/subtitles/styled.srt'),'/a.opus':fixture('tests/fixtures/ogg/opus-short.opus'),'/v.webm':fixture('tests/fixtures/webm/vp9-opus.webm')});
    const ffmpeg=new FFmpeg({filesystem:io.filesystem,backend:createMediaBackend(),budget});
    const failed=await ffmpeg.exec(['-i','/s.srt','-c','copy','-bitexact','/o.webm']);
    expect(failed.exitCode).toBe(234);expect(failed.diagnostics.map(entry=>entry.message).slice(-2)).toEqual([WEBM_CODEC_ERROR,'Could not write header (incorrect codec parameters ?): Invalid argument']);
    for(const args of [['-i','/a.opus','-c','copy','/o.webm'],['-i','/a.opus','-c','copy','-bitexact','-live','1','/o.webm'],['-i','/v.webm','-c','copy','-bitexact','-dash','true','/o.webm'],['-i','/v.webm','-bitexact','/o.webm'],['-i','/a.opus','-c','copy','-bitexact','-cluster_time_limit','10','/o.ogg']]){
      const result=await ffmpeg.exec(args);expect(result.exitCode,args.join(' ')).toBe(1);
    }
    expect(io.opens()).toBe(0);
  });
  it('cancels a WebM stream copy without committing output',async()=>{
    const io=memory({'/v.webm':fixture('tests/fixtures/webm/vp9-opus.webm')});const controller=new AbortController();controller.abort();
    const result=await new FFmpeg({filesystem:io.filesystem,backend:createMediaBackend(),budget}).exec(['-i','/v.webm','-c','copy','-bitexact','/o.webm'],{signal:controller.signal});
    expect(result.exitCode).not.toBe(0);expect(io.written.size).toBe(0);
  });
});

describe('per-stream codec options (opt_match_per_stream)',()=>{
  // Naive restatement: expand every option to its (type, ordinal, index) constraint and keep the last that holds.
  const naive=(pairs:readonly (readonly [string,string])[],kind:'video'|'audio'|'subtitle',ordinal:number,index:number):string|null=>{
    const type={video:'v',audio:'a',subtitle:'s'}[kind];let result:string|null=null;
    for(const [name,value] of pairs){
      const alias:Record<string,string>={'-vcodec':'v','-acodec':'a','-scodec':'s'};
      let spec:string|undefined=alias[name];
      if(spec===undefined){if(name==='-c'||name==='-codec')spec='';else if(name.startsWith('-c:'))spec=name.slice(3);else if(name.startsWith('-codec:'))spec=name.slice(7);else continue;}
      const parts=spec===''?[]:spec.split(':');
      let holds:boolean;
      if(parts.length===0)holds=true;
      else if(/^\d+$/.test(parts[0]!))holds=parts.length===1&&Number(parts[0])===index;
      else holds=parts[0]===type&&(parts.length===1||Number(parts[1])===ordinal);
      if(holds)result=value;
    }
    return result;
  };
  const names=['-c','-codec','-c:v','-c:a','-c:s','-c:v:0','-c:a:0','-c:a:1','-c:0','-c:1','-codec:a','-vcodec','-acodec','-scodec','-b:v'];
  it('picks the last option whose specifier names the output stream, null when none does',()=>{
    let seed=12345;const rand=(n:number)=>{seed=(seed*1103515245+12345)%2147483648;return seed%n;};
    for(let trial=0;trial<3000;trial++){
      const pairs=Array.from({length:rand(4)},(_,i)=>[names[rand(names.length)]!,`x${i}`] as const);
      const options=pairs.map(([name,value])=>({name,value}));
      for(const kind of ['video','audio','subtitle'] as const)for(const ordinal of [0,1])for(const index of [0,1,2])
        expect(outputStreamCodec(options,kind,ordinal,index),JSON.stringify(pairs)).toBe(naive(pairs,kind,ordinal,index));
    }
    expect(outputStreamCodec([{name:'-c:v',value:'copy'}],'audio',0,1)).toBeNull();
    expect(outputStreamCodec([{name:'-c',value:'copy'},{name:'-c:a',value:'vorbis'}],'audio',0,1)).toBe('vorbis');
    expect(outputStreamCodec([{name:'-c:a',value:'vorbis'},{name:'-c',value:'copy'}],'audio',0,1)).toBe('copy');
  });
});
