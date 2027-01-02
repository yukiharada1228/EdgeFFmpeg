import {it,expect} from 'vitest';
import {buildMovVariant,muxMovVariant,checkMovVariantCodecs,describeMovVariantStreams,inspectMovVariantSource,MovVariantRefusal,MOV_LIBAVFORMAT_IDENT} from '@edge-ffmpeg/containers';
import type {Mp4MuxTrack,Mp4TrackInfo,MovVariantMode,MovWriterMode,MovVariantStream,MovVariantSource} from '@edge-ffmpeg/containers';

// Independent restatement of the pinned libavformat/movenc.c rules the MOV-family writer ports:
// ftyp brand table, free/wide + mdat (32/64-bit) header, build_chunks' 1 MiB merge, stsz/stco/co64
// selection, calculate_mpeg4_bit_rates, MOV Pascal vs ISO C handler names, per-mode udta and PSP boxes.
const ascii=(s:string)=>Array.from(s,c=>c.charCodeAt(0));
const be32=(n:number|bigint)=>{const v=BigInt.asUintN(32,BigInt(n));return [Number(v>>24n),Number((v>>16n)&255n),Number((v>>8n)&255n),Number(v&255n)];};
function info(type:'video'|'audio',over:Partial<Mp4TrackInfo>={}):Mp4TrackInfo{return {index:0,id:1,type,codecTag:type==='video'?'mp4v':'mp4a',width:type==='video'?32:0,height:type==='video'?16:0,timeBase:{num:1n,den:type==='video'?12800n:44100n},duration:0n,sampleCount:0n,sampleEntry:new Uint8Array([0,0,0,8,0,0,0,0]),...over};}
/** Contiguous samples starting at the MP4 plan origin 44 (interleaving given by `order`). */
function plan(tracks:{type:'video'|'audio';sizes:number[];duration:number}[],order?:number[]):Mp4MuxTrack[]{
 const sequence=order??tracks.flatMap((t,i)=>t.sizes.map(()=>i)),cursor=tracks.map(()=>0),positions=tracks.map(()=>[] as bigint[]);let position=44n;
 for(const track of sequence){positions[track]!.push(position);position+=BigInt(tracks[track]!.sizes[cursor[track]!++]!);}
 return tracks.map((t,i)=>({info:info(t.type,{index:i,id:i+1,duration:BigInt(t.sizes.length*t.duration)}),samples:t.sizes.map((size,k)=>({size,position:positions[i]![k]!,pts:BigInt(k*t.duration),dts:BigInt(k*t.duration),duration:t.duration,flags:1}))}));
}
const video=(over:Partial<MovVariantStream>={}):MovVariantStream=>({codec:'mpeg4',tag:'mp4v',extradata:new Uint8Array([0,0,1,0xb0,1]),bitRate:0n,width:32,height:16,compressorName:new Uint8Array(ascii('Lavc mpeg4')),...over});
const audio=(over:Partial<MovVariantStream>={}):MovVariantStream=>({codec:'aac',tag:'mp4a',extradata:new Uint8Array([0x12,0x08]),bitRate:0n,width:0,height:0,compressorName:new Uint8Array(0),channels:1,sampleRate:44100,frameSize:1024,...over});
interface Box {type:string;start:number;body:Uint8Array;children:Box[]}
const CONTAINERS=new Set(['moov','trak','mdia','minf','stbl','edts','dinf','udta','wave']);
function parse(data:Uint8Array,start=0,end=data.length,base=0):Box[]{const view=new DataView(data.buffer,data.byteOffset,data.byteLength),out:Box[]=[];for(let at=start;at<end;){const size=view.getUint32(at),type=String.fromCharCode(...data.subarray(at+4,at+8)),body=data.subarray(at+8,at+size);out.push({type,start:base+at,body,children:CONTAINERS.has(type)?parse(data,at+8,at+size,base):type==='stsd'?parse(data,at+16,at+size,base):type==='meta'?parse(data,at+12,at+size,base):[]});at+=size;}return out;}
const find=(boxes:Box[],path:string):Box[]=>{const [head,...rest]=path.split('/');const hits=boxes.filter(b=>b.type===head);return rest.length?hits.flatMap(b=>find(b.children,rest.join('/'))):hits;};
const words=(body:Uint8Array)=>{const v=new DataView(body.buffer,body.byteOffset,body.byteLength),out:number[]=[];for(let i=0;i+4<=body.length;i+=4)out.push(v.getUint32(i));return out;};
const layout=(tracks:Mp4MuxTrack[],streams:MovVariantStream[],mode:MovVariantMode,bitexact=true)=>buildMovVariant(tracks,streams,{mode,bitexact,maxMetadataBytes:1<<20});

it('writes the movenc.c ftyp brand table, placeholder atom and 32-bit mdat size per mode',()=>{
 const brands:Record<MovVariantMode,(v:boolean,h:boolean)=>[string,number,string[]]>={
  mov:()=>['qt  ',0x200,['qt  ']],
  ipod:v=>[v?'M4V ':'M4A ',0x200,[v?'M4V ':'M4A ','isom','iso2']],
  '3gp':(_,h)=>[h?'3gp6':'3gp4',h?0x100:0x200,[h?'3gp6':'3gp4','isom','iso2']],
  '3g2':(_,h)=>[h?'3g2b':'3g2a',h?0x20000:0x10000,[h?'3g2b':'3g2a','isom','iso2']],
  psp:()=>['MSNV',0x200,['MSNV','isom','iso2']],
 };
 for(const mode of ['mov','ipod','3gp','3g2'] as const)for(const [hasVideo,hasH264] of [[false,false],[true,false],[true,true]] as const){
  const tracks=hasVideo?plan([{type:'video',sizes:[5,6],duration:512}]):plan([{type:'audio',sizes:[5,6],duration:1024}]),streams=[hasVideo?video(hasH264?{codec:'h264',tag:'avc1',extradata:new Uint8Array([1,0x4d,0,0x0a,0xff,0xe0,0])}:{}):audio()];
  const [major,minor,compatible]=brands[mode](hasVideo,hasH264),brandsList=[...compatible,...(mode!=='mov'&&hasH264?['avc1']:[])],ftyp=[...be32(16+4*brandsList.length),...ascii('ftyp'),...ascii(major),...be32(minor),...brandsList.flatMap(ascii)];
  const result=layout(tracks,streams,mode);
  expect(Array.from(result.header)).toEqual([...ftyp,...be32(8),...ascii(mode==='mov'?'wide':'free'),...be32(8+11),...ascii('mdat')]);
  expect(result.mediaBytes).toBe(11n);
 }
});

it('switches to a 64-bit mdat over the placeholder and to co64 exactly at the UINT32 limits',()=>{
 for(const [sizes,wide,co64] of [[[0xffffffff-8-3,3],false,true],[[0xffffffff-8-2,3],true,true],[[1000,2000],false,false]] as [number[],boolean,boolean][]){
  const tracks=plan([{type:'video',sizes,duration:512}]),result=layout(tracks,[video()],'3gp'),media=BigInt(sizes[0]!)+BigInt(sizes[1]!),h=result.header,view=new DataView(h.buffer,h.byteOffset,h.byteLength);
  if(wide){expect(view.getUint32(h.length-16)).toBe(1);expect(String.fromCharCode(...h.subarray(h.length-12,h.length-8))).toBe('mdat');expect(view.getBigUint64(h.length-8)).toBe(media+16n);}
  else{expect(String.fromCharCode(...h.subarray(h.length-12,h.length-8))).toBe('free');expect(view.getUint32(h.length-8)).toBe(Number(media+8n));}
  // co64_required: the last sample's absolute position (data offset = header length) above UINT32_MAX.
  const lastPosition=BigInt(h.length)+BigInt(sizes[0]!),moov=parse(result.moov);expect(find(moov,'moov/trak/mdia/minf/stbl/co64').length).toBe(co64?1:0);expect(co64).toBe(lastPosition>0xffffffffn);
 }
});

it('merges contiguous same-track samples below 1 MiB like build_chunks and writes stsc/stsz/stco',()=>{
 const naive=(positions:bigint[],sizes:number[])=>{const chunks:{first:number;count:number;offset:bigint}[]=[];let size=0n;for(let i=0;i<sizes.length;i++){const last=chunks.at(-1);if(last&&last.offset+size===positions[i]&&size+BigInt(sizes[i]!)<1048576n){last.count++;size+=BigInt(sizes[i]!);}else{chunks.push({first:i,count:1,offset:positions[i]!});size=BigInt(sizes[i]!);}}return chunks;};
 const cases:[{type:'video'|'audio';sizes:number[];duration:number}[],number[]|undefined][]=[
  [[{type:'video',sizes:[300000,300000,300000,300000,448576,1],duration:512}],undefined],
  [[{type:'video',sizes:[600000,600000,600000],duration:512}],undefined],
  [[{type:'video',sizes:[10,20,30,40],duration:512},{type:'audio',sizes:[7,7,7,7,7],duration:1024}],[0,1,1,0,0,1,0,1,1]],
 ];
 for(const [tracks,order] of cases){
  const planned=plan(tracks,order),result=layout(planned,planned.map(t=>t.info.type==='video'?video():audio()),'mov'),shift=BigInt(result.header.length)-44n,moov=parse(result.moov);
  for(const [index,track] of planned.entries()){
   const stbl=find(moov,'moov/trak/mdia/minf/stbl')[index]!,chunks=naive(track.samples.map(s=>s.position+shift),track.samples.map(s=>s.size));
   const stco=words(find(stbl.children,'stco')[0]!.body);expect(stco.slice(2)).toEqual(chunks.map(c=>Number(c.offset)));
   const stsc=words(find(stbl.children,'stsc')[0]!.body),runs:number[]=[];let previous=-1;chunks.forEach((c,i)=>{if(c.count!==previous){runs.push(i+1,c.count,1);previous=c.count;}});expect(stsc.slice(2)).toEqual(runs);
   const sizes=track.samples.map(s=>s.size),stsz=words(find(stbl.children,'stsz')[0]!.body);expect(stsz.slice(1)).toEqual(sizes.every(s=>s===sizes[0])?[sizes[0],sizes.length]:[0,sizes.length,...sizes]);
  }
 }
});

it('computes esds average/maximum bit rates and DecoderSpecificInfo like calculate_mpeg4_bit_rates',()=>{
 for(const sourceRate of [0n,1n,1000000n]){
  const tracks=plan([{type:'video',sizes:[100,200,300],duration:512}]),result=layout(tracks,[video({bitRate:sourceRate})],'ipod'),esds=find(parse(result.moov),'moov/trak/mdia/minf/stbl/stsd/mp4v')[0]!.body;
  const at=esds.indexOf(0x04,8),view=new DataView(esds.buffer,esds.byteOffset+at+5+2,11),avg=BigInt(600*8*12800)/BigInt(3*512);
  expect(esds[at+5]).toBe(0x20);expect(esds[at+6]).toBe(0x11);expect(view.getUint32(3)).toBe(Number(sourceRate>avg?sourceRate:avg));expect(view.getUint32(7)).toBe(Number(avg));
  // ES_Descriptor length 3+5+13+(5+DSI)+5+1 with four-byte expandable sizes; ES_ID is the track id.
  expect(Array.from(esds.subarray(esds.indexOf(0x03,80)))).toEqual([0x03,0x80,0x80,0x80,3+5+13+5+5+5+1,0,1,0,0x04,0x80,0x80,0x80,13+5+5,0x20,0x11,0,0,0,...be32(sourceRate>avg?sourceRate:avg),...be32(avg),0x05,0x80,0x80,0x80,5,0,0,1,0xb0,1,0x06,0x80,0x80,0x80,1,2]);
 }
});

it('writes MOV Pascal handlers with mhlr/dhlr, ISO C-string handlers elsewhere, and mode-specific sample entries',()=>{
 const tracks=plan([{type:'video',sizes:[5],duration:512},{type:'audio',sizes:[6],duration:1024}]),named=video({handlerName:new Uint8Array(ascii('Edge'))});
 const mov=parse(layout(tracks,[named,audio({channels:2})],'mov').moov),iso=parse(layout(tracks,[named,audio()],'3g2').moov);
 const hdlr=(boxes:Box[],path:string)=>Array.from(find(boxes,path)[0]!.body);
 expect(hdlr(mov,'moov/trak/mdia/hdlr')).toEqual([0,0,0,0,...ascii('mhlrvide'),...new Array(12).fill(0),4,...ascii('Edge')]);
 expect(hdlr(mov,'moov/trak/mdia/minf/hdlr')).toEqual([0,0,0,0,...ascii('dhlrurl '),...new Array(12).fill(0),11,...ascii('DataHandler')]);
 expect(hdlr(iso,'moov/trak/mdia/hdlr')).toEqual([0,0,0,0,0,0,0,0,...ascii('vide'),...new Array(12).fill(0),...ascii('Edge'),0]);
 expect(find(iso,'moov/trak/mdia/minf/hdlr')).toHaveLength(0);
 expect(Array.from(find(iso,'moov/trak/mdia/hdlr')[1]!.body.subarray(24))).toEqual([...ascii('SoundHandler'),0]);
 const movVideo=find(mov,'moov/trak/mdia/minf/stbl/stsd/mp4v')[0]!.body,isoVideo=find(iso,'moov/trak/mdia/minf/stbl/stsd/mp4v')[0]!.body;
 expect(Array.from(movVideo.subarray(12,24))).toEqual([...ascii('FFMP'),0,0,2,0,0,0,2,0]);expect(Array.from(isoVideo.subarray(12,24))).toEqual(new Array(12).fill(0));
 expect(Array.from(movVideo.subarray(42,53))).toEqual([10,...ascii('Lavc mpeg4')]);expect(isoVideo[42]).toBe(0);
 // AAC is audio_vbr: MOV SoundDescription v1 (compression id -2) + wave/frma/mp4a/esds/terminator + chan.
 const movAudio=find(mov,'moov/trak/mdia/minf/stbl/stsd/mp4a')[0]!,isoAudio=find(iso,'moov/trak/mdia/minf/stbl/stsd/mp4a')[0]!;
 expect(Array.from(movAudio.body.subarray(8,44))).toEqual([0,1,0,0,0,0,0,0,0,2,0,16,0xff,0xfe,0,0,0xac,0x44,0,0,...be32(1024),...be32(0),...be32(0),...be32(2)]);
 const sub=(entry:Box,offset:number)=>parse(entry.body.slice(offset)),movChildren=sub(movAudio,44);expect(movChildren.map(c=>c.type)).toEqual(['wave','chan']);expect(movChildren[0]!.children.map(c=>c.type)).toEqual(['frma','mp4a','esds','\0\0\0\0']);
 expect(Array.from(movChildren[1]!.body)).toEqual([0,0,0,0,...be32(0x650002),0,0,0,0,0,0,0,0]);
 expect(Array.from(isoAudio.body.subarray(8,28))).toEqual([0,0,0,0,0,0,0,0,0,1,0,16,0,0,0,0,0xac,0x44,0,0]);expect(sub(isoAudio,28).map(c=>c.type)).toEqual(['esds']);
 // Two mono AAC tracks with equal language and tag: multichannel_as_mono drops 'chan' from both.
 const pair=plan([{type:'audio',sizes:[5],duration:1024},{type:'audio',sizes:[6],duration:1024}]),chan=(a:MovVariantStream,b:MovVariantStream)=>find(parse(layout(pair,[a,b],'mov').moov),'moov/trak/mdia/minf/stbl/stsd/mp4a').map(e=>parse(e.body.slice(44)).some(c=>c.type==='chan'));
 expect(chan(audio(),audio())).toEqual([false,false]);expect(chan(audio({language:'eng'}),audio({language:'jpn'}))).toEqual([true,true]);
 // AAC roll sample group in every mode.
 expect(Array.from(find(iso,'moov/trak/mdia/minf/stbl/sgpd')[0]!.body)).toEqual([1,0,0,0,...ascii('roll'),...be32(2),...be32(1),0xff,0xff]);
});

it('writes mode-specific mdhd languages, udta encoder tags and PSP uuid boxes',()=>{
 const legacy:Record<string,number>={eng:0,fra:1,ger:2,jpn:11,chi:19,rus:32,wel:128,jav:138};
 const tracks=plan([{type:'video',sizes:[5],duration:512}]),language=(mode:MovVariantMode,value?:string)=>{const body=find(parse(layout(tracks,[video({...(value?{language:value}:{})})],mode).moov),'moov/trak/mdia/mdhd')[0]!.body;return (body[20]!<<8)|body[21]!;};
 for(const [value,index] of Object.entries(legacy))expect(language('mov',value)).toBe(index);
 for(const value of [undefined,'und','xyz','en'])expect(language('mov',value)).toBe(32767);
 const packed=(s:string)=>((s.charCodeAt(0)-0x60)<<10)|((s.charCodeAt(1)-0x60)<<5)|(s.charCodeAt(2)-0x60);
 for(const value of ['eng','und','jpn'])expect(language('ipod',value)).toBe(packed(value));expect(language('3gp')).toBe(packed('und'));
 const udta=(mode:MovVariantMode,bitexact:boolean)=>find(parse(layout(tracks,[video()],mode,bitexact).moov),'moov/udta');
 expect(udta('mov',true)).toHaveLength(0);expect(Array.from(udta('mov',false)[0]!.body)).toEqual([...be32(8+4+MOV_LIBAVFORMAT_IDENT.length),0xa9,...ascii('swr'),0,MOV_LIBAVFORMAT_IDENT.length,0x55,0xc4,...ascii(MOV_LIBAVFORMAT_IDENT)]);
 for(const mode of ['3gp','3g2'] as const)for(const bitexact of [true,false])expect(udta(mode,bitexact)).toHaveLength(0);
 const ilst=(bitexact:boolean)=>Array.from(find(parse(layout(tracks,[video()],'ipod',bitexact).moov),'moov/udta/meta/ilst')[0]!.body);
 expect(ilst(true)).toEqual([]);expect(ilst(false)).toEqual([...be32(8+16+12),0xa9,...ascii('too'),...be32(16+12),...ascii('data'),0,0,0,1,0,0,0,0,...ascii(MOV_LIBAVFORMAT_IDENT)]);
 expect(MOV_LIBAVFORMAT_IDENT).toBe('Lavf63.1.102');
 // PSP: uuid PROF after ftyp (frame rate = num*0x10000/den, kbit rates truncate), uuid USMT ending every trak.
 const psp=plan([{type:'video',sizes:[5000],duration:512},{type:'audio',sizes:[6000],duration:1024}]),result=layout(psp,[video({bitRate:999999n,averageFrameRate:{num:30000n,den:1001n}}),audio({bitRate:128999n})],'psp'),head=parse(result.header.subarray(0,result.header.length-16));
 expect(head.map(b=>b.type)).toEqual(['ftyp','uuid']);const prof=words(head[1]!.body);
 expect(prof.slice(0,6)).toEqual([0x50524f46,0x21d24fce,0xbb88695c,0xfac9c740,0,3]);expect(prof.slice(18,22)).toEqual([128,128,44100,1]);
 expect(prof.slice(29,35)).toEqual([800-128,800-128,Math.floor(30000*0x10000/1001),Math.floor(30000*0x10000/1001),(32<<16)|16,0x010001]);
 for(const trak of find(parse(result.moov),'moov/trak'))expect(trak.children.at(-1)!.type).toBe('uuid');
});

it('reproduces Native codec refusals and refuses unported codec variants',async()=>{
 const video4=info('video',{codecTag:'jpeg'}),aac=info('audio');
 expect(()=>checkMovVariantCodecs([aac,video4],'3gp')).toThrow(new MovVariantRefusal('Could not find tag for codec mjpeg in stream #1, codec not currently supported in container',234));
 for(const mode of ['ipod','3g2'] as const)expect(()=>checkMovVariantCodecs([video4],mode)).toThrow(MovVariantRefusal);
 expect(()=>checkMovVariantCodecs([video4],'mov')).not.toThrow();
 for(const selection of [[video4],[aac],[info('video'),aac,aac],[info('video'),info('video')]])expect(()=>checkMovVariantCodecs(selection,'psp')).toThrow(new MovVariantRefusal('PSP mode need one video and one audio stream',234));
 expect(()=>checkMovVariantCodecs([aac,info('video')],'psp')).toThrow('PSP copy requires the video stream before the audio stream');
 expect(()=>checkMovVariantCodecs([video4,aac],'psp')).toThrow('PSP copy of MJPEG is not implemented');
 try{checkMovVariantCodecs([video4],'3gp');}catch(error){expect((error as MovVariantRefusal).exitCode).toBe(234);}
 // AAC sample entries: only AAC-LC, 1024-sample frames, one or two channels.
 const source:MovVariantSource={tracks:[{id:1,streamBytes:100n,sttsDuration:2048n,sttsSamples:2n,mediaTimescale:44100,stDuration:2048n,tkhdWidth:0,tkhdHeight:0}]};
 const entry=(asc:number[])=>{const esds=[0,0,0,0,3,0x80,0x80,0x80,3+5+13+5+asc.length+5+1,0,1,0,4,0x80,0x80,0x80,13+5+asc.length,0x40,0x15,0,0,0,0,0,0,0,0,0,0,0,5,0x80,0x80,0x80,asc.length,...asc,6,0x80,0x80,0x80,1,2],body=[0,0,0,0,0,0,0,1,0,0,0,0,0,0,0,0,0,2,0,16,0,0,0,0,0xac,0x44,0,0,...be32(8+esds.length),...ascii('esds'),...esds];return new Uint8Array([...be32(8+body.length),...ascii('mp4a'),...body]);};
 const describe=(asc:number[])=>describeMovVariantStreams([info('audio',{sampleEntry:entry(asc)})],[1],source,'ipod',async()=>undefined);
 await expect(describe([0x12,0x08])).resolves.toMatchObject([{codec:'aac',channels:1,sampleRate:44100,frameSize:1024,bitRate:100n*8n*44100n/2048n}]);
 await expect(describe([0x12,0x18])).rejects.toThrow('MOV-family copy of AAC with more than two channels is not implemented');
 await expect(describe([0x12,0x0c])).rejects.toThrow('MOV-family copy supports AAC-LC with 1024-sample frames only');
 await expect(describe([0x2a,0x08])).rejects.toThrow('MOV-family copy supports AAC-LC with 1024-sample frames only');
 await expect(describeMovVariantStreams([info('audio',{codecTag:'sowt'})],[1],source,'mov',async()=>undefined)).rejects.toThrow('MOV-family copy of audio sample entry "sowt" is not implemented');
 expect(()=>layout(plan([{type:'audio',sizes:[5],duration:1024}]),[audio({sampleRate:96000})],'mov')).toThrow('MOV SoundDescription version 2 is not implemented');
});

/** A minimal nonfragmented MP4 with one video trak; `edit` mutates chosen boxes. */
function movFile(options:{brand?:string;hdlrName?:number[];udta?:number[];ctime?:number;matrixB?:number;sdtp?:number[][]}={}):Uint8Array{
 const box=(type:string,...parts:number[][])=>{const body=parts.flat();return [...be32(8+body.length),...ascii(type),...body];};
 const matrix=[...be32(0x10000),...be32(options.matrixB??0),...be32(0),...be32(0),...be32(0x10000),...be32(0),...be32(0),...be32(0),...be32(0x40000000)];
 const tkhd=box('tkhd',be32(3),be32(options.ctime??0),be32(0),be32(1),be32(0),be32(512),new Array(8).fill(0),[0,0,0,0,0,0,0,0],matrix,be32(32<<16),be32(16<<16));
 const mdhd=box('mdhd',be32(0),be32(0),be32(0),be32(12800),be32(1024),[0x55,0xc4,0,0]),hdlr=box('hdlr',be32(0),be32(0),ascii('vide'),new Array(12).fill(0),options.hdlrName??[...ascii('VideoHandler'),0]);
 const stbl=box('stbl',box('stsd',be32(0),be32(0)),box('stts',be32(0),be32(1),be32(2),be32(512)),box('stsz',be32(0),be32(0),be32(2),be32(10),be32(20)),box('stsc',be32(0),be32(0)),box('stco',be32(0),be32(0)),...(options.sdtp??[]).map(entries=>box('sdtp',be32(0),entries)));
 const moov=box('moov',box('mvhd',be32(0),be32(0),be32(0),be32(1000),be32(80),new Array(80).fill(0)),box('trak',tkhd,box('mdia',mdhd,hdlr,box('minf',stbl))),...(options.udta?[box('udta',options.udta)]:[]));
 return new Uint8Array([...box('ftyp',ascii(options.brand??'isom'),be32(512)),...moov]);
}
const handle=(data:Uint8Array)=>({size:BigInt(data.length),async readAt(at:bigint,length:number){return data.slice(Number(at),Number(at)+Math.min(length,5));}});
const inspect=(data:Uint8Array)=>inspectMovVariantSource(handle(data),{maxReadBytes:5,maxMoovBytes:65536,maxBoxes:256});

it('inspects mov.c handler names, stream sizes and stts totals, and refuses unported source metadata',async()=>{
 const plain=await inspect(movFile());expect(plain.tracks).toEqual([{id:1,handlerName:new Uint8Array(ascii('VideoHandler')),streamBytes:30n,sttsDuration:1024n,sttsSamples:2n,mediaTimescale:12800,stDuration:1024n,tkhdWidth:32,tkhdHeight:16}]);
 // A Pascal length byte equal to title_size-1 is stripped only for QuickTime ('qt  ') sources.
 const pascal=[4,...ascii('Edge')];expect((await inspect(movFile({brand:'qt  ',hdlrName:pascal}))).tracks[0]!.handlerName).toEqual(new Uint8Array(ascii('Edge')));
 expect((await inspect(movFile({brand:'isom',hdlrName:pascal}))).tracks[0]!.handlerName).toEqual(new Uint8Array(pascal));
 expect((await inspect(movFile({hdlrName:[0,...ascii('x')]}))).tracks[0]!.handlerName).toBeUndefined();
 const meta=(items:number[])=>{const box=(type:number[],...parts:number[][])=>{const body=parts.flat();return [...be32(8+body.length),...type,...body];};return box(ascii('meta'),be32(0),box(ascii('hdlr'),be32(0),be32(0),ascii('mdirappl'),be32(0),be32(0),[0]),box(ascii('ilst'),items));};
 const too=[...be32(8+16+4),0xa9,...ascii('too'),...be32(16+4),...ascii('data'),0,0,0,1,0,0,0,0,...ascii('Lavf')];
 await expect(inspect(movFile({udta:meta(too)}))).resolves.toBeDefined();
 await expect(inspect(movFile({udta:meta([...be32(8+16+1),0xa9,...ascii('nam'),...be32(17),...ascii('data'),0,0,0,1,0,0,0,0,65])}))).rejects.toThrow('MOV-family copy of source iTunes metadata is not implemented');
 // A QuickTime \u00a9swr atom is the "encoder" metadata that mux.c replaces (like the iTunes \u00a9too item); other atoms are refused.
 await expect(inspect(movFile({udta:[...be32(12),0xa9,...ascii('swr'),0,0,0,0]}))).resolves.toBeDefined();
 await expect(inspect(movFile({udta:[...be32(12),0xa9,...ascii('nam'),0,0,0,0]}))).rejects.toThrow('MOV-family copy of source user data ©nam is not implemented');
 await expect(inspect(movFile({ctime:1}))).rejects.toThrow('MOV-family copy of source creation_time metadata is not implemented');
 await expect(inspect(movFile({matrixB:1}))).rejects.toThrow('MOV-family copy of a source display matrix is not implemented');
});

it('owns the output transaction: plan-ordered payloads, moov last, abort on mismatch or cancellation',async()=>{
 const tracks=plan([{type:'video',sizes:[3,4],duration:512},{type:'audio',sizes:[2],duration:1024}],[0,1,0]),streams=[video(),audio()],expected=layout(tracks,streams,'mov',false);
 const packets=[{streamIndex:0,data:new Uint8Array([1,2,3])},{streamIndex:1,data:new Uint8Array([4,5])},{streamIndex:0,data:new Uint8Array([6,7,8,9])}].map(p=>({...p,pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:1n},flags:1}));
 const sink=()=>{const parts:Uint8Array[]=[];const state={commits:0,aborts:0};return {state,parts,handle:{async write(p:Uint8Array){parts.push(p.slice());},async commit(){state.commits++;},async abort(){state.aborts++;}}};};
 const ok=sink();await muxMovVariant(ok.handle,tracks,streams,(async function*(){yield*packets;})(),{mode:'mov',bitexact:false,maxMetadataBytes:65536,maxPacketBytes:16,maxWriteBytes:5});
 expect(ok.state).toEqual({commits:1,aborts:0});expect(ok.parts.every(p=>p.length<=5)).toBe(true);
 expect(Buffer.concat(ok.parts)).toEqual(Buffer.concat([expected.header,new Uint8Array([1,2,3,4,5,6,7,8,9]),expected.moov]));
 for(const sequence of [packets.slice(1),packets.slice(0,-1),[packets[1]!,packets[0]!,packets[2]!],[...packets,packets[0]!]]){const s=sink();await expect(muxMovVariant(s.handle,tracks,streams,(async function*(){yield*sequence;})(),{mode:'mov',bitexact:false,maxMetadataBytes:65536,maxPacketBytes:16,maxWriteBytes:5})).rejects.toMatchObject({code:'invalid-data'});expect(s.state).toEqual({commits:0,aborts:1});}
 const budget=sink();await expect(muxMovVariant(budget.handle,tracks,streams,(async function*(){yield*packets;})(),{mode:'mov',bitexact:false,maxMetadataBytes:65536,maxPacketBytes:3,maxWriteBytes:5})).rejects.toMatchObject({code:'resource-budget'});expect(budget.parts).toEqual([]);
 const controller=new AbortController(),reason=new Error('stop'),cancelled=sink();cancelled.handle.write=async()=>{controller.abort(reason);};
 await expect(muxMovVariant(cancelled.handle,tracks,streams,(async function*(){yield*packets;})(),{mode:'mov',bitexact:false,maxMetadataBytes:65536,maxPacketBytes:16,maxWriteBytes:5,signal:controller.signal})).rejects.toBe(reason);expect(cancelled.state).toEqual({commits:0,aborts:1});
 expect(()=>layout(tracks,streams,'mov',false).moov.length).not.toThrow();expect(()=>buildMovVariant(tracks,streams,{mode:'mov',bitexact:true,maxMetadataBytes:64})).toThrow('MOV mux metadata limit');
});

it('reads the last sdtp, keeps Pascal bytes of 128+ handler names, and writes sdtp for disposable video samples',async()=>{
 // mov_read_sdtp: entries = atom.size - 4; a duplicated box replaces the earlier one.
 expect((await inspect(movFile({sdtp:[[8,0]]}))).tracks[0]!.sampleDependencies).toEqual(new Uint8Array([8,0]));
 expect((await inspect(movFile({sdtp:[[8,0],[0,8,8]]}))).tracks[0]!.sampleDependencies).toEqual(new Uint8Array([0,8,8]));
 expect((await inspect(movFile())).tracks[0]!.sampleDependencies).toBeUndefined();
 // mov.c compares a signed char with title_size-1: Pascal lengths 128..255 never match, so the byte stays.
 for(const length of [1,127,128,129,200,255]){
  const name=[length,...new Array(length).fill(0x48)],signed=length>127?length-256:length;
  expect((await inspect(movFile({brand:'qt  ',hdlrName:name}))).tracks[0]!.handlerName,String(length)).toEqual(new Uint8Array(signed===name.length-1?name.slice(1):name));
 }
 // mov_write_sdtp_tag: (dependent << 4) | (reference << 2); dependent NO(2)/YES(1) by sync, reference NO(2) when disposable.
 const naive=(keys:boolean[],deps:number[])=>{const disposable=keys.map((_,i)=>i<deps.length&&((deps[i]!>>2)&3)===2);return disposable.some(Boolean)?keys.map((key,i)=>(key?0x20:0x10)|(disposable[i]?0x08:0)):undefined;};
 for(const [keys,deps] of [[[true,false,false,true,false],[0,8,8,0x0c,8]],[[true,false,false],[0x18]],[[true,false,false],[0x04,0x0c,0x00]],[[true,false],[0,0,8,8]]] as [boolean[],number[]][]){
  const tracks=plan([{type:'video',sizes:keys.map(()=>4),duration:512}]);tracks[0]={...tracks[0]!,samples:tracks[0]!.samples.map((sample,i)=>({...sample,flags:keys[i]?1:0}))};
  for(const mode of ['mov','ipod','3gp','3g2'] as const){
   const moov=parse(layout(tracks,[video({sampleDependencies:new Uint8Array(deps)})],mode).moov),sdtp=find(moov,'moov/trak/mdia/minf/stbl/sdtp'),expected=naive(keys,deps);
   if(!expected){expect(sdtp).toHaveLength(0);continue;}
   expect(Array.from(sdtp[0]!.body)).toEqual([0,0,0,0,...expected]);
   // stbl order: stsd, stts, stss, sdtp, then the rest.
   expect(find(moov,'moov/trak/mdia/minf/stbl')[0]!.children.map(b=>b.type).slice(0,4)).toEqual(['stsd','stts','stss','sdtp']);
  }
 }
 // Audio streams never get sdtp.
 expect(find(parse(layout(plan([{type:'audio',sizes:[5,6],duration:1024}]),[audio({sampleDependencies:new Uint8Array([8,8])})],'3gp').moov),'moov/trak/mdia/minf/stbl/sdtp')).toHaveLength(0);
});

it('refuses an MPEG-4 VOS colour description in mov only and sdtp on an edited track',async()=>{
 const vol=[0,0,1,0x20,0x00,0x84],vos=(vo:number[])=>[0,0,1,0xb0,1,0,0,1,0xb5,...vo,...vol];
 const entry=(dsi:number[])=>{const esds=[0,0,0,0,3,0x80,0x80,0x80,3+5+13+5+dsi.length+5+1,0,1,0,4,0x80,0x80,0x80,13+5+dsi.length,0x20,0x11,0,0,0,0,0,0,0,0,0,0,0,5,0x80,0x80,0x80,dsi.length,...dsi,6,0x80,0x80,0x80,1,2];const body=[...new Array(6).fill(0),0,1,...new Array(16).fill(0),0,32,0,16,0,0x48,0,0,0,0x48,0,0,0,0,0,0,0,1,...new Array(32).fill(0),0,0x18,0xff,0xff,...be32(8+esds.length),...ascii('esds'),...esds];return new Uint8Array([...be32(8+body.length),...ascii('mp4v'),...body]);};
 const facts=(over:object={}):MovVariantSource=>({tracks:[{id:1,streamBytes:100n,sttsDuration:1024n,sttsSamples:2n,mediaTimescale:12800,stDuration:1024n,tkhdWidth:32,tkhdHeight:16,...over}]});
 const describe=(vo:number[],mode:MovVariantMode,packet?:number[],over:Partial<Mp4TrackInfo>={},source=facts())=>describeMovVariantStreams([info('video',{sampleEntry:entry(vos(vo)),...over})],[1],source,mode,async()=>packet&&new Uint8Array(packet));
 // 89 13: video ID, no video_signal_type. 89 1d 40 40 40 5f: BT.709 primaries/transfer/matrix. 89 1d 00: signal type without colour description; 0e a0 ..: BT.709 without a visual object identifier.
 const colour=[0x89,0x1d,0x40,0x40,0x40,0x5f],plain=[0x89,0x13],rangeOnly=[0x89,0x1d,0x00],noIdentifier=[0x0e,0xa0,0x20,0x20,0x2f];
 await expect(describe(plain,'mov')).resolves.toMatchObject([{codec:'mpeg4',width:32,height:16}]);
 await expect(describe(rangeOnly,'mov')).resolves.toHaveLength(1);
 for(const vo of [colour,noIdentifier])await expect(describe(vo,'mov')).rejects.toThrow('MOV-family copy of MPEG-4 colour description is not implemented');
 // An in-band VOS in the first packet reaches the decoder too.
 await expect(describe(plain,'mov',[0,0,1,0xb5,...colour,0,0,1,0xb6])).rejects.toThrow('MOV-family copy of MPEG-4 colour description is not implemented');
 for(const mode of ['ipod','3gp','3g2'] as const)await expect(describe(colour,mode)).resolves.toHaveLength(1);
 await expect(describe(plain,'3gp',undefined,{},facts({sampleDependencies:new Uint8Array([8])}))).resolves.toMatchObject([{sampleDependencies:new Uint8Array([8])}]);
 await expect(describe(plain,'3gp',undefined,{packetCount:1n},facts({sampleDependencies:new Uint8Array([8])}))).rejects.toThrow('MOV-family copy of sdtp sample dependencies on an edited track is not implemented');
});
it('writes tapt after mdia in MOV mode only for a non-square stream aspect ratio, like mov_write_trak_tag',()=>{
 // Restatement: clef/prof width = round(sar.num*width/sar.den) << 16, enof = coded width << 16, heights = height << 16.
 const tapt=(clean:number,width:number,height:number)=>[...be32(68),...ascii('tapt'),...['clef','prof','enof'].flatMap((name,i)=>[...be32(20),...ascii(name),...be32(0),...be32((i<2?clean:width)*65536),...be32(height*65536)])];
 const tracks=plan([{type:'video',sizes:[5,6],duration:512}]);
 const trakChildren=(stream:MovVariantStream,mode:MovWriterMode)=>find(parse(buildMovVariant(tracks,[stream],{mode,bitexact:true,maxMetadataBytes:1<<20}).moov),'moov/trak')[0]!.children;
 const sar=(num:number,den:number)=>({sampleAspectRatio:{num,den},streamSampleAspectRatio:{num,den}});
 for(const [num,den,clean] of [[16,11,47],[4,3,43],[10,11,29],[3,2,48]] as const){
  const children=trakChildren(video({width:32,height:16,...sar(num,den)}),'mov');
  expect(children.map(box=>box.type)).toEqual(['tkhd','edts','mdia','tapt']);
  const box=children[3]!;expect([...be32(box.body.length+8),...ascii('tapt'),...box.body]).toEqual(tapt(clean,32,16));
  // tkhd keeps the coded width in MOV mode.
  expect(words(children[0]!.body).slice(-2)).toEqual([32*65536,16*65536]);
 }
 for(const stream of [video(),video(sar(1,1)),video(sar(0,1)),video({sampleAspectRatio:{num:16,den:11}})])expect(trakChildren(stream,'mov').map(box=>box.type)).toEqual(['tkhd','edts','mdia']);
 for(const mode of ['mp4','ipod','3gp','3g2'] as const)expect(trakChildren(video(sar(16,11)),mode).some(box=>box.type==='tapt')).toBe(false);
});
it('writes the H.263 sample entry with d263, fiel and pasp like mov_write_video_tag',()=>{
 // Restatement: 'h263'/'s263' VisualSampleEntry, vendor FFMP with normal qualities in MOV only, the compressor name in MOV only,
 // depth 0x18, colour table -1, then d263 (FFMP, decoder version 0, level 10, profile 0), fiel (one field) and pasp.
 const tracks=plan([{type:'video',sizes:[5,6],duration:512}]);
 const entry=(mode:MovWriterMode,tag:string,over:Partial<MovVariantStream>={},progressive=true)=>{
  const stsd=find(parse(buildMovVariant(tracks,[video({codec:'h263',tag,extradata:new Uint8Array(0),width:176,height:144,compressorName:new Uint8Array(ascii('Lavc h263')),...(progressive?{fieldOrder:1}:{}),...over})],{mode,bitexact:true,maxMetadataBytes:1<<20}).moov),'moov/trak/mdia/minf/stbl/stsd')[0]!;
  return Array.from(stsd.body.subarray(8));
 };
 const name=(text:string)=>{const out=new Array<number>(32).fill(0);out[0]=text.length;ascii(text).forEach((c,i)=>{out[i+1]=c;});return out;};
 const expected=(mov:boolean,tag:string,fiel:boolean,tail:number[])=>{
  const body=[...be32(0),0,0,0,1,0,0,0,0,...(mov?[...ascii('FFMP'),...be32(0x200),...be32(0x200)]:new Array<number>(12).fill(0)),0,176,0,144,...be32(0x480000),...be32(0x480000),...be32(0),0,1,...name(mov?'Lavc h263':''),0,0x18,0xff,0xff,
   ...be32(15),...ascii('d263'),...ascii('FFMP'),0,10,0,...(fiel?[...be32(10),...ascii('fiel'),1,0]:[]),...tail];
  return [...be32(body.length+8),...ascii(tag),...body];
 };
 expect(entry('mov','h263')).toEqual(expected(true,'h263',true,[]));
 expect(entry('3gp','s263',{sampleAspectRatio:{num:1,den:1}})).toEqual(expected(false,'s263',true,[...be32(16),...ascii('pasp'),...be32(1),...be32(1)]));
 expect(entry('3g2','s263',{},false)).toEqual(expected(false,'s263',false,[]));
});
