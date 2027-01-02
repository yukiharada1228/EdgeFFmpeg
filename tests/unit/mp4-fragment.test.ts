import {it,expect} from 'vitest';
import {planMovFragments,muxMovFragments,resolveMovFragmentFlags,MOV_FLAGS} from '@edge-ffmpeg/containers';
import type {Mp4MuxTrack,Mp4TrackInfo,MovVariantStream,MovFragmentSettings,MovFragmentPacketRef,MovFragmentMode} from '@edge-ffmpeg/containers';
import {formatFixed,parseMp4FragmentOptions,parseMovFlags} from '../../packages/avformat/src/mp4-fragment-options.js';
import {createAacCopyClock} from '../../packages/containers/src/mp4/aac-copy-clock.js';
import {ftyp} from '../../packages/containers/src/mp4/mov-fragment.js';

// Independent restatement of the pinned libavformat/movenc.c fragmentation rules (mov_init implicit flags,
// mov_write_ftyp_tag brands, tfhd/tfdt/trun/mfra layouts, frag_keyframe cuts, avoid_negative_ts MAKE_ZERO with
// use_editlist 0) and libavutil/opt.c flag parsing, written from the C source without the port's helpers.
const ascii=(s:string)=>Array.from(s,c=>c.charCodeAt(0));
const be32=(n:number|bigint)=>{const v=BigInt.asUintN(32,BigInt(n));return [Number(v>>24n),Number((v>>16n)&255n),Number((v>>8n)&255n),Number(v&255n)];};
const be64=(n:bigint)=>[...be32(BigInt.asUintN(64,n)>>32n),...be32(n&0xffffffffn)];
const box=(type:string,body:number[])=>[...be32(body.length+8),...ascii(type),...body];
const full=(type:string,version:number,flags:number,body:number[])=>box(type,[version,(flags>>16)&255,(flags>>8)&255,flags&255,...body]);
const SETTINGS:MovFragmentSettings={movflags:0,fragDuration:0,fragSize:0,minFragDuration:0,fragmentIndex:1};
function info(type:'video'|'audio',den:bigint,index:number):Mp4TrackInfo{return {index,id:index+1,type,codecTag:type==='video'?'mp4v':'mp4a',width:type==='video'?32:0,height:type==='video'?16:0,timeBase:{num:1n,den},duration:0n,sampleCount:0n,sampleEntry:new Uint8Array([0,0,0,8,0,0,0,0])};}
const video:MovVariantStream={codec:'mpeg4',tag:'mp4v',extradata:new Uint8Array([0,0,1,0xb0,1]),bitRate:1000n,width:32,height:16,compressorName:new Uint8Array(0)};
const audio:MovVariantStream={codec:'aac',tag:'mp4a',extradata:new Uint8Array([0x11,0x90]),bitRate:2000n,width:0,height:0,compressorName:new Uint8Array(0),channels:1,sampleRate:48000,frameSize:1024};
/** One track per entry; samples are contiguous in the given write order (plan positions). */
function plan(tracks:{type:'video'|'audio';den:bigint;sizes:number[];duration:number;start?:number;keys?:number[]}[],order?:number[]):Mp4MuxTrack[]{
 const sequence=order??tracks.flatMap((t,i)=>t.sizes.map(()=>i)),cursor=tracks.map(()=>0),positions=tracks.map(()=>[] as bigint[]);let position=44n;
 for(const track of sequence){positions[track]!.push(position);position+=BigInt(tracks[track]!.sizes[cursor[track]!++]!);}
 return tracks.map((t,i)=>({info:info(t.type,t.den,i),samples:t.sizes.map((size,k)=>{const ts=BigInt((t.start??0)+k*t.duration);return {size,position:positions[i]![k]!,pts:ts,dts:ts,duration:t.duration,flags:(!t.keys||t.keys.includes(k)?1:0)|(t.type==='audio'&&ts<0n?4:0)};})}));
}
const order=(tracks:Mp4MuxTrack[]):MovFragmentPacketRef[]=>tracks.flatMap((t,stream)=>t.samples.map((s,sample)=>({stream,sample,position:s.position}))).sort((a,b)=>Number(a.position-b.position)).map(({stream,sample})=>({stream,sample}));
const concat=(pieces:readonly (Uint8Array|MovFragmentPacketRef)[],tracks:Mp4MuxTrack[])=>pieces.flatMap(p=>p instanceof Uint8Array?Array.from(p):Array.from({length:tracks[p.stream]!.samples[p.sample]!.size},()=>0xa0+p.stream));
/** Top-level boxes of a file: type, offset and body. */
function top(data:number[]){const out:{type:string;at:number;body:number[]}[]=[];for(let at=0;at<data.length;){const size=(data[at]!<<24|data[at+1]!<<16|data[at+2]!<<8|data[at+3]!)>>>0;out.push({type:String.fromCharCode(...data.slice(at+4,at+8)),at,body:data.slice(at+8,at+size)});at+=size;}return out;}
function child(body:number[],path:string[]):number[]{let current=body;for(const type of path){let found:number[]|undefined;for(let at=0;at<current.length&&!found;){const size=(current[at]!<<24|current[at+1]!<<16|current[at+2]!<<8|current[at+3]!)>>>0;if(String.fromCharCode(...current.slice(at+4,at+8))===type)found=current.slice(at+8,at+size);at+=size;}expect(found,type).toBeDefined();current=found!;}return current;}

it('applies mov_init implicit flags and the default frag_keyframe',()=>{
 const resolve=(mode:MovFragmentMode,over:Partial<MovFragmentSettings>)=>resolveMovFragmentFlags(mode,{...SETTINGS,...over});
 const F=MOV_FLAGS;
 expect(resolve('mp4',{})).toBe(0);
 expect(resolve('mp4',{movflags:F.faststart})).toBe(0);
 expect(resolve('mp4',{movflags:F.empty_moov})).toBe(F.empty_moov|F.fragment|F.frag_keyframe);
 expect(resolve('mp4',{fragDuration:5})).toBe(F.fragment);
 expect(resolve('mp4',{fragSize:5})).toBe(F.fragment);
 expect(resolve('mp4',{minFragDuration:5})).toBe(0);
 expect(resolve('mp4',{movflags:F.frag_every_frame})).toBe(F.frag_every_frame|F.fragment);
 expect(resolve('ismv',{})).toBe(F.empty_moov|F.separate_moof|F.fragment|F.negative_cts_offsets|F.frag_keyframe);
 expect(resolve('mp4',{movflags:F.frag_keyframe|F.omit_tfhd_offset|F.default_base_moof})).toBe(F.frag_keyframe|F.fragment|F.default_base_moof);
 expect(resolve('mov',{movflags:F.delay_moov})).toBe(F.delay_moov|F.empty_moov|F.fragment|F.frag_keyframe);
 expect(resolve('mp4',{movflags:F.dash})).toBe(F.dash|F.fragment|F.empty_moov|F.default_base_moof|F.frag_keyframe);
});

it('writes the mov_write_ftyp_tag brands of fragmented mp4, mov and ismv',()=>{
 const F=MOV_FLAGS,h264={...video,codec:'h264' as const,tag:'avc1'};
 const brands=(major:string,compatible:string[])=>box('ftyp',[...ascii(major),...be32(0x200),...ascii(major),...compatible.flatMap(ascii)]);
 expect(Array.from(ftyp('mp4',F.fragment,[video,audio]))).toEqual(brands('isom',['iso6','iso2','mp41']));
 expect(Array.from(ftyp('mp4',F.fragment,[h264]))).toEqual(brands('isom',['iso6','iso2','avc1','mp41']));
 expect(Array.from(ftyp('mp4',F.fragment|F.default_base_moof,[h264]))).toEqual(brands('iso5',['iso6','mp41']));
 expect(Array.from(ftyp('mp4',F.fragment|F.negative_cts_offsets,[h264]))).toEqual(brands('iso6',['isom','iso2','avc1','mp41']));
 expect(Array.from(ftyp('mp4',F.fragment,[{...audio,codec:'ac3',tag:'ac-3'}]))).toEqual(brands('isom',['iso6','dby1','iso2','mp41']));
 expect(Array.from(ftyp('mov',F.fragment|F.default_base_moof,[h264]))).toEqual(brands('qt  ',[]));
 expect(Array.from(ftyp('ismv',F.fragment|F.negative_cts_offsets|F.empty_moov,[h264,audio]))).toEqual(brands('isml',['piff']));
});

it('parses movflags and the integer fragmentation options like av_opt_set',()=>{
 expect(parseMovFlags('frag_keyframe')).toBe(8);
 expect(parseMovFlags('+frag_keyframe+empty_moov')).toBe(12);
 expect(parseMovFlags('frag_keyframe++empty_moov')).toBe(12);
 expect(parseMovFlags('empty_moov+frag_keyframe-empty_moov')).toBe(8);
 expect(parseMovFlags('8')).toBe(8);
 expect(parseMovFlags('none+separate_moof')).toBe(16);
 expect(parseMovFlags('default')).toBe(0);
 const parsed=parseMp4FragmentOptions([{name:'-frag_duration',value:'5'},{name:'-movflags',value:'empty_moov'},{name:'-frag_duration',value:'7'},{name:'-fragment_index',value:'3'},{name:'-min_frag_duration',value:'max'}]);
 expect(parsed).toEqual({settings:{movflags:4,fragDuration:7,fragSize:0,minFragDuration:2147483647,fragmentIndex:3},given:true,failure:null});
 expect(parseMp4FragmentOptions([]).given).toBe(false);
 expect(parseMp4FragmentOptions([{name:'-movflags',value:'a+b'}]).failure).toEqual({logged:["Undefined constant or missing '(' in 'a'",'Unable to parse "movflags" option value "a+b"','Error setting option movflags to value a+b.'],reason:'Invalid argument',exitCode:234});
 expect(parseMp4FragmentOptions([{name:'-frag_size',value:'-5'}]).failure).toEqual({logged:["Value -5.000000 for parameter 'frag_size' out of range [0 - 2.14748e+09]",'Error setting option frag_size to value -5.'],reason:'Result too large',exitCode:222});
 expect(()=>parseMovFlags('frag_keyframe|empty_moov')).toThrow('-movflags expression values are not implemented');
});

it('ports write_number\'s AV_OPT_TYPE_FLAGS branch for movflags (32-bit flags test, unsigned 64-bit combination)',()=>{
 // Independent restatement: flags are an unsigned 32-bit word; a '+'/'-' token ORs/ANDNOTs the stored word with the
 // token saturated to int64 (BigInt), and the result must lie in [-1, 2^32-1]; the stored int is its low 32 bits.
 const naive=(value:string):number|string=>{
  let word=0n;
  for(const part of value.match(/[+-]?[^+-]*/g)!.filter(Boolean)){
   const cmd=/^[+-]/.test(part)?part[0]:'',token=cmd?part.slice(1):part;
   const d=token==='all'?-1:token==='none'?0:token==='frag_keyframe'?8:Number(token);
   const sat=d>=2**63?(1n<<63n)-1n:BigInt(d);
   const r=cmd==='+'?word|sat:cmd==='-'?word&~sat:BigInt(d);
   if(r< -1n||r>0xFFFFFFFFn)return `invalid ${Number(r)}`;
   word=BigInt.asUintN(32,r);
  }
  return Number(BigInt.asIntN(32,word));
 };
 for(const value of ['2147483648','4294967295','all','all+8','frag_keyframe-4294967304','4294967295-4294967295','2147483648+8','none+frag_keyframe'])
  expect(parseMovFlags(value),value).toBe(naive(value));
 for(const [value,shown] of [['+4294967304','4294967304.000000'],['4294967296','4294967296.000000'],['+99999999999999999999','9223372036854775808.000000'],['99999999999999999999','100000000000000000000.000000']] as const){
  expect(naive(value),value).toMatch(/^invalid/);
  expect(parseMp4FragmentOptions([{name:'-movflags',value}]).failure).toEqual({logged:[`Value ${shown} for parameter 'movflags' is not a valid set of 32bit integer flags`,`Error setting option movflags to value ${value}.`],reason:'Result too large',exitCode:222});
 }
 expect(formatFixed(1e22)).toBe('10000000000000000000000.000000');
 expect(formatFixed(99999999999999999999999)).toBe('99999999999999991611392.000000');
 expect(formatFixed(Infinity)).toBe('inf');
 expect(formatFixed(-5)).toBe('-5.000000');
 expect(parseMp4FragmentOptions([{name:'-frag_duration',value:'10000000000000000000000'}]).failure?.logged[0]).toBe("Value 10000000000000000000000.000000 for parameter 'frag_duration' out of range [0 - 2.14748e+09]");
 expect(()=>parseMp4FragmentOptions([{name:'-frag_duration',value:'1.5'}])).toThrow('-frag_duration expression values are not implemented');
});

it('cuts frag_keyframe fragments with empty_moov+default_base_moof exactly as movenc.c lays them out',()=>{
 const tracks=plan([{type:'video',den:12800n,sizes:[10,11,12,13,14,15],duration:512,keys:[0,3]}]);
 const layout=planMovFragments(tracks,order(tracks),[video],{mode:'mp4',bitexact:true,maxMetadataBytes:1<<20,settings:{...SETTINGS,movflags:MOV_FLAGS.empty_moov|MOV_FLAGS.default_base_moof}});
 const data=concat(layout.pieces,tracks),boxes=top(data);
 expect(boxes.map(b=>b.type)).toEqual(['ftyp','moov','moof','mdat','moof','mdat','mfra']);
 // tfhd: DEFAULT_SIZE|DEFAULT_DURATION|DEFAULT_FLAGS|DEFAULT_BASE_IS_MOOF, default flags from the second (non-sync) sample.
 // trun: data offset (moof size + 8), sample sizes, first-sample flags (sync), no durations (all 512).
 const moof=(sequence:number,sizes:number[],decode:bigint)=>{
  const trun=(moofSize:number)=>full('trun',0,0x205,[...be32(sizes.length),...be32(moofSize+8),...be32(0x02000000),...sizes.flatMap(be32)]);
  const traf=(moofSize:number)=>box('traf',[...full('tfhd',0,0x020038,[...be32(1),...be32(512),...be32(sizes[0]!),...be32(0x01010000)]),...full('tfdt',1,0,be64(decode)),...trun(moofSize)]);
  const size=8+16+traf(0).length;return box('moof',[...full('mfhd',0,0,be32(sequence)),...traf(size)]);
 };
 const first=moof(1,[10,11,12],0n),second=moof(2,[13,14,15],1536n);
 expect(data.slice(boxes[2]!.at,boxes[2]!.at+first.length)).toEqual(first);
 expect(data.slice(boxes[4]!.at,boxes[4]!.at+second.length)).toEqual(second);
 expect(boxes[3]!.body).toEqual(Array(33).fill(0xa0));expect(boxes[5]!.body).toEqual(Array(42).fill(0xa0));
 // mfra: one tfra (version 1) with the moof positions and first presentation times, then mfro with the mfra size.
 const tfra=full('tfra',1,0,[...be32(1),...be32(0),...be32(2),...be64(0n),...be64(BigInt(boxes[2]!.at)),1,1,1,...be64(1536n),...be64(BigInt(boxes[4]!.at)),1,1,1]);
 const mfraSize=8+tfra.length+16;
 expect(data.slice(boxes[6]!.at)).toEqual(box('mfra',[...tfra,...full('mfro',0,0,be32(mfraSize))]));
 // Empty moov: mvhd duration 0 and next_track_ID 2, a trex per track.
 const moov=boxes[1]!.body,mvhd=child(moov,['mvhd']);expect(mvhd.slice(16,20)).toEqual(be32(0));expect(mvhd.slice(96,100)).toEqual(be32(2));
 expect(child(moov,['mvex','trex'])).toEqual([0,0,0,0,...be32(1),...be32(1),...be32(0),...be32(0),...be32(0)]);
 expect(layout.fragments).toBe(2);
});

it('shifts every track with avoid_negative_ts MAKE_ZERO and starts each track at dts 0 (use_editlist 0)',()=>{
 // Audio starts at -1024/48000: the shift is ceil(1024*12800/48000)=274 video ticks and 1024 audio ticks; each track's
 // first sample is moved to dts 0, so the video's first duration becomes 512+274.
 const tracks=plan([{type:'video',den:12800n,sizes:[10,10,10,10],duration:512,keys:[0,2]},{type:'audio',den:48000n,sizes:[5,5,5,5,5,5],duration:1024,start:-1024}],[1,0,1,1,0,1,1,0,1,0]);
 const layout=planMovFragments(tracks,order(tracks),[video,audio],{mode:'mp4',bitexact:true,maxMetadataBytes:1<<20,settings:{...SETTINGS,movflags:MOV_FLAGS.empty_moov}});
 const data=concat(layout.pieces,tracks),moofs=top(data).filter(b=>b.type==='moof');
 expect(moofs).toHaveLength(2);
 const field=(moof:number[],track:number,name:string)=>{let at=16,k=-1;for(;;){const size=(moof[at]!<<24|moof[at+1]!<<16|moof[at+2]!<<8|moof[at+3]!)>>>0;if(String.fromCharCode(...moof.slice(at+4,at+8))==='traf'&&++k===track)return child(moof.slice(at+8,at+size),[name]);at+=size;}};
 // First fragment (cut by the video keyframe at source dts 1024, i.e. 1298 after the shift): video tfhd (flags, track ID, 64-bit base data offset) default duration 786.
 expect(field(moofs[0]!.body,0,'tfhd').slice(16,20)).toEqual(be32(786));
 expect(field(moofs[0]!.body,0,'tfdt').slice(4)).toEqual(be64(0n));
 expect(field(moofs[0]!.body,1,'tfdt').slice(4)).toEqual(be64(0n));
 // Second fragment: video decode time 786+512=1298; audio continues at 4*1024 (the peeked next packet set its end).
 expect(field(moofs[1]!.body,0,'tfdt').slice(4)).toEqual(be64(1298n));
 const audioSamples=(t:number[])=>(t[4]!<<24|t[5]!<<16|t[6]!<<8|t[7]!)>>>0;
 const a0=field(moofs[0]!.body,1,'trun'),a1=field(moofs[1]!.body,1,'trun');
 expect(audioSamples(a0)+audioSamples(a1)).toBe(6);
 expect(field(moofs[1]!.body,1,'tfdt').slice(4)).toEqual(be64(BigInt(audioSamples(a0)*1024)));
});

it('restates av_rescale_delta for the 10 MHz ismv audio clock',()=>{
 // Naive av_rescale_delta(in_tb 1/48000, ts, fs_tb 1/48000, 1024, &last, out_tb 1/10000000) with exact rationals.
 const naive=()=>{let last:bigint|null=null;const near=(n:bigint,d:bigint)=>{const q=n/d,r=n%d;return 2n*(r<0n?-r:r)>=d?(n<0n?q-1n:q+1n):q;};
  return (ts:bigint)=>{const out=near(ts*10000000n,48000n);if(last===null){last=ts+1024n;return out;}const a=ts,b=ts;if(last<2n*a-b||last>2n*b-a){last=ts+1024n;return out;}const value=last<a?a:last>b?b:last;last=value+1024n;return near(value*10000000n,48000n);};};
 const clock=createAacCopyClock({num:1n,den:48000n},48000,1024,{num:1n,den:10000000n}),reference=naive();
 for(const ts of [-1024n,0n,1024n,2048n,3072n,10240n])expect(clock(ts)).toBe(reference(ts));
 expect([0n,1024n,2048n].map(createAacCopyClock({num:1n,den:48000n},48000,1024,{num:1n,den:10000000n}))).toEqual([0n,213333n,426667n]);
 // The default output clock is still the sample rate.
 expect([0n,23n,46n,69n].map(createAacCopyClock({num:1n,den:1000n},44100,1024))).toEqual([0n,1024n,2048n,3065n]);
});

it('refuses unported flags and streams and owns the output transaction',async()=>{
 const tracks=plan([{type:'video',den:12800n,sizes:[3,4,5],duration:512,keys:[0,2]}]),options={mode:'mp4' as const,bitexact:true,maxMetadataBytes:65536};
 for(const [movflags,message] of [[MOV_FLAGS.frag_keyframe|MOV_FLAGS.dash,'movflags dash is not implemented for fragmented output'],[MOV_FLAGS.frag_keyframe|MOV_FLAGS.global_sidx|MOV_FLAGS.frag_custom,'movflags frag_custom+global_sidx is not implemented for fragmented output'],[MOV_FLAGS.frag_keyframe|MOV_FLAGS.negative_cts_offsets,'movflags negative_cts_offsets is implemented only as the ismv default'],[MOV_FLAGS.faststart,'Fragmented MOV output requires a fragmentation flag']] as const)
  expect(()=>planMovFragments(tracks,order(tracks),[video],{...options,settings:{...SETTINGS,movflags}})).toThrow(message);
 expect(()=>planMovFragments([...tracks,{info:info('audio',48000n,1),samples:[]}],order(tracks),[video,audio],{...options,settings:{...SETTINGS,movflags:MOV_FLAGS.frag_keyframe}})).toThrow('Fragmented output of a stream without packets is not implemented');
 expect(()=>planMovFragments(tracks,order(tracks).slice(1),[video],{...options,settings:{...SETTINGS,movflags:MOV_FLAGS.frag_keyframe}})).toThrow('MOV fragment demux order does not match the plan');
 const settings={...SETTINGS,movflags:MOV_FLAGS.frag_keyframe},expected=planMovFragments(tracks,order(tracks),[video],{...options,settings});
 const packets=[3,4,5].map((n,i)=>({streamIndex:0,data:new Uint8Array(n).fill(i+1),pts:0n,dts:0n,duration:1n,timeBase:{num:1n,den:1n},flags:1}));
 const sink=()=>{const parts:Uint8Array[]=[];const state={commits:0,aborts:0};return {state,parts,handle:{async write(p:Uint8Array){parts.push(p.slice());},async commit(){state.commits++;},async abort(){state.aborts++;}}};};
 const ok=sink();await muxMovFragments(ok.handle,tracks,order(tracks),[video],(async function*(){yield*packets;})(),{...options,settings,maxPacketBytes:16,maxWriteBytes:7,maxBufferedBytes:64});
 expect(ok.state).toEqual({commits:1,aborts:0});expect(ok.parts.every(p=>p.length<=7)).toBe(true);
 const bytes=Buffer.concat(ok.parts);expect(bytes.length).toBe(Number(expected.size));
 expect(Array.from(bytes)).toEqual(expected.pieces.flatMap(p=>p instanceof Uint8Array?Array.from(p):Array.from(packets[p.sample]!.data)));
 for(const sequence of [packets.slice(1),packets.slice(0,-1),[...packets,packets[0]!]]){const s=sink();await expect(muxMovFragments(s.handle,tracks,order(tracks),[video],(async function*(){yield*sequence;})(),{...options,settings,maxPacketBytes:16,maxWriteBytes:7,maxBufferedBytes:64})).rejects.toMatchObject({code:'invalid-data'});expect(s.state).toEqual({commits:0,aborts:1});}
 const budget=sink();await expect(muxMovFragments(budget.handle,tracks,order(tracks),[video],(async function*(){yield*packets;})(),{...options,settings,maxPacketBytes:16,maxWriteBytes:7,maxBufferedBytes:2})).rejects.toMatchObject({code:'resource-budget'});expect(budget.state.aborts).toBe(1);
 const controller=new AbortController();controller.abort();const cancelled=sink();await expect(muxMovFragments(cancelled.handle,tracks,order(tracks),[video],(async function*(){yield*packets;})(),{...options,settings,maxPacketBytes:16,maxWriteBytes:7,maxBufferedBytes:64,signal:controller.signal})).rejects.toThrow();expect(cancelled.state).toEqual({commits:0,aborts:1});
});
