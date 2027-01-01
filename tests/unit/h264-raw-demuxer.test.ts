import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ReadHandle,VirtualFileSystem,WriteHandle} from '@edge-ffmpeg/core';
import {H264RawInput,H264_RAW_TIME_BASE,annexBToLengthPrefixed,createDecodedFrameClock,createDtsEstimator,createMediaBackend,h264ProbeScore,h264RawFramerate,isomAvcConfiguration,probeH264RawInput} from '@edge-ffmpeg/avformat';
import type {H264RawStreamInfo} from '@edge-ffmpeg/avformat';

// ---- Independent naive restatements ----
// h264dec.c h264_probe, with the bit reader over a string of bits (the zero probe padding appended).
function naiveProbe(buf:Uint8Array):number{
  const refZero:Record<number,number>={0:2,5:-1,6:1,7:-1,8:-1,9:1,10:1,11:1,12:1,13:-1,14:2,15:2,16:2,17:2,18:2,19:0};
  for(let t=20;t<32;t++)refZero[t]=2;
  let sps=0,pps=0,idr=0,res=0,sli=0;const spsIds=new Set<number>(),ppsIds=new Set<number>();
  // The header byte at i follows the three bytes 00 00 01 (the 32-bit code starts at all ones, so i >= 3).
  for(let i=3;i+2<buf.length;i++){
    if(buf[i-3]!==0||buf[i-2]!==0||buf[i-1]!==1)continue;
    const at=i,header=buf[at]!,refIdc=(header>>5)&3,type=header&31;
    if(header&0x80)return 0;
    const rule=refZero[type]??0;
    if(rule===1&&refIdc)return 0;
    if(rule===-1&&!refIdc)return 0;
    if(rule===2&&!(header===0&&!buf[at+1]&&!buf[at+2]))res++;
    let bits='';for(let k=at+1;k<buf.length;k++)bits+=buf[k]!.toString(2).padStart(8,'0');bits+='0'.repeat(256);
    let p=0;const take=(n:number)=>{const v=parseInt(bits.slice(p,p+n)||'0',2);p+=n;return v;};
    const ue=()=>{let z=0;while(z<31&&bits[p+z]==='0')z++;p+=z;return (take(z+1)-1)>>>0;};
    if(type===1||type===5){ue();if(ue()>9)return 0;const id=ue();if(id>256)return 0;if(ppsIds.has(id)){if(type===1)sli++;else idr++;}}
    else if(type===7){p+=14;if(take(2))return 0;p+=8;const id=ue();if(id>32)return 0;spsIds.add(id);sps++;}
    else if(type===8){const id=ue();if(id>256)return 0;const s=ue();if(s>32)return 0;if(spsIds.has(s)){ppsIds.add(id);pps++;}}
  }
  return sps&&pps&&(idr||sli>3)&&res<sps+pps+idr?51:0;
}
// nal.c + avc.c: hex-string splitting on start codes, then an avcC built field by field.
function naiveUnits(buf:Uint8Array):number[][]{
  const hex=[...buf].map(b=>b.toString(16).padStart(2,'0')).join(''),units:number[][]=[];
  const starts:number[]=[];for(let i=0;i+2<buf.length;i++)if(hex.slice(2*i,2*i+6)==='000001')starts.push(i);
  for(let k=0;k<starts.length;k++){
    let begin=starts[k]!+3,end=k+1<starts.length?starts[k+1]!:buf.length;
    while(begin<end&&buf[begin]===0)begin++;
    while(end>begin&&buf[end-1]===0)end--;
    if(begin<end)units.push([...buf.subarray(begin,end)]);
  }
  return units;
}
function naiveLengthPrefixed(buf:Uint8Array):number[]{return naiveUnits(buf).flatMap(unit=>[unit.length>>>24&255,unit.length>>>16&255,unit.length>>>8&255,unit.length&255,...unit]);}
function naiveAvcc(extradata:Uint8Array):number[]{
  const units=naiveUnits(extradata),sps=units.filter(u=>(u[0]!&31)===7),pps=units.filter(u=>(u[0]!&31)===8),first=sps[0]!;
  const out=[1,first[1]!,first[2]!,first[3]!,255,0xe0|sps.length];
  for(const unit of sps)out.push(unit.length>>8,unit.length&255,...unit);
  out.push(pps.length);for(const unit of pps)out.push(unit.length>>8,unit.length&255,...unit);
  // High profiles append chroma_format_idc 1 and 8-bit depths for the 4:2:0 8-bit corpus, and no SPS extensions.
  if(![66,77,88].includes(first[1]!))out.push(0xfd,0xf8,0xf8,0);
  return out;
}

interface Row {id:string;packets:string[];initialReorderDelay:number}
const corpus=(JSON.parse(readFileSync('compat/behavior-specs/h264/cases.json','utf8')) as Row[]).filter(row=>!row.id.startsWith('hd-'));
// The poc-mmco-b-N--1-M streams have no VUI bitstream_restriction: their has_b_frames comes from the unported decoder reorder heuristic.
const supported=corpus.filter(row=>!/-b-\d--1-/.test(row.id));
const bytesOf=(row:Row)=>new Uint8Array(Buffer.concat(row.packets.map(p=>Buffer.from(p,'base64'))));
const reader=(bytes:Uint8Array):ReadHandle=>({size:BigInt(bytes.length),readAt:async(offset,length)=>bytes.slice(Number(offset),Number(offset)+length)});
const signal=new AbortController().signal;
async function open(bytes:Uint8Array,framerate={num:25n,den:1n}){return H264RawInput.open(reader(bytes),{framerate,maxReadBytes:65536,signal,probeScore:51});}

describe('h264_probe',()=>{
  it('scores every corpus stream 51 like the naive restatement, and agrees on truncated and corrupted buffers',()=>{
    let checked=0;
    for(const row of corpus){
      const bytes=bytesOf(row);
      expect(h264ProbeScore(bytes),row.id).toBe(51);
      for(const cut of [8,24,40,64,200,bytes.length>>1]){const part=bytes.subarray(0,Math.min(cut,bytes.length));expect(h264ProbeScore(part),`${row.id} ${cut}`).toBe(naiveProbe(part));checked++;}
      // A forbidden bit, a reserved_zero_2bits violation and a non-zero ref_idc on an SEI each end the probe at zero.
      for(const [offset,value] of [[4,0x80],[6,0x41],[4,0x66]] as const){const copy=bytes.slice();copy[offset]=value;expect(h264ProbeScore(copy),`${row.id} ${offset}`).toBe(naiveProbe(copy));checked++;}
    }
    expect(checked).toBeGreaterThan(500);
  });
  it('rejects data without SPS, PPS and an IDR (or four slices)',()=>{
    expect(h264ProbeScore(new Uint8Array(0))).toBe(0);
    expect(h264ProbeScore(new Uint8Array(4096))).toBe(0);
    expect(h264ProbeScore(Uint8Array.of(0,0,1,0x67,0x4d,0,10,0x80))).toBe(0);
  });
  it('retries the probe buffer sizes up to the end of a short input',async()=>{
    const bytes=bytesOf(corpus.find(row=>row.id==='poc-0')!);
    expect(await probeH264RawInput(reader(bytes),signal)).toBe(51);
    expect(await probeH264RawInput(reader(new Uint8Array(5000)),signal)).toBe(0);
  });
});

describe('Annex B to ISO BMFF',()=>{
  it('matches the naive NAL length conversion and avcC on every corpus packet and extradata',async()=>{
    let packets=0;
    for(const row of supported){
      for(const packet of row.packets){const data=new Uint8Array(Buffer.from(packet,'base64'));expect([...annexBToLengthPrefixed(data)]).toEqual(naiveLengthPrefixed(data));packets++;}
      const input=await open(bytesOf(row));
      expect([...isomAvcConfiguration(input.info.stream.extradata)],row.id).toEqual(naiveAvcc(input.info.stream.extradata));
    }
    expect(packets).toBeGreaterThan(700);
    // Leading junk zeros, a four-byte start code and trailing zero bytes are dropped around each unit.
    expect([...annexBToLengthPrefixed(Uint8Array.of(0,0,0,0,1,9,0xf0,0,0,0,0,1,6,5,0,0))]).toEqual([0,0,0,2,9,0xf0,0,0,0,2,6,5]);
    // Extradata already in avcC form is copied.
    expect([...isomAvcConfiguration(Uint8Array.of(1,77,64,10,255,225,0))]).toEqual([1,77,64,10,255,225,0]);
    expect(()=>isomAvcConfiguration(Uint8Array.of(0,0,1,0x68,1,2,3))).toThrow(/SPS and a PPS/);
  });
});

describe('raw H.264 demuxing',()=>{
  it('splits every corpus stream into its access units with exact positions, key flags and 1/1200000 durations',async()=>{
    let checked=0;
    for(const row of supported){
      const input=await open(bytesOf(row)),packets=[];for await(const packet of input.packets())packets.push(packet);
      expect(packets.map(p=>Buffer.from(p.data).toString('base64')),row.id).toEqual(row.packets);
      let pos=0;for(const packet of packets){expect(packet.pos).toBe(pos);pos+=packet.data.length;expect(packet.pts).toBe(-(1n<<63n));expect(packet.dts).toBe(-(1n<<63n));expect(packet.duration).toBe(48000n);}
      expect(packets[0]!.flags&1,row.id).toBe(1);
      expect(input.info.stream.timeBase).toEqual(H264_RAW_TIME_BASE);
      expect(input.info.stream.hasBFrames,row.id).toBe(Math.max(row.initialReorderDelay,input.info.stream.hasBFrames));
      checked++;
    }
    expect(checked).toBe(supported.length);expect(checked).toBe(64);
  });
  it('takes avg_frame_rate from -framerate, r_frame_rate from the SPS timing or the time base, and 1-tick durations after max_ts_probe',async()=>{
    const legacy=bytesOf(corpus.find(row=>row.id==='legacy-cavlc-0')!),long=new Uint8Array(Buffer.concat(Array.from({length:12},()=>Buffer.from(legacy))));
    let input=await open(long),durations:bigint[]=[];for await(const packet of input.packets())durations.push(packet.duration);
    expect(input.info.stream.rFrameRate).toEqual({num:1200000n,den:1n});
    expect(durations.length).toBe(72);expect(durations.slice(0,50).every(d=>d===48000n)).toBe(true);expect(durations.slice(50).every(d=>d===1n)).toBe(true);
    input=await open(long,{num:30000n,den:1001n});durations=[];for await(const packet of input.packets())durations.push(packet.duration);
    expect(input.info.stream.avgFrameRate).toEqual({num:30000n,den:1001n});expect(durations[0]).toBe(40040n);
    // With -framerate 5 max_analyze_duration (5 s of nb_frames / avg_frame_rate) ends the analysis after 26 packets.
    input=await open(long,{num:5n,den:1n});durations=[];for await(const packet of input.packets())durations.push(packet.duration);
    expect(durations.filter(d=>d===240000n).length).toBe(26);
    const moving=await open(bytesOf(corpus.find(row=>row.id==='moving-main-cabac-spatial-normal')!),{num:30n,den:1n});
    expect(moving.info.stream.rFrameRate).toEqual({num:50n,den:1n});expect(moving.info.stream.codecFrameRate).toEqual({num:25n,den:1n});expect(moving.info.stream.hasBFrames).toBe(2);
    for await(const packet of moving.packets())expect(packet.duration).toBe(48000n);
  });
  it('refuses streams whose parameters depend on unported decoder heuristics or parser paths',async()=>{
    const noRestriction=bytesOf(corpus.find(row=>row.id==='poc-mmco-b-0--1-0')!);
    await expect(open(noRestriction)).rejects.toThrow(/bitstream_restriction/);
    await expect(open(new Uint8Array(64))).rejects.toThrow(/codec parameters/);
    await expect(open(bytesOf(corpus[0]!),{num:0n,den:1n})).rejects.toThrow(/framerate/);
    const input=await open(bytesOf(corpus[0]!));for await(const packet of input.packets())void packet;
    await expect((async()=>{for await(const packet of input.packets())void packet;})()).rejects.toThrow(/once/);
  });
});

describe('CLI timestamps of a raw H.264 input',()=>{
  const stream=(hasBFrames:number,avg:{num:bigint;den:bigint},codec={num:0n,den:1n}):H264RawStreamInfo=>({hasBFrames,avgFrameRate:avg,codecFrameRate:codec} as unknown as H264RawStreamInfo);
  const packet=(duration:bigint)=>({data:new Uint8Array(0),pts:-(1n<<63n),dts:-(1n<<63n),duration,flags:0,pos:0});
  it('ist_dts_update starts at -video_delay/avg_frame_rate (truncated double) and adds rescaled durations',()=>{
    for(const [delay,avg] of [[0,{num:25n,den:1n}],[2,{num:25n,den:1n}],[2,{num:30000n,den:1001n}],[4,{num:24000n,den:1001n}],[1,{num:7n,den:1n}]] as const){
      const estimate=createDtsEstimator(stream(delay,avg));
      const origin=Math.trunc(-(delay*1e6)/(Number(avg.num)/Number(avg.den)));let expected=BigInt(origin);
      for(const duration of [48000n,48000n,40040n,1n,1n,7n]){
        expect(estimate(packet(duration))).toBe(expected);
        // av_rescale_q(duration, 1/1200000, 1/1000000) with round-to-nearest, halves away from zero.
        const scaled=duration*10n,q=scaled/12n,r=scaled%12n;expected+=r*2n>=12n?q+1n:q;
      }
    }
  });
  it('decoded frames without timestamps step by the codec duration, else the first estimate',()=>{
    let clock=createDecodedFrameClock(stream(0,{num:25n,den:1n},{num:25n,den:1n}));
    expect([clock(1n),clock(48000n),clock(1n)]).toEqual([0n,48000n,96000n]);
    clock=createDecodedFrameClock(stream(0,{num:30n,den:1n}));
    expect([clock(40000n),clock(1n),clock(1n),clock(0n)]).toEqual([0n,40000n,80000n,120000n]);
    clock=createDecodedFrameClock(stream(0,{num:30n,den:1n}));
    expect([clock(0n),clock(0n),clock(0n)]).toEqual([0n,1n,2n]);
  });
  it('parses -framerate like av_parse_video_rate and refuses what av_opt_set refuses (EINVAL)',()=>{
    const file=(value:string)=>({url:'/a.h264',options:[{name:'-framerate',value}]});
    expect(h264RawFramerate({url:'/a.h264',options:[]})).toEqual({num:25n,den:1n});
    expect(h264RawFramerate(file('ntsc'))).toEqual({num:30000n,den:1001n});
    expect(h264RawFramerate(file('12.5'))).toEqual({num:25n,den:2n});
    for(const bad of ['0','-5','abc'])expect(()=>h264RawFramerate(file(bad))).toThrow(expect.objectContaining({exitCode:234,message:`Unable to parse "framerate" option value "${bad}" as video rate`}));
  });
});

// ---- The backend route with an in-memory filesystem ----
function memoryFileSystem(files:Record<string,Uint8Array>){
  const written=new Map<string,Uint8Array>(),opened:string[]=[];
  const filesystem:VirtualFileSystem={
    async openRead(path){const data=files[path];if(!data)throw new Error('ENOENT '+path);return reader(data);},
    async outputExists(path){return written.has(path)||path in files;},
    async openWrite(path):Promise<WriteHandle>{opened.push(path);const parts:Uint8Array[]=[];return {async write(chunk){parts.push(chunk.slice());},async commit(){written.set(path,new Uint8Array(Buffer.concat(parts)));},async abort(){}};},
  };
  return {filesystem,written,opened};
}
const budget={maxResidentBytes:64*1024*1024,maxBufferBytes:65536,maxPendingPackets:16,maxCpuTimeMs:60000};
async function exec(files:Record<string,Uint8Array>,argv:string[]){const fs=memoryFileSystem(files);const result=await new FFmpeg({filesystem:fs.filesystem,backend:createMediaBackend(),budget}).exec(argv);return {result,...fs};}

describe('raw H.264 command routing',()=>{
  const legacy=bytesOf(corpus.find(row=>row.id==='legacy-cavlc-0')!),bframes=bytesOf(corpus.find(row=>row.id==='poc-0')!);
  it('copies a declared or .h264/.264/.avc-named input to framecrc, mp4, matroska, mpegts and h264 outputs',async()=>{
    for(const [input,argv] of [['/in.bin',['-f','h264']],['/in.h264',[]],['/in.264',[]],['/in.AVC',[]]] as const){
      for(const [output,args] of [['/o.crc',['-c','copy','-f','framecrc']],['/o.mp4',['-c','copy']],['/o.mkv',['-c:v','copy','-bitexact']],['/o.ts',['-vcodec','copy']],['/o.h264',['-c','copy']]] as const){
        const {result,written}=await exec({[input]:legacy},[...argv,'-i',input,...args,output]);
        expect(result.exitCode,`${input} ${output} ${JSON.stringify(result.diagnostics)}`).toBe(0);
        expect(written.get(output)!.length).toBeGreaterThan(0);
      }
    }
    // The raw h264 muxer writes the Annex B packets back unchanged.
    const {written}=await exec({'/in.h264':legacy},['-i','/in.h264','-c','copy','/o.h264']);
    expect(Buffer.from(written.get('/o.h264')!).equals(Buffer.from(legacy))).toBe(true);
    // framecrc copy: 1/1200000, dts from 0 in 48000 steps, pts = dts (no video delay).
    const crc=new TextDecoder().decode((await exec({'/in.h264':legacy},['-i','/in.h264','-c','copy','-f','framecrc','-bitexact','/o.crc'])).written.get('/o.crc'));
    expect(crc).toContain('#tb 0: 1/1200000\n');expect(crc).toContain('\n0,      48000,      48000,    48000,      280, ');
  });
  it('reproduces the muxers’ reactions to a missing pts with a video delay, without creating output',async()=>{
    const mkv=await exec({'/in.h264':bframes},['-i','/in.h264','-c','copy','-bitexact','/o.mkv']);
    expect(mkv.result.exitCode).toBe(234);expect(mkv.opened).toEqual([]);
    const ts=await exec({'/in.h264':bframes},['-i','/in.h264','-c','copy','/o.ts']);
    expect(ts.result.exitCode).toBe(183);expect(ts.opened).toEqual([]);
    const crc=new TextDecoder().decode((await exec({'/in.h264':bframes},['-i','/in.h264','-c','copy','-f','framemd5','/o.md5'])).written.get('/o.md5'));
    expect(crc).toContain('\n0,     -48000, -9223372036854775808,    48000,      417, ');
  });
  it('refuses unsupported options, outputs and inputs before any output opens',async()=>{
    const cases:[string[],RegExp|number][]=[
      [['-f','h264','-framerate','abc','-i','/in.h264','-c','copy','/o.mp4'],234],
      [['-f','h264','-ss','1','-i','/in.h264','-c','copy','/o.mp4'],/seeking/],
      [['-f','h264','-r','30','-i','/in.h264','-c','copy','/o.mp4'],/-framerate/],
      [['-f','h264','-i','/in.h264','/o.mp4'],/stream copy/],
      [['-f','h264','-i','/in.h264','-c','copy','/o.mkv'],/bitexact/],
      [['-f','h264','-i','/in.h264','-c','copy','/o.webm'],/WebM/],
      [['-f','h264','-i','/in.h264','-c','copy','/o.avi'],/implemented for/],
      [['-f','h264','-i','/in.h264','-c','copy','-vn','/o.mp4'],234],
      [['-f','h264','-i','/in.h264','-c','copy','-map','0:a','/o.mp4'],234],
      [['-f','h264','-i','/in.h264','-c','copy','-movflags','faststart','/o.mp4'],/option/],
      [['-f','h264','-i','/in.h264','-c:v','libx264','-f','framecrc','/o.crc'],/encoder/],
      [['-f','h264','-i','/nonvui.h264','-c','copy','-f','framecrc','/o.crc'],/bitstream_restriction/],
      [['-f','h264','-i','/zero.h264','-c','copy','-f','framecrc','/o.crc'],/codec parameters/],
      [['-f','h264','-i','/in.h264','-f','framemd5','/o.md5'],/H264 codec module/],
      // A two-frame delay origin at 1 fps puts the end of a 25 fps SPS-timed track before zero: the MOV-family writer refuses it.
      [['-framerate','1','-i','/moving.h264','-c','copy','/o.mp4'],/MP4 mux track timing/],
    ];
    const files={'/moving.h264':bytesOf(corpus.find(row=>row.id==='moving-main-cabac-spatial-normal')!),'/in.h264':legacy,'/nonvui.h264':bytesOf(corpus.find(row=>row.id==='poc-mmco-b-1--1-1')!),'/zero.h264':new Uint8Array(3000)};
    for(const [argv,expected] of cases){
      const {result,opened}=await exec(files,argv);
      if(typeof expected==='number')expect(result.exitCode,argv.join(' ')).toBe(expected);
      else{expect(result.exitCode,argv.join(' ')).not.toBe(0);expect(JSON.stringify(result.diagnostics),argv.join(' ')).toMatch(expected);}
      expect(opened,argv.join(' ')).toEqual([]);
    }
  });
  it('leaves filter graphs on raw H.264 input to the filter backends',async()=>{
    for(const argv of [['-f','h264','-i','/in.h264','-vf','null','-f','framecrc','/o.crc'],['-i','/in.h264','-filter:v','null','-f','framecrc','/o.crc'],['-filter_complex','[0:v]null','-f','h264','-i','/in.h264','-f','framecrc','/o.crc']]){
      const {result,opened}=await exec({'/in.h264':legacy},argv);
      expect(result.exitCode,argv.join(' ')).not.toBe(0);expect(opened).toEqual([]);expect(JSON.stringify(result.diagnostics)).not.toMatch(/raw H\.264/);
    }
  });
  it('leaves an undeclared .h264 name that the h264 probe rejects to the other routes',async()=>{
    const {result,opened}=await exec({'/in.h264':new Uint8Array(3000)},['-i','/in.h264','-c','copy','-f','framecrc','/o.crc']);
    expect(result.exitCode).not.toBe(0);expect(opened).toEqual([]);
    expect(JSON.stringify(result.diagnostics)).not.toMatch(/raw H\.264/i);
  });
});
