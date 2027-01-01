import {describe,expect,it} from 'vitest';
import {readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {MatroskaDemuxError,matroskaCodecOf,matroskaProbeScore,openMatroskaFile} from '@edge-ffmpeg/containers';
import {addStable,flacFrameBlockSize,interleaveByDts,matroskaCopyClock,matroskaDemuxClock,parseH264AccessUnit,createH264ParserSets,recordH264ParameterSet} from '../../packages/avformat/src/matroska-input-timing.js';
import type {MatroskaTimingStream} from '../../packages/avformat/src/matroska-input-timing.js';
import {flacChannelMask} from '../../packages/avformat/src/matroska-input.js';
import {acceptedMatroskaCases,refusedMatroskaCases} from '../helpers/matroska-handmade.js';
import {I,bin,block,el,file,pattern,pcmTrack,simpleBlock,str,uint} from '../helpers/matroska-fixtures.js';
import {loadH264Module} from '../helpers/h264-corpus.js';
import {parseAvcConfiguration,inspectH264AnnexB} from '@edge-ffmpeg/avcodec';

const handle=(data:Uint8Array,log?:number[]):ReadHandle=>({size:BigInt(data.length),async readAt(offset,length){log?.push(length);return data.slice(Number(offset),Number(offset)+length);}});
const fixtures='tests/fixtures/matroska';
const manifest=JSON.parse(readFileSync(`${fixtures}/manifest.json`,'utf8')) as {files:Record<string,{bytes:number;sha256:string;native:Record<string,string>}>};
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');

/**
 * Independent restatement of the frame index: a recursive EBML walk of the whole buffer with the Matroska rules
 * written out directly (vint sizes, Timecode + int16 block time, lacing sizes, lace durations split as
 * d*(n+1)/laces - d*n/laces, the next lace's timestamp only while durations are known).
 */
function naiveFrames(data:Uint8Array){
  const vint=(at:number,keepMarker:boolean)=>{const first=data[at]!;let length=1;while(length<=8&&!(first&(0x80>>(length-1))))length++;let value=BigInt(keepMarker?first:first&(0xff>>length));for(let i=1;i<length;i++)value=value*256n+BigInt(data[at+i]!);return {value,length,ones:value===(1n<<BigInt(7*length))-1n};};
  const element=(at:number)=>{const id=vint(at,true),size=vint(at+id.length,false);return {id:Number(id.value),start:at+id.length+size.length,size:size.ones?null:Number(size.value)};};
  const uintAt=(at:number,size:number)=>{let v=0n;for(let i=0;i<size;i++)v=v*256n+BigInt(data[at+i]!);return v;};
  // Tracks: number -> (index, default duration); and the timecode scale.
  const tracks=new Map<bigint,{index:number;defaultDuration:bigint}>();let scale=1000000n;const frames:{stream:number;offset:number;size:number;pts:bigint|null;duration:bigint;key:boolean}[]=[];
  const head=element(0),segment=element(head.start+head.size!),end=segment.size===null?data.length:segment.start+segment.size;
  let index=0;
  for(let at=segment.start;at<end;){
    const child=element(at),childEnd=child.size===null?end:child.start+child.size;
    if(child.id===0x1549A966)for(let p=child.start;p<childEnd;){const e=element(p);if(e.id===0x2AD7B1)scale=uintAt(e.start,e.size!);p=e.start+e.size!;}
    if(child.id===0x1654AE6B)for(let p=child.start;p<childEnd;){const entry=element(p);if(entry.id!==0xAE){p=entry.start+entry.size!;continue;}let number=0n,dd=0n;for(let q=entry.start;q<entry.start+entry.size!;){const e=element(q);if(e.id===0xD7)number=uintAt(e.start,e.size!);if(e.id===0x23E383)dd=uintAt(e.start,e.size!);q=e.start+e.size!;}tracks.set(number,{index:index++,defaultDuration:dd});p=entry.start+entry.size!;}
    if(child.id===0x1F43B675){
      let time=0n,p=child.start;const stop=child.size===null?end:childEnd;
      const blockAt=(start:number,size:number,duration:bigint|null,key:boolean|null)=>{
        const track=vint(start,false),t=tracks.get(track.value)!;let q=start+track.length;const rel=BigInt(((data[q]!<<8|data[q+1]!)<<16)>>16),flags=data[q+2]!;q+=3;
        let remaining=start+size-q;const lacing=(flags>>1)&3,sizes:number[]=[];
        if(!lacing)sizes.push(remaining);
        else{
          const count=data[q++]!+1;remaining--;
          if(lacing===2)for(let n=0;n<count;n++)sizes.push(remaining/count);
          else if(lacing===1){let used=0;for(let n=0;n<count-1;n++){let s=0,b;do{b=data[q++]!;remaining--;s+=b;}while(b===255);sizes.push(s);used+=s;}sizes.push(remaining-used);}
          else{const first=vint(q,false);q+=first.length;remaining-=first.length;sizes.push(Number(first.value));let used=sizes[0]!;for(let n=1;n<count-1;n++){const raw=vint(q,false);q+=raw.length;remaining-=raw.length;const s=sizes[n-1]!+Number(raw.value-((1n<<BigInt(7*raw.length-1))-1n));sizes.push(s);used+=s;}sizes.push(remaining-used);}
        }
        let d=duration??0n;if(!d&&t.defaultDuration)d=t.defaultDuration*BigInt(sizes.length)/scale;
        let pts:bigint|null=time+rel;
        sizes.forEach((s,n)=>{const lace=d*BigInt(n+1)/BigInt(sizes.length)-d*BigInt(n)/BigInt(sizes.length);frames.push({stream:t.index,offset:q,size:s,pts,duration:lace,key:key??(flags&0x80)!==0});if(pts!==null)pts=lace?pts+lace:null;q+=s;});
      };
      while(p<stop){
        const e=element(p);
        if(child.size===null&&[0x1F43B675,0x1254C367,0x1C53BB6B].includes(e.id))break;
        if(e.id===0xE7)time=uintAt(e.start,e.size!);
        if(e.id===0xA3)blockAt(e.start,e.size!,null,null);
        if(e.id===0xA0){let b:{start:number;size:number}|null=null,dur:bigint|null=null,refs=0;for(let q=e.start;q<e.start+e.size!;){const f=element(q);if(f.id===0xA1)b={start:f.start,size:f.size!};if(f.id===0x9B)dur=uintAt(f.start,f.size!);if(f.id===0xFB)refs++;q=f.start+f.size!;}if(b)blockAt(b.start,b.size,dur,refs===0);}
        p=e.start+e.size!;
      }
      at=child.size===null?p:childEnd;continue;
    }
    at=childEnd;
  }
  return frames;
}

describe('Matroska demuxer',()=>{
  it('indexes frames like an independent restatement on hand-built layouts and the committed reference files',async()=>{
    const inputs=[...acceptedMatroskaCases().map(c=>[c.name,c.data] as const),...readdirSync(fixtures).filter(n=>n.endsWith('.mkv')).map(n=>[n,new Uint8Array(readFileSync(`${fixtures}/${n}`))] as const)];
    expect(inputs.length).toBe(32);
    for(const [name,data] of inputs){
      const parsed=await openMatroskaFile(handle(data),{maxReadBytes:4096});
      expect(parsed.frames.map(f=>({stream:f.stream,offset:f.offset,size:f.size,pts:f.pts,duration:f.duration,key:f.key})),name).toEqual(naiveFrames(data));
    }
  });
  it('scores the probe as matroska_probe does',()=>{
    const header=(body:Uint8Array)=>Uint8Array.from([0x1a,0x45,0xdf,0xa3,0x80|body.length,...body]);
    expect(matroskaProbeScore(header(new TextEncoder().encode('xxmatroskaxx')))).toBe(100);
    expect(matroskaProbeScore(header(new TextEncoder().encode('webm')))).toBe(100);
    expect(matroskaProbeScore(header(new TextEncoder().encode('webx')))).toBe(50);
    // The probe buffer must hold the whole header unless its size is unknown.
    expect(matroskaProbeScore(header(new TextEncoder().encode('matroska')).subarray(0,10))).toBe(0);
    expect(matroskaProbeScore(Uint8Array.from([0x1a,0x45,0xdf,0xa3,0xff,...new TextEncoder().encode('..matroska')]))).toBe(100);
    expect(matroskaProbeScore(Uint8Array.from([0x1a,0x45,0xdf,0xa3,0x00,0,0,0,0,0,0,0,0]))).toBe(0);
    expect(matroskaProbeScore(new TextEncoder().encode('RIFF....WAVE'))).toBe(0);
  });
  it('maps codec IDs with av_strstart order and the BitDepth overrides',()=>{
    expect([8,16,24,32].map(d=>matroskaCodecOf('A_PCM/INT/LIT',d))).toEqual(['pcm_u8','pcm_s16le','pcm_s24le','pcm_s32le']);
    expect([8,16,24,32].map(d=>matroskaCodecOf('A_PCM/INT/BIG',d))).toEqual(['pcm_u8','pcm_s16be','pcm_s24be','pcm_s32be']);
    expect([32,64].map(d=>matroskaCodecOf('A_PCM/FLOAT/IEEE',d))).toEqual(['pcm_f32le','pcm_f64le']);
    expect(['A_FLAC','V_MPEG4/ISO/AVC','V_UNCOMPRESSED','V_VP9','A_OPUS','A_AAC','S_TEXT/UTF8'].map(id=>matroskaCodecOf(id,0))).toEqual(['flac','h264','rawvideo','vp9','opus','other','other']);
  });
  it('converts tags, languages and SeekHead targets into native metadata order',async()=>{
    const cases=new Map(acceptedMatroskaCases().map(c=>[c.name,c.data]));
    const tags=await openMatroskaFile(handle(cases.get('tags')!),{maxReadBytes:65536});
    expect(tags.metadata).toEqual([['title','Global Title'],['encoder','Lavf63.1.102'],['ARTIST','Someone'],['performer','Lead'],['track','7'],['COMMENT-ger','Hallo'],['COMMENT','Hello'],['COMMENT-eng','Hello'],['PARENT','p'],['PARENT/CHILD','c'],['ALBUM/TITLE','The Album']]);
    expect(tags.tracks[0]!.metadata).toEqual([['language','fre'],['title','Main Audio'],['TRACK_NOTE','tn'],['ENCODER','Lavc pcm_s16le']]);
    const late=await openMatroskaFile(handle(cases.get('seekhead-late-tags')!),{maxReadBytes:65536});
    // The SeekHead-referenced Tags after the clusters count; the unreferenced ones do not. A missing Language is "eng".
    expect(late.metadata).toEqual([['encoder','Lavf'],['LATE','seekhead']]);
    expect(late.tracks[0]!.metadata).toEqual([['language','eng']]);
  });
  it('reads headers with bounded requests and honours cancellation',async()=>{
    const data=acceptedMatroskaCases()[0]!.data,log:number[]=[];
    await openMatroskaFile(handle(data,log),{maxReadBytes:100});
    expect(log.length).toBeGreaterThan(0);expect(Math.max(...log)).toBeLessThanOrEqual(100);
    const controller=new AbortController();controller.abort(new Error('stop'));
    await expect(openMatroskaFile(handle(data),{maxReadBytes:100,signal:controller.signal})).rejects.toThrow('stop');
    await expect(openMatroskaFile(handle(data),{maxReadBytes:0})).rejects.toThrow(/Invalid Matroska read budget/);
    await expect(openMatroskaFile(handle(data),{maxReadBytes:4096,maxFrames:2})).rejects.toThrow(/frame index exceeds budget/);
    await expect(openMatroskaFile(handle(data),{maxReadBytes:4096,maxHeaderBytes:16})).rejects.toThrow(/header budget/);
  });
  it('refuses malformed and unsupported layouts with named errors',async()=>{
    const track=pcmTrack({number:1}),cluster=(...blocks:Uint8Array[])=>el(I.Cluster,uint(I.Timecode,0),...blocks);
    const expectError=async(data:Uint8Array,pattern:RegExp,code:string)=>{const error=await openMatroskaFile(handle(data),{maxReadBytes:4096}).then(()=>null,e=>e);expect(error,String(pattern)).toBeInstanceOf(MatroskaDemuxError);expect((error as MatroskaDemuxError).message).toMatch(pattern);expect((error as MatroskaDemuxError).code).toBe(code);};
    await expectError(new TextEncoder().encode('not an ebml file at all'),/EBML header parsing failed/,'invalid-data');
    await expectError(file({docType:'mkv2',tracks:[track],body:[]}),/Unknown EBML doctype 'mkv2'/,'unsupported');
    const good=file({tracks:[track],body:[cluster(simpleBlock(1,0,true,[pattern(64,1)]))]});
    await expectError(good.subarray(0,good.length-10),/Truncated/,'unsupported');
    await expectError(file({tracks:[track],body:[cluster(bin(I.SimpleBlock,Uint8Array.from([0x81,0,0,0x02,0x05,1])))]}),/Error parsing frame sizes/,'invalid-data');
    await expectError(file({tracks:[track],body:[cluster(bin(I.SimpleBlock,Uint8Array.from([0x81,0,0,0x04,0x02,1,2,3,4])))]}),/Error parsing frame sizes/,'invalid-data');
    await expectError(file({tracks:[track],body:[el(I.Cluster,simpleBlock(1,0,true,[pattern(8,1)]))]}),/before the cluster Timecode/,'unsupported');
    await expectError(file({tracks:[track],body:[el(I.Tracks,track)]}),/Several Matroska Tracks/,'unsupported');
    await expectError(file({tracks:[track],body:[cluster(simpleBlock(1,0,true,[pattern(8,1)])),el(I.Tracks,track)]}),/Several Matroska Tracks|Tracks after the first Cluster/,'unsupported');
    await expectError(Uint8Array.from([...file({tracks:[track],body:[]}).subarray(0,40),0x00]),/Invalid EBML number size tag 0x00|Truncated|extends beyond/,'invalid-data');
    const sizes=new Set(refusedMatroskaCases().map(c=>c.name));expect(sizes.size).toBe(10);
  });
  it('keeps the WAVEFORMATEXTENSIBLE_CHANNEL_MASK that matroska_parse_flac accepts',()=>{
    const comment=(entries:string[])=>{const body=entries.map(e=>new TextEncoder().encode(e));const size=8+body.reduce((n,b)=>n+4+b.length,0);const out=new Uint8Array(4+size),view=new DataView(out.buffer);out.set([0x84,size>>16,(size>>8)&255,size&255]);view.setUint32(4,0,true);view.setUint32(8,entries.length,true);let at=12;for(const b of body){view.setUint32(at,b.length,true);out.set(b,at+4);at+=4+b.length;}return out;};
    expect(flacChannelMask(comment(['WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x60f']))).toBe(0x60fn);
    expect(flacChannelMask(comment(['waveformatextensible_channel_mask=1551']))).toBe(1551n);
    expect(flacChannelMask(comment(['WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x3','WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x4']))).toBe(3n);
    expect(flacChannelMask(comment(['WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x40000']))).toBe(null);
    expect(flacChannelMask(comment(['WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0']))).toBe(null);
    expect(flacChannelMask(comment(['ENCODER=x']))).toBe(null);
  });
});

describe('Matroska packet clock',()=>{
  const ms={num:1n,den:1000n};
  it('restates av_add_stable',()=>{
    // Exact increments add directly; otherwise the value advances on the increment grid and keeps its remainder.
    expect(addStable(ms,46n,{num:23n,den:1000n})).toBe(69n);
    expect(addStable(ms,46n,{num:100n,den:44100n})).toBe(49n);
    expect(addStable(ms,0n,{num:1024n,den:44100n})).toBe(23n);
    expect(addStable(ms,7n,{num:1n,den:44100n})).toBe(7n);
  });
  it('reads FLAC complete-frame block sizes from the frame header',()=>{
    expect(flacFrameBlockSize(Uint8Array.from([0xff,0xf8,0xc9,0x08,0x00]))).toBe(4096);
    expect(flacFrameBlockSize(Uint8Array.from([0xff,0xf8,0x19,0x08,0x00]))).toBe(192);
    expect(flacFrameBlockSize(Uint8Array.from([0xff,0xf8,0x69,0x08,0xc2,0x80,0x63]))).toBe(100);
    expect(flacFrameBlockSize(Uint8Array.from([0xff,0xf8,0x79,0x08,0x00,0x01,0x00]))).toBe(257);
    expect(flacFrameBlockSize(Uint8Array.from([0x00,0xf8,0x79,0x08,0x00]))).toBe(0);
  });
  it('derives H.264 DTS from the reorder buffer find_stream_info establishes and the CLI first DTS',()=>{
    // I P B B with num_reorder_frames 2: the first two packets keep no DTS until ist_dts_update fills -2 frames.
    const stream:MatroskaTimingStream={kind:'video',codec:'h264',timeBase:ms,sampleRate:0,pcmFrameBytes:0,prefixBytes:0,avgFrameRate:{num:25n,den:1n},reorder:2};
    const pts=[0n,120n,40n,80n,240n,160n,200n,360n],frames=pts.map((p,i)=>({stream:0,offset:i*10,size:10,pts:p,duration:40n,key:i===0,position:0}));
    const parsed=pts.map((_,i)=>({key:i===0,pictType:i===0?1:i%3===1?2:3,blockSize:0}));
    const packets=matroskaDemuxClock(frames,parsed,[stream]);
    expect(packets.map(p=>p.dts)).toEqual([null,null,0n,40n,80n,120n,160n,200n]);
    const copied=matroskaCopyClock(packets,[stream],new Set([0]),{startUs:0n,videoDelay:[2]});
    expect(copied.map(p=>[p.dts,p.pts,p.flags])).toEqual([[-80n,0n,1],[-40n,120n,0],[0n,40n,0],[40n,80n,0],[80n,240n,0],[120n,160n,0],[160n,200n,0],[200n,360n,0]]);
    // Without reordering the DTS stays unknown for the first 7 decoded frames, then update_dts_from_pts sets DTS = PTS.
    const flat={...stream,reorder:0},ten=Array.from({length:10},(_,i)=>({stream:0,offset:i,size:1,pts:BigInt(i*40),duration:40n,key:i===0,position:0}));
    expect(matroskaDemuxClock(ten,ten.map(()=>({key:false,pictType:2,blockSize:0})),[flat]).map(p=>p.dts)).toEqual(ten.map(f=>f.pts));
    expect(matroskaDemuxClock(ten.slice(0,5),ten.slice(0,5).map(()=>({key:false,pictType:2,blockSize:0})),[flat]).map(p=>p.dts)).toEqual([null,null,null,null,null]);
  });
  it('interleaves by DTS with ties to the lower stream and drops leading non-keyframes',()=>{
    const v:MatroskaTimingStream={kind:'video',codec:'rawvideo',timeBase:ms,sampleRate:0,pcmFrameBytes:0,prefixBytes:0,avgFrameRate:{num:25n,den:1n}},a:MatroskaTimingStream={kind:'audio',codec:'pcm_s16le',timeBase:{num:1n,den:10000n},sampleRate:8000,pcmFrameBytes:2,prefixBytes:0,avgFrameRate:null};
    const frame=(stream:number,pts:bigint)=>({stream,frame:{stream,offset:0,size:2,pts,duration:1n,key:true,position:0},pts,dts:pts,duration:1n,flags:1});
    expect(interleaveByDts([frame(0,0n),frame(0,40n),frame(1,0n),frame(1,400n),frame(1,401n)],[v,a]).map(p=>[p.stream,p.dts])).toEqual([[0,0n],[1,0n],[0,40n],[1,400n],[1,401n]]);
    const h264:MatroskaTimingStream={...v,codec:'h264',reorder:0};
    const packets=[0n,40n,80n].map((pts,i)=>({stream:0,frame:{stream:0,offset:0,size:1,pts,duration:40n,key:i===1,position:0},pts,dts:pts,duration:40n,key:i===1}));
    expect(matroskaCopyClock(packets,[h264],new Set([0]),{startUs:0n,videoDelay:[0]}).map(p=>p.pts)).toEqual([40n,80n]);
  });
  it('reads h264_parser key_frame and pict_type from length-prefixed access units',async()=>{
    // The SPS (max_num_ref_frames 1) and PPS (one default reference) of the committed no-reorder fixture.
    const sets=createH264ParserSets(),fixture=await openMatroskaFile(handle(new Uint8Array(readFileSync(`${fixtures}/h264-noreorder-offset.mkv`))),{maxReadBytes:65536});
    const avc=parseAvcConfiguration(fixture.tracks[0]!.codecPrivate,1<<20,16);
    for(const unit of inspectH264AnnexB(avc.parameterSets,1<<26,16).units)recordH264ParameterSet(sets,unit.data);
    const unit=(...nals:number[][])=>Uint8Array.from(nals.flatMap(n=>[0,0,0,n.length,...n]));
    // Slice headers: first_mb_in_slice 0, slice_type (P 0, B 1, I 2), pic_parameter_set_id 0.
    const P=[0x41,0xe0],B=[0x01,0xa8],I=[0x41,0xb8],IDR=[0x65,0xb8];
    expect(parseH264AccessUnit(unit(IDR),4,sets)).toEqual({key:true,pictType:1,blockSize:0});
    expect(parseH264AccessUnit(unit(P),4,sets)).toEqual({key:false,pictType:2,blockSize:0});
    expect(parseH264AccessUnit(unit(B),4,sets)).toEqual({key:false,pictType:3,blockSize:0});
    // A non-IDR I slice with at most one reference is a key frame (the parser's heuristic).
    expect(parseH264AccessUnit(unit(I),4,sets)).toEqual({key:true,pictType:1,blockSize:0});
    // A recovery point SEI keys the following slice.
    expect(parseH264AccessUnit(unit([0x06,0x06,0x01,0xc4,0x80],P),4,sets)).toEqual({key:true,pictType:2,blockSize:0});
    expect(()=>parseH264AccessUnit(unit(P).subarray(0,5),4,sets)).toThrow(/Invalid H.264 NAL length/);
    expect(()=>parseH264AccessUnit(unit([0x41,0xd0]),4,sets)).toThrow(/missing parameter set/);
  });
});

describe('Matroska fixtures and backend routes',()=>{
  const budget={maxResidentBytes:1<<27,maxBufferBytes:1<<20,maxPendingPackets:16,maxCpuTimeMs:60000};
  const flac=new WebAssembly.Module(readFileSync('.build/codecs/flac/edge-flac.wasm')),h264=new WebAssembly.Module(loadH264Module());
  const backend=()=>createMediaBackend({flac:{module:flac},h264:{module:h264,maxMemoryBytes:67108864,maxPacketBytes:1048576,maxFrameBytes:4194304,maxDisplayBytes:16777216,maxNalUnits:16384}});
  async function run(data:Uint8Array,args:readonly string[],global:readonly string[]=[]){
    const outputs=new Map<string,Uint8Array>();let opens=0;
    const result=await new FFmpeg({backend:backend(),budget,filesystem:{async openRead(){return handle(data);},async openWrite(url){opens++;const chunks:Uint8Array[]=[];return {async write(bytes){chunks.push(bytes.slice());},async commit(){outputs.set(url,Uint8Array.from(chunks.flatMap(c=>[...c])));},async abort(){chunks.length=0;}};}}}).exec([...global,'-i','/in.mkv',...args,'/out']);
    return {result,output:outputs.get('/out')??null,opens};
  }
  it('keeps the committed reference files and matches their recorded listings and decodes',async()=>{
    const names=Object.keys(manifest.files);expect(names.length).toBe(14);let checked=0;
    for(const name of names){
      const entry=manifest.files[name]!,data=new Uint8Array(readFileSync(`${fixtures}/${name}.mkv`));
      expect([data.length,sha(data)],name).toEqual([entry.bytes,entry.sha256]);
      for(const format of ['framecrc','framemd5'] as const){const {result,output}=await run(data,['-map','0','-c','copy','-f',format]);expect(result.exitCode,name+format+JSON.stringify(result.diagnostics)).toBe(0);expect(sha(output!),name+format).toBe(entry.native[format]);checked++;}
      if(entry.native.wav){const {result,output}=await run(data,['-vn','-bitexact','-f','wav'],['-cpuflags','0']);expect(result.exitCode,name+JSON.stringify(result.diagnostics)).toBe(0);expect(sha(output!),name+' wav').toBe(entry.native.wav);checked++;}
      if(entry.native.rawvideo){const {result,output}=await run(data,['-an',...(name.startsWith('h264')?['-fps_mode','passthrough']:[]),'-f','rawvideo']);expect(result.exitCode,name+JSON.stringify(result.diagnostics)).toBe(0);expect(sha(output!),name+' rawvideo').toBe(entry.native.rawvideo);checked++;}
    }
    expect(checked).toBe(43);
  },120000);
  it('keeps every read within a small buffer budget',async()=>{
    const small={maxResidentBytes:1<<27,maxBufferBytes:128,maxPendingPackets:16,maxCpuTimeMs:60000};
    for(const [name,args,key,global] of [['h264-flac-pcm',['-map','0','-c','copy','-f','framemd5'],'framemd5',[]],['flac-51-48k',['-vn','-bitexact','-f','wav'],'wav',['-cpuflags','0']],['pcm-s24-mono-22k',['-vn','-bitexact','-f','wav'],'wav',['-cpuflags','0']]] as const){
      const data=new Uint8Array(readFileSync(`${fixtures}/${name}.mkv`)),lengths:number[]=[],chunks:Uint8Array[]=[];
      const result=await new FFmpeg({backend:backend(),budget:small,filesystem:{async openRead(){return handle(data,lengths);},async openWrite(){return {async write(bytes){expect(bytes.length).toBeLessThanOrEqual(128);chunks.push(bytes.slice());},async commit(){},async abort(){}};}}}).exec([...global,'-i','/in.mkv',...args,'/out']);
      expect(result.exitCode,name+JSON.stringify(result.diagnostics)).toBe(0);expect(Math.max(...lengths),name).toBeLessThanOrEqual(128);
      expect(sha(Uint8Array.from(chunks.flatMap(c=>[...c]))),name).toBe(manifest.files[name]!.native[key]);
    }
  },60000);
  it('refuses unsupported inputs and options before any output is opened',async()=>{
    for(const c of refusedMatroskaCases()){
      const {result,opens}=await run(c.data,['-map','0','-c','copy','-f','framecrc']);
      expect(result.exitCode,c.name).not.toBe(0);expect(result.diagnostics.at(-1)?.message,c.name).toMatch(c.message);expect(opens,c.name).toBe(0);
    }
    const pcm=new Uint8Array(readFileSync(`${fixtures}/pcm-s16-stereo-8k.mkv`)),video=new Uint8Array(readFileSync(`${fixtures}/h264-reorder1-pcm.mkv`)),tagged=new Uint8Array(readFileSync(`${fixtures}/pcm-tagged-8k.mkv`));
    const refusals:[Uint8Array,string[],RegExp][]=[
      [pcm,['-c','copy','-f','wav'],/requires -f framecrc or framemd5/],
      [pcm,['-ss','0.1','-c','copy','-f','framecrc'],/Unsupported output option for Matroska stream copy: -ss/],
      [pcm,['-t','0.1','-f','wav'],/-t on decoded Matroska input is not implemented/],
      [pcm,['-af','volume=0.5','-f','wav'],/Audio filters on decoded Matroska input/],
      [pcm,['-f','framecrc'],/Decoded Matroska audio to framecrc/],
      [pcm,['-frames:a','2','-f','wav'],/-frames on decoded Matroska audio/],
      [tagged,['-bitexact','-f','wav'],/Input metadata for the WAV muxer/],
      [video,['-map','0','-frames:v','2','-c','copy','-f','framecrc'],/-frames with more than one copied Matroska stream/],
      [video,['-map','0','-f','framecrc'],/Decoding more than one Matroska stream/],
      [video,['-an','-f','rawvideo'],/passthrough frame timing/],
      [video,['-filter_complex','[0:v]hflip[o]','-map','[o]','-f','rawvideo'],/-filter_complex graphs/],
      [video,['-map','0:s','-c','copy','-f','framecrc'],/Unsupported Matroska stream mapping|matches no streams/],
      [pcm,['-c:a','pcm_s16le','-bitexact','-f','matroska'],/Decoded Matroska audio to Matroska output/],
      [pcm,['-bitexact','-f','flac'],/Decoded Matroska audio to FLAC output/],
      [pcm,['-c:a','pcm_s16le','-bitexact','-f','avi'],/Decoded Matroska audio to AVI output/],
      [video,['-vn','-c:a','pcm_s16le','-bitexact','-f','matroska'],/Decoded Matroska audio to Matroska output/],
      [video,['-f','null'],/Decoding more than one Matroska stream/],
    ];
    for(const [data,args,pattern] of refusals){const {result,opens}=await run(data,args);expect(result.exitCode,args.join(' ')).not.toBe(0);expect(result.diagnostics.at(-1)?.message,args.join(' ')).toMatch(pattern);expect(opens,args.join(' ')).toBe(0);}
    // null has a default audio codec: audio-only input decodes its audio stream and opens no file.
    const nulled=await run(pcm,['-f','null']);
    expect([nulled.result.exitCode,nulled.result.diagnostics,nulled.opens]).toEqual([0,[],0]);
    const none=await run(pcm,['-an','-c','copy','-f','framecrc']);
    expect([none.result.exitCode,none.result.diagnostics.at(-1)?.message,none.opens]).toEqual([234,'Output file does not contain any stream',0]);
  },60000);
  it('aborts the output on cancellation and keeps nothing',async()=>{
    const data=new Uint8Array(readFileSync(`${fixtures}/h264-reorder2.mkv`)),controller=new AbortController();let aborted=0,commits=0;
    const filesystem={async openRead(){return {size:BigInt(data.length),async readAt(offset:bigint,length:number){if(offset>2000n)controller.abort(new Error('cancelled by test'));return data.slice(Number(offset),Number(offset)+length);}};},async openWrite(){return {async write(){},async commit(){commits++;},async abort(){aborted++;}};}};
    const result=await new FFmpeg({backend:backend(),budget,filesystem}).exec(['-i','/in.mkv','-c','copy','-f','framecrc','/out'],{signal:controller.signal});
    expect(result.exitCode).not.toBe(0);expect(commits).toBe(0);expect(aborted).toBeLessThanOrEqual(1);
    void block;void str;
  });
});
