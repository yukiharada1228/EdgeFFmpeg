import {describe,expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ReadHandle,VirtualFileSystem,WriteHandle} from '@edge-ffmpeg/core';
import {HevcBitstreamFilterError,HevcMp4ToAnnexB,HevcParserCore,hevcNeedsMp4ToAnnexB,hevcPacketSplit} from '@edge-ffmpeg/avcodec';
import {HevcRawInput,createHevcDtsEstimator,createMediaBackend,hevcProbeScore,hevcRawFramerate,isHevcRawOutput,isomHvcConfiguration,probeHevcRawInput} from '@edge-ffmpeg/avformat';
import {hevcFixture,loadHevcFixtures} from '../helpers/hevc-fixtures.js';

const names=loadHevcFixtures(),raw=names.filter(name=>name.endsWith('.hevc'));
const reader=(data:Uint8Array):ReadHandle=>({size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+length);}});
const signal=new AbortController().signal;

// ---- Independent naive restatements ----
// hevcdec.c hevc_probe over a hex string: every 00 00 01 followed by two header bytes.
function naiveProbe(buf:Uint8Array):number{
  let vps=0,sps=0,pps=0,irap=0;
  for(let i=3;i<buf.length;i++){
    if(buf[i-3]!==0||buf[i-2]!==0||buf[i-1]!==1)continue;
    const h0=buf[i]!,h1=i+1<buf.length?buf[i+1]!:-1;
    if(h1<0)break;
    if(h0&0x81)return 0;
    if(h1&0xf8)return 0;
    const type=h0>>1;
    if(type===32)vps++;else if(type===33)sps++;else if(type===34)pps++;else if(type>=16&&type<=21)irap++;
  }
  return vps&&sps&&pps&&irap?51:0;
}
// Access units as hevc_find_frame_end defines them, restated over the list of start codes: a unit starts at the start code
// (with a preceding zero byte) of the NAL that opens the next picture once a first slice has been seen.
function naiveAccessUnits(buf:Uint8Array):{pos:number;size:number;key:boolean}[]{
  const starts:number[]=[];for(let i=0;i+4<buf.length;i++)if(buf[i]===0&&buf[i+1]===0&&buf[i+2]===1)starts.push(i);
  const cuts:number[]=[0];let inPicture=false;
  for(const at of starts){
    const type=(buf[at+3]!>>1)&0x3f,layer=((buf[at+3]!&1)<<5)|(buf[at+4]!>>3);
    if(layer>0)continue;
    const opener=type>=32&&type<=37||type===39||type>=41&&type<=44||type>=48&&type<=55;
    const vcl=type<=9||type>=16&&type<=21,first=vcl&&at+5<buf.length&&(buf[at+5]!>>7)===1;
    if(opener){if(inPicture){cuts.push(at>0&&buf[at-1]===0?at-1:at);inPicture=false;}}
    else if(first){if(inPicture)cuts.push(at>0&&buf[at-1]===0?at-1:at);inPicture=true;}
  }
  cuts.push(buf.length);
  return cuts.slice(0,-1).map((pos,k)=>{
    const unit=buf.subarray(pos,cuts[k+1]);let key=false;
    for(let i=0;i+3<unit.length;i++)if(unit[i]===0&&unit[i+1]===0&&unit[i+2]===1){const type=(unit[i+3]!>>1)&0x3f;if(type<=9||type>=16&&type<=21){key=type>=16;break;}}
    return {pos,size:cuts[k+1]!-pos,key};
  });
}
// hevc_mp4toannexb restated: two passes over [size][NAL] entries with plain arrays.
function naiveFilter(extradata:Uint8Array,packet:Uint8Array):number[]|'error'|'pass'{
  if(extradata.length<23||extradata[0]===0&&extradata[1]===0&&(extradata[2]===1||extradata[2]===0&&extradata[3]===1))return 'pass';
  const lengthSize=(extradata[21]!&3)+1,arrays=extradata[22]!;let p=23;const ps:number[]=[];
  for(let a=0;a<arrays;a++){
    const type=(extradata[p]??0)&0x3f,count=((extradata[p+1]??0)<<8)|(extradata[p+2]??0);p+=3;
    if(![32,33,34,39,40].includes(type))return 'error';
    for(let n=0;n<count;n++){const len=((extradata[p]??0)<<8)|(extradata[p+1]??0);p+=2;if(!len||len>extradata.length-p)return 'error';ps.push(0,0,0,1,...extradata.subarray(p,p+len));p+=len;}
  }
  const units:{type:number;data:number[]}[]=[];let q=0;
  while(q<packet.length){
    if(packet.length-q<lengthSize)return 'error';
    let size=0;for(let i=0;i<lengthSize;i++)size=size*256+packet[q++]!;
    if(size<2||size>packet.length-q)return 'error';
    units.push({type:(packet[q]!>>1)&0x3f,data:[...packet.subarray(q,q+size)]});q+=size;
  }
  const firstIrap=units.findIndex(unit=>unit.type>=16&&unit.type<=23);
  const seen=firstIrap>=0&&units.slice(0,firstIrap+1).some(unit=>unit.type>=32&&unit.type<=34);
  const out:number[]=[];let gotIrap=false,gotPs=false;
  for(const unit of units){
    const irap=unit.type>=16&&unit.type<=23,isPs=seen&&unit.type>=32&&unit.type<=34;
    if((irap||isPs)&&!gotIrap&&!gotPs)out.push(...ps);
    gotIrap||=irap;gotPs||=isPs;
    out.push(0,0,0,1,...unit.data);
  }
  return out;
}

describe('hevc_probe',()=>{
  it('matches a naive restatement on every fixture, truncations and corruptions',()=>{
    let seed=7;const random=()=>(seed=(seed*1103515245+12345)>>>0)/2**32;
    for(const name of raw){
      const data=hevcFixture(name);
      expect(hevcProbeScore(data),name).toBe(51);
      for(const cut of [0,1,3,5,16,40,80,120,data.length-1])expect(hevcProbeScore(data.subarray(0,cut)),`${name} ${cut}`).toBe(naiveProbe(data.subarray(0,cut)));
      for(let k=0;k<60;k++){const copy=data.slice(0,Math.min(data.length,400));for(let j=0;j<3;j++)copy[Math.floor(random()*copy.length)]=Math.floor(random()*256);expect(hevcProbeScore(copy),name).toBe(naiveProbe(copy));}
    }
  });
  it('probes with av_probe_input_buffer2 sizes and refuses other data',async()=>{
    expect(await probeHevcRawInput(reader(hevcFixture('main-b0.hevc')),signal)).toBe(51);
    expect(await probeHevcRawInput(reader(new Uint8Array(5000)),signal)).toBe(0);
    expect(await probeHevcRawInput(reader(hevcFixture('main-b0.mp4')),signal)).toBe(0);
  });
});

describe('raw HEVC demuxing',()=>{
  it('splits access units, positions and key flags as a naive restatement of hevc_find_frame_end does',async()=>{
    for(const name of raw){
      const data=hevcFixture(name),input=await HevcRawInput.open(reader(data),{framerate:{num:25n,den:1n},maxReadBytes:65536,signal,probeScore:51});
      const packets:{pos:number;size:number;key:boolean}[]=[];
      for await(const packet of input.packets())packets.push({pos:packet.pos,size:packet.data.length,key:(packet.flags&1)===1});
      expect(packets,name).toEqual(naiveAccessUnits(data));
      expect(packets.reduce((n,p)=>n+p.size,0),name).toBe(data.length);
    }
  });
  it('reports the decoder-exported stream parameters',async()=>{
    const open=async(name:string,framerate={num:25n,den:1n})=>(await HevcRawInput.open(reader(hevcFixture(name)),{framerate,maxReadBytes:4096,signal,probeScore:51})).info.stream;
    const b4=await open('main-b4.hevc');expect([b4.width,b4.height,b4.hasBFrames,b4.profile,b4.sps.pixFmt]).toEqual([64,48,2,1,'yuv420p']);
    expect(b4.rFrameRate).toEqual({num:25n,den:1n});expect(b4.codecFrameRate).toEqual({num:25n,den:1n});
    const crop=await open('main10-crop.hevc');expect([crop.width,crop.height,crop.sps.width,crop.sps.height,crop.profile,crop.sps.pixFmt,crop.hasBFrames]).toEqual([66,50,72,56,2,'yuv420p10le',0]);
    expect((await open('gray.hevc')).sps.pixFmt).toBe('gray');
    expect((await open('main444-12.hevc')).sps.pixFmt).toBe('yuv444p12le');
    expect((await open('main422-10.hevc')).sps.pixFmt).toBe('yuv422p10le');
    const full=await open('full-range-sar.hevc');expect([full.sps.pixFmt,full.sps.vui.sar.num,full.sps.vui.sar.den,full.sps.vui.chromaSampleLocTop]).toEqual(['yuvj420p',4,3,2]);
    // Without VUI timing: r_frame_rate is 1/time_base and packets after the analysed ones last one tick.
    const none=await open('no-timing.hevc',{num:30n,den:1n});expect(none.rFrameRate).toEqual({num:1200000n,den:1n});expect(none.codecFrameRate).toEqual({num:0n,den:1n});
    const input=await HevcRawInput.open(reader(hevcFixture('no-timing.hevc')),{framerate:{num:30n,den:1n},maxReadBytes:4096,signal,probeScore:51});
    const durations:bigint[]=[];for await(const packet of input.packets())durations.push(packet.duration);
    // 51 packets (max_ts_probe plus the one read when the loop stops) keep avg_frame_rate durations, as Native reports.
    expect(durations.slice(0,51).every(value=>value===40000n)).toBe(true);expect(durations.slice(51).every(value=>value===1n)).toBe(true);expect(durations.length).toBe(70);
    const ntsc=await open('long-ntsc.hevc');expect(ntsc.codecFrameRate).toEqual({num:30000n,den:1001n});
    // Profile and level are the last slice header's: the parser rewrites the shared codec context after the decoder.
    const cat=(a:string,b:string)=>{const x=hevcFixture(a),y=hevcFixture(b),out=new Uint8Array(x.length+y.length);out.set(x);out.set(y,x.length);return out;};
    const openBytes=async(bytes:Uint8Array)=>(await HevcRawInput.open(reader(bytes),{framerate:{num:25n,den:1n},maxReadBytes:4096,signal,probeScore:51})).info.stream;
    const up=await openBytes(cat('main-b0.hevc','main10-crop.hevc'));expect([up.profile,up.level,up.sps.ptl.profileIdc,up.width]).toEqual([2,30,1,64]);
    const level=await openBytes(cat('main-b0.hevc','level2-320x240.hevc'));expect([level.profile,level.level]).toEqual([1,60]);
    // A second stream past the analysis window (long-ntsc has 80 pictures) is not parsed before codecpar is filled.
    const late=await openBytes(cat('long-ntsc.hevc','level2-320x240.hevc'));expect([late.profile,late.level]).toEqual([1,30]);
    await expect(HevcRawInput.open(reader(hevcFixture('main-b0.hevc')),{framerate:{num:0n,den:1n},maxReadBytes:4096,signal,probeScore:0})).rejects.toThrow(/framerate/);
    await expect(HevcRawInput.open(reader(new Uint8Array(100)),{framerate:{num:25n,den:1n},maxReadBytes:4096,signal,probeScore:0})).rejects.toThrow(/codec parameters/);
  });
  it('splits NAL units and tracks parameter sets in the parser core',()=>{
    const data=hevcFixture('aud-headers-hash.hevc'),nals=hevcPacketSplit(data)!;
    expect(nals[0]!.type).toBe(35);
    expect(nals.filter(nal=>nal.type===32).length).toBeGreaterThan(1);
    const firstSlice=nals.find(nal=>nal.type===19||nal.type===20)!,core=new HevcParserCore(),picture=core.parse(data.subarray(0,firstSlice.rawStart+firstSlice.rawSize));
    expect(picture.keyFrame).toBe(true);expect(picture.sps?.width).toBe(64);expect(core.ps.vps.size).toBe(1);
    expect(hevcPacketSplit(new Uint8Array([1,2,3,4,5]))).toBeNull();
    // A length-prefixed walk with a bad size fails the split.
    expect(hevcPacketSplit(Uint8Array.of(0,0,0,9,0x40,1),4)).toBeNull();
  });
  it('computes ist_dts_update for a video delay',()=>{
    const estimate=createHevcDtsEstimator({hasBFrames:2,avgFrameRate:{num:25n,den:1n},codecFrameRate:{num:25n,den:1n}});
    expect(estimate({duration:48000n})).toBe(-80000n);expect(estimate({duration:48000n})).toBe(-40000n);expect(estimate({duration:0n})).toBe(0n);expect(estimate({duration:48000n})).toBe(40000n);
    expect(hevcRawFramerate({url:'/a',options:[{name:'-framerate',value:'ntsc'}]})).toEqual({num:30000n,den:1001n});
    expect(()=>hevcRawFramerate({url:'/a',options:[{name:'-framerate',value:'abc'}]})).toThrow(/Unable to parse/);
  });
});

describe('hvcC and hevc_mp4toannexb',()=>{
  const box=(file:Uint8Array,type:string)=>{for(let i=0;i+8<file.length;i++)if(String.fromCharCode(...file.subarray(i+4,i+8))===type){const size=(file[i]!<<24|file[i+1]!<<16|file[i+2]!<<8|file[i+3]!)>>>0;return file.subarray(i+8,i+size);}return null;};
  it('writes the hvcC the reference wrote into its hev1 sample entries and Matroska CodecPrivate',async()=>{
    for(const base of ['main-b0','main10-crop']){
      const stream=(await HevcRawInput.open(reader(hevcFixture(`${base}.hevc`)),{framerate:{num:25n,den:1n},maxReadBytes:4096,signal,probeScore:51})).info.stream;
      const hvcc=isomHvcConfiguration(stream.extradata,false);
      expect(Buffer.from(hvcc).equals(Buffer.from(box(hevcFixture(`${base}.mp4`),'hvcC')!)),base).toBe(true);
      const mkv=hevcFixture(`${base}.mkv`);expect(Buffer.from(mkv).includes(Buffer.from(hvcc)),base).toBe(true);
      // Array completeness (hvc1) sets the top bit of each parameter-set array header.
      const complete=isomHvcConfiguration(stream.extradata,true);expect(complete.length).toBe(hvcc.length);expect(complete[23]!&0x80).toBe(0x80);
    }
    expect(()=>isomHvcConfiguration(new Uint8Array(3),false)).toThrow();
    expect(()=>isomHvcConfiguration(Uint8Array.of(9,9,9,9,9,9,9),false)).toThrow(/start code/);
  });
  it('matches a naive restatement of the filter on generated streams',()=>{
    let seed=11;const random=()=>(seed=(seed*1103515245+12345)>>>0)/2**32,pick=<T,>(values:readonly T[])=>values[Math.floor(random()*values.length)]!;
    const nal=(type:number,length:number)=>{const out=[type<<1,1];for(let i=2;i<length;i++)out.push(1+Math.floor(random()*254));return out;};
    for(let round=0;round<3000;round++){
      const lengthSize=pick([1,2,3,4]),arrays:number[][]=[];
      for(const type of [32,33,34,39].filter(()=>random()<0.8))arrays.push([type,...Array.from({length:1+Math.floor(random()*2)},()=>0)]);
      const extra:number[]=[1,...Array.from({length:20},()=>Math.floor(random()*256)),0xfc|(lengthSize-1),arrays.length];
      for(const [type] of arrays){const count=1+Math.floor(random()*2);extra.push(random()<0.02?5:type!,0,count);for(let c=0;c<count;c++){const unit=nal(type!,2+Math.floor(random()*8));extra.push(unit.length>>8,unit.length&255,...unit);}}
      const packet:number[]=[];
      for(let n=0;n<1+Math.floor(random()*5);n++){
        const unit=nal(pick([1,19,20,21,32,33,34,39,40,0,16,22]),2+Math.floor(random()*40)),size=random()<0.03?unit.length+5:random()<0.02?1:unit.length;
        for(let i=lengthSize-1;i>=0;i--)packet.push(Math.floor(size/256**i)&255);packet.push(...unit);
      }
      if(random()<0.03)packet.pop();
      const extradata=Uint8Array.from(extra),data=Uint8Array.from(packet),expected=naiveFilter(extradata,data);
      let actual:number[]|'error'|'pass';
      try{const filter=new HevcMp4ToAnnexB(extradata,{maxOutputBytes:1<<20});const out=filter.filter(data);actual=out===data?'pass':[...out];}
      catch(error){if(!(error instanceof HevcBitstreamFilterError))throw error;actual='error';}
      expect(actual,`round ${round}`).toEqual(expected);
    }
  });
  it('passes Annex B streams through and decides check_bitstream on the first packet',()=>{
    const annexB=Uint8Array.of(0,0,0,1,0x40,1,0,0,0,1,0x42,1,0,0,0,1,0x44,1,0,0,0,1,0x26,1,0xaf);
    const filter=new HevcMp4ToAnnexB(annexB,{maxOutputBytes:1024}),packet=Uint8Array.of(0,0,0,5,0x26,1,1,2,3);
    expect(filter.filter(packet)).toBe(packet);
    expect(hevcNeedsMp4ToAnnexB(packet)).toBe(true);expect(hevcNeedsMp4ToAnnexB(Uint8Array.of(0,0,1,0xfa,0x28,1))).toBe(false);expect(hevcNeedsMp4ToAnnexB(Uint8Array.of(0,0,0,1,1))).toBe(false);expect(hevcNeedsMp4ToAnnexB(Uint8Array.of(1,2,3,4))).toBe(false);
    const empty=new HevcMp4ToAnnexB(Uint8Array.of(1,...new Array(20).fill(0),3,0),{maxOutputBytes:1024});expect(empty.warnings).toEqual(['No parameter sets in the extradata']);
    expect(()=>new HevcMp4ToAnnexB(Uint8Array.of(1,...new Array(20).fill(0),3,1,1,0,1,0,2,2,1),{maxOutputBytes:1024})).toThrow(/Invalid NAL unit type/);
    // par_out keeps the input extradata when the filter leaves it alone (start code or shorter than 23 bytes).
    expect([...filter.outputExtradata]).toEqual([...annexB]);
    const short=Uint8Array.of(1,2,3,4,5);expect([...new HevcMp4ToAnnexB(short,{maxOutputBytes:1024}).outputExtradata]).toEqual([...short]);
    expect(new HevcMp4ToAnnexB(null,{maxOutputBytes:1024}).outputExtradata.length).toBe(0);
    expect(empty.outputExtradata.length).toBe(0);
  });
});

// ---- The backend routes with an in-memory filesystem ----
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

describe('raw HEVC command routing',()=>{
  const b0=hevcFixture('main-b0.hevc'),b4=hevcFixture('main-b4.hevc');
  it('copies declared and .hevc/.h265/.265-named inputs, and MP4/Matroska inputs to hevc',async()=>{
    for(const [input,argv] of [['/in.bin',['-f','hevc']],['/in.hevc',[]],['/in.H265',[]],['/in.265',[]]] as const){
      for(const out of ['/o.mp4','/o.hevc','/o.ts']){const {result,written}=await exec({[input]:b0},['-y',...argv,'-i',input,'-c','copy',out]);expect(result.exitCode,`${input} ${out}`).toBe(0);expect(written.get(out)!.length).toBeGreaterThan(1000);}
    }
    const copy=await exec({'/in.hevc':b0},['-i','/in.hevc','-c','copy','/o.hevc']);expect(Buffer.from(copy.written.get('/o.hevc')!).equals(Buffer.from(b0))).toBe(true);
    for(const input of ['/main-b0.mp4','/main-b0.mkv']){const {result,written}=await exec({[input]:hevcFixture(input.slice(1))},['-i',input,'-c','copy','/o.h265']);expect(result.exitCode,input).toBe(0);expect(written.get('/o.h265')!.length).toBeGreaterThan(1000);}
    expect(isHevcRawOutput({url:'/x.H265',options:[]})).toBe(true);expect(isHevcRawOutput({url:'/x.mp4',options:[{name:'-f',value:'hevc'}]})).toBe(true);expect(isHevcRawOutput({url:'/x.hevc',options:[{name:'-f',value:'h264'}]})).toBe(false);
  });
  it('refuses decoding as unsupported (the reference decodes; this port cannot) and opens no output',async()=>{
    for(const argv of [['-f','framemd5'],['-c:v','rawvideo','-f','framecrc'],['-vf','scale=32:24','-f','framemd5']]){
      const {result,opened}=await exec({'/in.hevc':b0},['-i','/in.hevc',...argv,'/o.out']);
      expect(result.exitCode,argv.join(' ')).toBe(1);expect(JSON.stringify(result.diagnostics)).toMatch(/unsupported-command.*HEVC decoding is not implemented/);expect(opened).toEqual([]);
    }
  });
  it('reproduces the Native muxer failures and refusals before any output',async()=>{
    const cases:[Uint8Array,string[],number,RegExp][]=[
      [b4,['-c','copy','-bitexact','/o.mkv'],234,/unknown timestamp|Invalid argument/],
      [b4,['-c','copy','/o.ts'],183,/first pts and dts|Invalid data/],
      [b0,['-c','copy','/o.mkv'],1,/bitexact/],
      [b0,['-c:v','libx265','/o.hevc'],8,/Unknown encoder 'libx265'/],
      [b0,['/o.hevc'],8,/Automatic encoder selection failed Default encoder for format hevc \(codec hevc\)/],
      [b0,['-vn','-c','copy','/o.hevc'],234,/does not contain any stream/],
      [b0,['-c','copy','-f','webm','/o.webm'],1,/WebM/],
      [b0,['-c','copy','/o.avi'],1,/Raw HEVC input is implemented/],
    ];
    for(const [data,argv,status,message] of cases){
      const {result,opened}=await exec({'/in.hevc':data},['-i','/in.hevc',...argv]);
      expect(result.exitCode,argv.join(' ')).toBe(status);expect(JSON.stringify(result.diagnostics),argv.join(' ')).toMatch(message);expect(opened).toEqual([]);
    }
    for(const before of [['-ss','1'],['-r','25'],['-framerate','x']]){
      const {result,opened}=await exec({'/in.hevc':b0},[...before,'-i','/in.hevc','-c','copy','/o.mp4']);expect(result.exitCode).not.toBe(0);expect(opened).toEqual([]);
    }
  });
  it('refuses MP4 HEVC shapes whose keyframes mov.c derives otherwise',async()=>{
    // An empty stss (AVSTREAM_PARSE_HEADERS): rewrite the one stss entry count of the reference mp4 to zero.
    const mp4=hevcFixture('main-b0.mp4').slice(),at=Buffer.from(mp4).indexOf('stss');
    mp4.set([0,0,0,0],at+8);
    const {result,opened}=await exec({'/in.mp4':mp4},['-i','/in.mp4','-c','copy','/o.hevc']);
    expect(result.exitCode).toBe(1);expect(JSON.stringify(result.diagnostics)).toMatch(/sync sample table|Invalid MP4/);expect(opened).toEqual([]);
    // The MOV-family copy path does not model movenc.c's HEVC layout: MP4-to-MP4 HEVC copy is refused by name.
    const copy=await exec({'/in.mp4':hevcFixture('x265-hvc1.mp4')},['-i','/in.mp4','-c','copy','/o.mp4']);
    expect(copy.result.exitCode).toBe(1);expect(JSON.stringify(copy.result.diagnostics)).toMatch(/MP4 copy of HEVC \(hvc1\)/);expect(copy.opened).toEqual([]);
  });
});
