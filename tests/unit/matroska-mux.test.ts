import {expect,it} from 'vitest';
import type {WriteHandle} from '@edge-ffmpeg/core';
import {containerFormat,createMatroskaClock,matroskaDurationString,muxMatroska,outputContainerFor,regroupPcmPackets,supportsMatroskaPcm,validateMatroskaTags} from '@edge-ffmpeg/containers';
import type {MatroskaPacket,MatroskaTrack} from '@edge-ffmpeg/containers';
import {matroskaH264Parameters} from '../../packages/avformat/src/matroska-mp4.js';
import {matroskaOutputFormat,matroskaOutputRequested} from '../../packages/avformat/src/matroska-output.js';

function sink(){const parts:Uint8Array[]=[];let committed=false,aborted:unknown=null;const handle:WriteHandle={async write(chunk){parts.push(chunk.slice());},async commit(){committed=true;},async abort(reason){aborted=reason??'aborted';}};
 return {handle,get bytes(){return Buffer.concat(parts);},get committed(){return committed;},get aborted(){return aborted;},writes:parts};}
async function* from(packets:readonly MatroskaPacket[]){for(const packet of packets)yield packet;}
async function mux(tracks:readonly MatroskaTrack[],packets:readonly MatroskaPacket[],globalTags:readonly (readonly [string,string])[]=[]){const out=sink();await muxMatroska(out.handle,tracks,from(packets),{globalTags,maxOutputBytes:64*1024*1024,maxWriteBytes:1000});expect(out.committed).toBe(true);return out.bytes;}

// ---- Independent naive restatement of the matroskaenc.c layout for one track (bitexact, seekable, CRC32 on). ----
const cat=(...parts:(Uint8Array|number[])[])=>Buffer.concat(parts.map(part=>Buffer.from(part)));
const idBytes=(id:number)=>{const out:number[]=[];for(let v=id;v>0;v=Math.floor(v/256))out.unshift(v%256);return out;};
/** EBML size on exactly n bytes (marker bit 1 << 7n). */
const vint=(value:number,n:number)=>{const out:number[]=[];let v=BigInt(value)|(1n<<BigInt(7*n));for(let i=0;i<n;i++){out.unshift(Number(v&255n));v>>=8n;}return out;};
/** Smallest n with value < 2^(7n) - 1 (all ones is reserved). */
const minimal=(value:number)=>{let n=1;while(value>=2**(7*n)-1)n++;return n;};
const el=(id:number,payload:Uint8Array|number[],n?:number)=>cat(idBytes(id),vint(payload.length,n??minimal(payload.length)),payload);
const num=(value:number|bigint)=>{let v=BigInt(value);const out:number[]=[];do{out.unshift(Number(v&255n));v>>=8n;}while(v>0n);return out;};
const u=(id:number,value:number|bigint)=>el(id,num(value));
const str=(id:number,value:string)=>el(id,Buffer.from(value,'latin1'));
const f64=(id:number,value:number)=>{const b=Buffer.alloc(8);b.writeDoubleBE(value);return el(id,b);};
const uid=(id:number,value:number)=>{const b=Buffer.alloc(8);b.writeBigUInt64BE(BigInt(value));return el(id,b);};
const voidEl=(size:number)=>size<10?cat([0xEC],vint(size-2,1),Buffer.alloc(size-2)):cat([0xEC],vint(size-9,8),Buffer.alloc(size-9));
/** Bitwise reflected CRC-32 (0xEDB88320), independent of the muxer's table. */
const crc=(data:Uint8Array)=>{let c=0xFFFFFFFF;for(const byte of data){c^=byte;for(let k=0;k<8;k++)c=c&1?(c>>>1)^0xEDB88320:c>>>1;}c=(c^0xFFFFFFFF)>>>0;return [c&255,(c>>>8)&255,(c>>>16)&255,c>>>24];};
const withCrc=(id:number,content:Uint8Array)=>el(id,cat([0xBF,0x84],crc(content),content),minimal(content.length+6));
interface NaiveTrack {type:'audio'|'video';codecId:string;defaultMs?:[number,number];audio?:[number,number,number];video?:[number,number];tags:[string,string][]}
function naive(track:NaiveTrack,packets:readonly {pts:number;duration:number;key:boolean;size:number}[]):Buffer{
 const header=el(0x1A45DFA3,cat(u(0x4286,1),u(0x42F7,1),u(0x42F2,4),u(0x42F3,8),str(0x4282,'matroska'),u(0x4287,4),u(0x4285,2)));
 const segmentStart=header.length+12;
 // Tracks
 let entry=cat(u(0xD7,1),uid(0x73C5,1),u(0x9C,0),str(0x22B59C,'und'),u(0x88,0),str(0x86,track.codecId),u(0x83,track.type==='video'?1:2));
 let low=0,high=0;
 if(track.defaultMs){const [n,d]=track.defaultMs;entry=cat(entry,u(0x23E383,Math.floor(1e9*n/d)));low=Math.floor(1000*n/d);high=low+(1000*n%d?1:0);}
 if(track.video)entry=cat(entry,el(0xE0,cat(u(0xB0,track.video[0]),u(0xBA,track.video[1]),u(0x9A,2),u(0x54B2,4))),u(0x55EE,0),voidEl(11));
 else entry=cat(entry,el(0xE1,cat(u(0x9F,track.audio![0]),f64(0xB5,track.audio![1]),u(0x6264,track.audio![2])),1),u(0x55EE,0));
 const tracks=withCrc(0x1654AE6B,el(0xAE,entry,8));
 // Clusters, simulated with the one-packet audio delay and the 5000 ms / 5 MiB / 4 KiB-video-keyframe rules.
 const clusters:{pts:number;blocks:Buffer[];cue:number|null;cues:[number,number][]}[]=[];let open:(typeof clusters)[number]|null=null;
 const size=()=>6+u(0xE7,open!.pts).length+open!.blocks.reduce((s,b)=>s+b.length,0);
 let lastTs=0;
 const sint=(value:number)=>{let bytes=1;while(!(value>=-(2**(8*bytes-1))&&value<2**(8*bytes-1)))bytes++;const out:number[]=[];let v=BigInt.asUintN(8*bytes,BigInt(value));for(let i=0;i<bytes;i++){out.unshift(Number(v&255n));v>>=8n;}return out;};
 const add=(p:{pts:number;duration:number;key:boolean;size:number},index:number)=>{
  if(open&&(p.pts-open.pts>32767||p.pts-open.pts< -32768))open=null;
  if(!open){open={pts:Math.max(0,p.pts),blocks:[],cue:null,cues:[]};clusters.push(open);}
  const payload=cat(vint(1,1),[(p.pts-open.pts)>>8&255,(p.pts-open.pts)&255],[0],Buffer.alloc(p.size,index&255));
  const relative=size();
  if(p.duration>0&&high>0&&p.duration!==high&&p.duration!==low){const block=el(0xA1,payload);open.blocks.push(el(0xA0,cat(block,u(0x9B,p.duration),...(p.key?[]:[el(0xFB,sint(lastTs-p.pts))]))));}
  else{payload[3]=p.key?0x80:0;open.blocks.push(el(0xA3,payload));}
  if(p.key&&(track.type==='video'||open.cue===null)){open.cue=p.pts;open.cues.push([p.pts,relative]);}
  lastTs=p.pts;
 };
 let pending:[typeof packets[number],number]|null=null,duration=0;
 packets.forEach((p,index)=>{
  if(open&&(size()>5*1024*1024||p.pts-open.pts>5000||track.type==='video'&&p.key&&size()>4096))open=null;
  if(pending){add(...pending);pending=null;}
  if(track.type==='audio')pending=[p,index];else add(p,index);
  duration=Math.max(duration,p.pts+p.duration);
 });
 const last=pending as [typeof packets[number],number]|null;if(last)add(last[0],last[1]);
 // Header layout: SeekHead reserve 161, then Info (Duration void 11), Tracks, Tags with a 36-byte DURATION reserve.
 const info=withCrc(0x1549A966,cat(u(0x2AD7B1,1000000),str(0x4D80,'Lavf'),str(0x5741,'Lavf'),f64(0x4489,duration)));
 const seconds=duration*0.001,text=`${String(Math.trunc(Math.trunc(seconds)/3600)).padStart(2,'0')}:${String(Math.trunc(Math.trunc(seconds)/60)%60).padStart(2,'0')}:${(seconds%60).toFixed(9).padStart(12,'0')}`;
 const simple=(name:string,value:Uint8Array|string)=>el(0x67C8,cat(el(0x45A3,Buffer.from(name)),el(0x4487,typeof value==='string'?Buffer.from(value):value)));
 const tagValue=Buffer.alloc(19);tagValue.write(text,'latin1');
 const tags=withCrc(0x1254C367,el(0x7373,cat(el(0x63C0,uid(0x63C5,1)),...track.tags.map(([k,v])=>simple(k,v)),simple('DURATION',tagValue))));
 const infoPos=segmentStart+161,tracksPos=infoPos+info.length,tagsPos=tracksPos+tracks.length;let position=tagsPos+tags.length;
 const clusterBytes:Buffer[]=[],cuePoints:[number,number,number][]=[];
 for(const cluster of clusters){const body=cat(u(0xE7,cluster.pts),...cluster.blocks);for(const [pts,relative] of cluster.cues)cuePoints.push([pts,position-segmentStart,relative]);const bytes=withCrc(0x1F43B675,body);clusterBytes.push(bytes);position+=bytes.length;}
 cuePoints.sort((a,b)=>a[0]-b[0]);
 const cues=cuePoints.length?withCrc(0x1C53BB6B,cat(...cuePoints.map(([pts,cluster,relative])=>el(0xBB,cat(u(0xB3,pts),el(0xB7,cat(u(0xF7,1),u(0xF1,cluster),u(0xF0,relative)),1)))))):Buffer.alloc(0);
 const cuesPos=position,end=position+cues.length;
 const seek=(id:number,pos:number)=>el(0x4DBB,cat(el(0x53AB,idBytes(id)),u(0x53AC,pos-segmentStart)),1);
 const seekHead=withCrc(0x114D9B74,cat(seek(0x1549A966,infoPos),seek(0x1654AE6B,tracksPos),seek(0x1254C367,tagsPos),...(cues.length?[seek(0x1C53BB6B,cuesPos)]:[])));
 return cat(header,idBytes(0x18538067),vint(end-segmentStart,8),seekHead,voidEl(161-seekHead.length),info,tracks,tags,...clusterBytes,cues);
}

const audioTrack=(bitDepth=16):MatroskaTrack=>({type:'audio',codecId:'A_PCM/INT/LIT',codecPrivate:new Uint8Array(0),language:'und',isDefault:false,defaultDuration:null,audio:{channels:2,sampleRate:44100,bitDepth},tags:[['encoder','Lavc pcm_s16le']]});
const videoTrack=(fps:[number,number]|null=[25,1]):MatroskaTrack=>({type:'video',codecId:'V_UNCOMPRESSED',codecPrivate:new Uint8Array(0),language:'und',isDefault:false,defaultDuration:fps?{num:BigInt(fps[1]),den:BigInt(fps[0])}:null,video:{width:16,height:8,fieldOrder:'progressive',colour:{}},tags:[['encoder','Lavc rawvideo']]});
const packet=(pts:number,duration:number,key:boolean,size:number,index:number):MatroskaPacket=>({track:0,pts:BigInt(pts),dts:BigInt(pts),duration:BigInt(duration),keyframe:key,data:new Uint8Array(size).fill(index&255)});

it('matches the naive layout restatement for audio clusters split by time with the one-packet audio delay',async()=>{
 const spec=Array.from({length:700},(_,i)=>({pts:i*23,duration:23,key:true,size:64+(i%5)}));
 const actual=await mux([audioTrack()],spec.map((p,i)=>packet(p.pts,p.duration,p.key,p.size,i)));
 expect(actual).toEqual(naive({type:'audio',codecId:'A_PCM/INT/LIT',audio:[2,44100,16],tags:[['ENCODER','Lavc pcm_s16le']]},spec));
});
it('matches the naive restatement for video keyframe clusters, BlockGroup durations and int16 cluster overflow',async()=>{
 // 30000/1001: default durations 33/34 ms; 35 ms forces a BlockDuration BlockGroup, non-keyframes a ReferenceBlock.
 const spec=Array.from({length:240},(_,i)=>({pts:Math.round(i*33.3667),duration:i%17===5?35:i%2?33:34,key:i%6===0,size:300+(i%7)*20}));
 const actual=await mux([videoTrack([30000,1001])],spec.map((p,i)=>packet(p.pts,p.duration,p.key,p.size,i)));
 expect(actual).toEqual(naive({type:'video',codecId:'V_UNCOMPRESSED',defaultMs:[1001,30000],video:[16,8],tags:[['ENCODER','Lavc rawvideo']]},spec));
 const gap=[{pts:0,duration:40,key:false,size:10},{pts:40000,duration:40,key:false,size:10},{pts:40040,duration:40,key:true,size:10}];
 expect(await mux([videoTrack()],gap.map((p,i)=>packet(p.pts,p.duration,p.key,p.size,i)))).toEqual(naive({type:'video',codecId:'V_UNCOMPRESSED',defaultMs:[1,25],video:[16,8],tags:[['ENCODER','Lavc rawvideo']]},gap));
});

it('restates mux_fixup_ts, the audio copy clock and avoid_negative_ts independently',async()=>{
 const clock=createMatroskaClock(2),tb={num:1n,den:90000n},k=(pts:bigint,dts:bigint,track=0)=>clock.packet(track,{pts,dts,duration:3003n,timeBase:tb,keyframe:true,data:new Uint8Array(1)},'video',false);
 expect(k(0n,0n)).toMatchObject({pts:0n,dts:0n,duration:33n});
 // DTS > PTS: both become the median of pts, dts and last + 1.
 expect(k(900n,9000n)).toMatchObject({pts:10n,dts:10n});
 // Non-monotonic DTS (AVFMT_TS_NONSTRICT keeps equal): raised to the last DTS, PTS not below it.
 expect(k(450n,450n)).toMatchObject({pts:10n,dts:10n});
 expect(k(8999n,8999n)).toMatchObject({pts:100n,dts:100n});
 expect(k(0n,0n,1)).toMatchObject({pts:0n,dts:0n});
 const audio=createMatroskaClock(1).packet(0,{pts:999n,dts:22051n,duration:1024n,timeBase:{num:1n,den:44100n},keyframe:true,data:new Uint8Array(1)},'audio',true);
 expect(audio).toMatchObject({pts:500n,dts:500n,duration:23n});
 expect(()=>createMatroskaClock(1).packet(0,{pts:null,dts:0n,duration:null,timeBase:tb,keyframe:true,data:new Uint8Array(0)},'video',false)).toThrow(/unknown timestamp/);
 expect(()=>createMatroskaClock(1).packet(0,{pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:10n},keyframe:true,data:new Uint8Array(0)},'audio',true)).toThrow(/coarser/);
 // The first written packet fixes a non-negative shift for the whole file.
 const shifted=await mux([videoTrack()],[packet(-80,40,true,10,0),packet(-40,40,false,10,1)]);
 expect(shifted).toEqual(naive({type:'video',codecId:'V_UNCOMPRESSED',defaultMs:[1,25],video:[16,8],tags:[['ENCODER','Lavc rawvideo']]},[{pts:0,duration:40,key:true,size:10},{pts:40,duration:40,key:false,size:10}]));
});

it('formats DURATION tags, converts and filters metadata names and writes titles, languages and colour like native',async()=>{
 expect(matroskaDurationString(0n)).toBe('00:00:00.000000000');
 expect(matroskaDurationString(500n)).toBe('00:00:00.500000000');
 expect(matroskaDurationString(3723456n)).toBe('01:02:03.456000000');
 expect(matroskaDurationString(360000000n)).toBe('100:00:00.000000000');
 const track:MatroskaTrack={...videoTrack(),language:'jpn',isDefault:true,tags:[['title','T'],['language','fre'],['performer','P'],['track','3'],['handler name','H'],['creation_time','x']],video:{width:1918,height:1078,fieldOrder:'progressive',colour:{range:1,primaries:1,transfer:1,matrix:0,chromaLocation:3},sampleAspectRatio:{num:4n,den:3n}}};
 const bytes=await mux([track],[packet(0,40,true,4,0)],[['title','Movie'],['major_brand','isom'],['encoding_tool','x'],['duration','1']]);
 const has=(hex:string)=>expect(bytes.includes(Buffer.from(hex,'hex')),hex).toBe(true),text=bytes.toString('latin1');
 has('7ba9854d6f766965');has('536e8154');has('22b59c836a706e');
 expect(text).toContain('LEAD_PERFORMER');expect(text).toContain('PART_NUMBER');expect(text).toContain('HANDLER_NAME');expect(text).toContain('MAJOR_BRAND');
 expect(text).not.toContain('CREATION_TIME');expect(text).not.toContain('ENCODING_TOOL');expect(text).not.toContain('LANGUAGE');expect(text).not.toContain('TITLE');
 // A default track writes no FlagDefault: CodecID follows Language directly.
 has('22b59c836a706e86');
 // Colour order trc, matrix, primaries, range, siting; TOPLEFT -> horizontal 1 vertical 1; DAR 1918*4:1078*3 reduced to 548:231.
 has('55b0'+'98'+'55ba8101'+'55b18100'+'55bb8101'+'55b98101'+'55b78101'+'55b88101');
 has('54b082'+'0224'+'54ba81'+'e7'+'54b28103');
 for(const bad of [[['a-b','x']],[['x','\u0000']],[['A','1'],['a','2']],[['é','1']]] as [string,string][][])expect(()=>validateMatroskaTags(bad,'stream')).toThrow();
});

it('refuses invalid tracks, packets, budgets and cancellation, aborting the output',async()=>{
 const check=async(tracks:readonly MatroskaTrack[],packets:readonly MatroskaPacket[],options:{maxOutputBytes?:number;signal?:AbortSignal;globalTags?:[string,string][]}={},message:RegExp)=>{
  const out=sink();await expect(muxMatroska(out.handle,tracks,from(packets),{globalTags:options.globalTags??[],maxOutputBytes:options.maxOutputBytes??1<<20,maxWriteBytes:64,...(options.signal?{signal:options.signal}:{})})).rejects.toThrow(message);
  expect(out.committed).toBe(false);expect(out.aborted).not.toBe(null);expect(out.writes.length).toBe(0);
 };
 await check([],[],{},/between 1 and 64/);
 await check([{...audioTrack(),codecId:'a_pcm'}],[],{},/codec id/);
 await check([{...videoTrack(),video:{width:0,height:8,fieldOrder:'progressive',colour:{}}}],[],{},/video parameters/);
 await check([audioTrack()],[{...packet(0,1,true,1,0),track:3}],{},/Invalid Matroska packet/);
 await check([audioTrack()],Array.from({length:200},(_,i)=>packet(i,1,true,4096,i)),{maxOutputBytes:65536},/resident-byte budget/);
 await check([audioTrack()],[],{globalTags:[['creation_time','2020']]},/DateUTC/);
 await check([videoTrack(),videoTrack()],[packet(-1,1,true,1,0)],{},/Negative multi-track/);
 const controller=new AbortController();controller.abort(new Error('stop'));
 await check([audioTrack()],[packet(0,1,true,1,0)],{signal:controller.signal},/stop/);
});

it('registers matroska as a PCM-backend muxer and routes only matroska outputs',async()=>{
 const format=containerFormat('matroska')!;expect(format.mux?.label).toBe('Matroska');expect(format.demux).toBeUndefined();
 expect(outputContainerFor('/A.MKV')?.name).toBe('matroska');expect(outputContainerFor('/a.mka')).toBeUndefined();
 expect(['pcm_s16le','pcm_s24le','pcm_s32le','pcm_f32le'].every(codec=>supportsMatroskaPcm(codec as 'pcm_s16le'))).toBe(true);
 expect(['pcm_u8','pcm_s16be','pcm_f64le','pcm_alaw'].some(codec=>supportsMatroskaPcm(codec as 'pcm_u8'))).toBe(false);
 expect(format.mux?.requiresCodec).toMatch(/explicit PCM audio codec/);
 expect(()=>format.mux!.validate!({codec:'pcm_s16le',channels:2,sampleRate:8000,channelMask:null,layoutMask:null,channelLayout:'stereo',samples:1n,bitexact:false,options:[]})).toThrow(/bitexact/);
 expect(matroskaOutputFormat(null,'/x.mkv')).toBe(true);expect(matroskaOutputFormat('matroska','/x.bin')).toBe(true);expect(matroskaOutputFormat(null,'/x.mp4')).toBe(false);
 expect(()=>matroskaOutputFormat('webm','/x.mkv')).toThrow(/WebM/);expect(()=>matroskaOutputFormat(null,'/x.webm')).toThrow(/WebM/);
 expect(matroskaOutputRequested({outputs:[{url:'/a.mkv',options:[]},{url:'/b.mkv',options:[]}]})).toBe(false);
 // Regrouping rebuilds native packet boundaries from arbitrary contiguous chunks.
 async function* chunks(){for(const [pts,n] of [[0,3],[3,7],[10,2]] as const)yield {streamIndex:0,data:new Uint8Array(n*4).fill(pts),pts:BigInt(pts),dts:BigInt(pts),duration:BigInt(n),timeBase:{num:1n,den:8000n},flags:1};}
 const regrouped=[];for await(const item of regroupPcmPackets(chunks(),{blockAlign:4,samplesPerPacket:5n,firstPacketSamples:2n,sampleCount:12n,startPts:100n},8000))regrouped.push([item.pts,item.duration,item.data.length]);
 expect(regrouped).toEqual([[100n,2n,8],[102n,5n,20],[107n,5n,20]]);
});

it('derives copied H.264 codec parameters from the avcC SPS VUI as the native decoder exports them',()=>{
 // Baseline 16x16 SPS without VUI, then with VUI: full range, BT.709 colour description and chroma_loc_info type 2.
 const bits=(fields:[number,number][])=>{let s='';for(const [value,width] of fields)s+=value.toString(2).padStart(width,'0');s+='1';while(s.length%8)s+='0';const out=[];for(let i=0;i<s.length;i+=8)out.push(parseInt(s.slice(i,i+8),2));return out;};
 const ue=(value:number):[number,number]=>{const code=value+1,len=code.toString(2).length;return [code,2*len-1];};
 const base:[number,number][]=[[66,8],[0,8],[30,8],ue(0),ue(0),ue(0),ue(0),ue(1),[0,1],ue(0),ue(0),[1,1],[0,1],[0,1]];
 const avcc=(sps:number[])=>Uint8Array.from([1,66,0,30,0xff,0xe1,0,sps.length+1,0x67,...sps,1,0,4,0x68,0xce,0x3c,0x80]);
 const plain=matroskaH264Parameters(avcc(bits([...base,[0,1]])),1<<20);
 expect(plain).toEqual({width:16,height:16,colour:{}});
 const vui=matroskaH264Parameters(avcc(bits([...base,[1,1],[1,1],[1,8],[0,1],[1,1],[5,3],[1,1],[1,1],[1,8],[1,8],[1,8],[1,1],ue(2),ue(2),[0,1],[0,1],[0,1],[0,1],[0,1]])),1<<20);
 expect(vui).toEqual({width:16,height:16,colour:{range:2,primaries:1,transfer:1,matrix:1,chromaLocation:3},sampleAspectRatio:{num:1n,den:1n}});
 expect(()=>matroskaH264Parameters(Uint8Array.from([0,0,0,1,0x67,1,2]),1<<20)).toThrow(/avcC/);
});
