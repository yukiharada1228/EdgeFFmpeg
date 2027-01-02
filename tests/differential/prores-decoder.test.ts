import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterAll,expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecResult} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {pinnedReference} from '../helpers/reference-identity.js';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {PROGRESSIVE_SCAN,buildProresFrame,encodePlane,randomFrame,rng,writeProresMov} from '../helpers/prores-synth.js';
import type {SynthFrame} from '../helpers/prores-synth.js';
pinnedReference();
const native=resolve('.build/reference/ffmpeg');
const fixtures=resolve('tests/fixtures/prores');
const root=mkdtempSync(join(tmpdir(),'edge-prores-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:referencePixelArithmetic()}),budget});
const MOV=readdirSync(fixtures).filter(file=>file.endsWith('.mov')).sort();
for(const file of MOV)copyFileSync(join(fixtures,file),join(root,file));
/** Every fixture the decoder reproduces on its own (alpha.mov is refused; audio.mov needs -an for the hashing muxers). */
const DECODED=MOV.filter(file=>file!=='alpha.mov'&&file!=='audio.mov');
const isInput=(arg:string)=>/\.mov$/.test(arg)&&!arg.startsWith('/')&&!arg.includes('/');
let serial=0;
/** Runs one command through Native and the port with the same output name; status, files and bytes must match. */
async function compare(args:readonly string[],output:string):Promise<void>{
  const id=serial++,nativeDirectory=join(root,'native',String(id)),portDirectory=join(root,'port',String(id)),label=`${args.join(' ')} ${output}`;
  mkdirSync(nativeDirectory,{recursive:true});mkdirSync(portDirectory,{recursive:true});
  const run=spawnSync(native,['-v','error','-nostdin','-y',...args.map(arg=>isInput(arg)?join(root,arg):arg),join(nativeDirectory,output)],{encoding:'utf8',timeout:120000,cwd:root});
  const result:ExecResult=await api.exec(['-y',...args.map(arg=>isInput(arg)?'/'+arg:arg),`/port/${id}/${output}`]);
  const listing=(directory:string)=>existsSync(directory)?readdirSync(directory).sort():[];
  expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics.at(-1))} ${run.stderr}`).toBe(run.status);
  expect(listing(portDirectory),label).toEqual(listing(nativeDirectory));
  for(const file of listing(nativeDirectory))expect(readFileSync(join(portDirectory,file)).equals(readFileSync(join(nativeDirectory,file))),`${label} ${file}`).toBe(true);
}
/** Native succeeds; the port refuses before writing anything, with an explicit message. */
async function refused(args:readonly string[],output:string,message:RegExp):Promise<void>{
  const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
  const run=spawnSync(native,['-v','quiet','-nostdin','-y',...args.map(arg=>isInput(arg)?join(root,arg):arg),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
  expect(run.status,`${args.join(' ')} native ${run.stderr}`).toBe(0);
  const result=await api.exec(['-y',...args.map(arg=>isInput(arg)?'/'+arg:arg),`/port/${id}/${output}`]);
  expect(result.exitCode,args.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
  expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
  expect(readdirSync(join(root,'port',String(id)))).toEqual([]);
}

interface FrameLocation {readonly at:number;readonly size:number;readonly header:number;readonly pictures:readonly {readonly at:number;readonly slices:readonly number[]}[]}
/** The ProRes frames of a video-only fixture (contiguous in mdat): frame, picture and slice offsets. */
function proresFrames(bytes:Buffer):FrameLocation[]{
  const frames:FrameLocation[]=[];
  let at=bytes.indexOf('icpf')-4;
  while(at>=0&&at+8<=bytes.length&&bytes.toString('latin1',at+4,at+8)==='icpf'){
    const size=bytes.readUInt32BE(at),header=at+8,frameType=(bytes[header+12]!>>2)&3;
    let picture=header+bytes.readUInt16BE(header);
    const pictures=[];
    for(let field=0;field<(frameType?2:1);field++){
      const headerSize=bytes[picture]!>>3,count=bytes.readUInt16BE(picture+5),slices:number[]=[];
      let data=picture+headerSize+count*2;
      for(let i=0;i<count;i++){slices.push(data);data+=bytes.readUInt16BE(picture+headerSize+i*2);}
      pictures.push({at:picture,slices});
      picture+=bytes.readUInt32BE(picture+1);
    }
    frames.push({at,size,header,pictures});
    at+=size;
  }
  return frames;
}
/** A fixture with bytes of its frames rewritten in place (same sizes). */
function patchFrames(source:string,name:string,edit:(bytes:Buffer,frame:FrameLocation,index:number)=>void):string{
  const bytes=Buffer.from(readFileSync(join(fixtures,source)));
  const frames=proresFrames(bytes);expect(frames.length,source).toBeGreaterThan(0);
  frames.forEach((frame,index)=>edit(bytes,frame,index));
  writeFileSync(join(root,name),bytes);
  return name;
}

it('decodes every ProRes fixture (Proxy, LT, Standard, HQ, 4444, XQ, interlaced, odd sizes, slices, prores_aw, retagged) to framemd5 like Native',async()=>{
  for(const file of DECODED)await compare(['-i',file,'-f','framemd5'],'out.md5');
  expect(DECODED.length).toBe(26);
},1800000);

it('decodes every fixture to rawvideo (cfr) and framecrc',async()=>{
  for(const file of DECODED)await compare(['-i',file,'-f','rawvideo'],'out.yuv');
  for(const file of ['hq.mov','xq.mov','interlaced-bff.mov','vfr.mov','offset.mov','aspect.mov'])await compare(['-i',file,'-f','framecrc'],'out.crc');
},1800000);

it('follows the options Native accepts: frame limits, thread options, declared formats, the decoded pixel format, maps and bitexact',async()=>{
  await compare(['-i','standard.mov'],'out.yuv');
  await compare(['-i','hq.mov','-frames:v','2','-f','framemd5'],'out.md5');
  await compare(['-i','vfr.mov','-vframes','7','-f','rawvideo'],'out.yuv');
  await compare(['-threads','1','-i','slice1.mov','-f','framemd5'],'out.md5');
  await compare(['-threads','4','-thread_type','slice','-i','interlaced-xq.mov','-f','framemd5'],'out.md5');
  await compare(['-thread_type','frame','-i','wide-slices.mov','-threads','3','-f','framemd5'],'out.md5');
  await compare(['-f','mov','-c:v','prores','-i','4444.mov','-c:v','rawvideo','-pix_fmt','yuv444p12le','-f','framemd5','-bitexact'],'out.md5');
  await compare(['-f','mp4','-i','tag-ap4h-422.mov','-pix_fmt','yuv422p12le','-f','rawvideo'],'out.yuv');
  await compare(['-i','proxy.mov','-map','0:v','-f','framecrc','-fflags','+bitexact'],'out.crc');
  await compare(['-i','lt.mov','-map','0','-f','framemd5'],'out.md5');
  await compare(['-i','odd-444.mov','-map','0:0','-f','framemd5'],'out.md5');
  // audio.mov: rawvideo maps no audio, the hashing muxers need -an or a video map.
  await compare(['-i','audio.mov','-f','rawvideo'],'out.yuv');
  await compare(['-i','audio.mov','-an','-f','framemd5'],'out.md5');
  await compare(['-i','audio.mov','-map','0:v','-f','framecrc'],'out.crc');
  await compare(['-i','audio.mov','-map','0:0','-f','framemd5'],'out.md5');
  await compare(['-i','audio.mov','-map','0','-an','-f','framemd5'],'out.md5');
  // -vn leaves no output stream (Native: "Output file does not contain any stream", 234) unless a non-video track is
  // mapped: rawvideo has no default audio encoder, -an or a video map drops the audio, and hq.mov has no other track.
  await compare(['-i','audio.mov','-vn','-f','rawvideo'],'out.yuv');
  await compare(['-i','audio.mov','-vn','-an','-f','framecrc'],'out.crc');
  await compare(['-i','audio.mov','-vn','-map','0:v','-f','framemd5'],'out.md5');
  await compare(['-i','audio.mov','-vn','-map','0','-an','-f','framecrc'],'out.crc');
  await compare(['-i','hq.mov','-vn','-f','framecrc'],'out.crc');
  await compare(['-i','hq.mov','-vn','-map','0','-f','framemd5'],'out.md5');
},900000);

it('decodes patched headers and slices: default and luma-only matrices, quantisers above 128 (int16 wrap), version 1, frame type 3, colour fields',async()=>{
  const flags=(value:number)=>(bytes:Buffer,frame:FrameLocation)=>{bytes[frame.header+19]=value;};
  await compare(['-i',patchFrames('hq.mov','flat.mov',flags(0)),'-f','framemd5'],'out.md5');
  await compare(['-i',patchFrames('xq.mov','luma-only.mov',flags(2)),'-f','framemd5'],'out.md5');
  await compare(['-i',patchFrames('interlaced-tff.mov','chroma-only.mov',flags(1)),'-f','framemd5'],'out.md5');
  for(const q of [0,129,160,200,224,255]){
    const qscale=(bytes:Buffer,frame:FrameLocation)=>{for(const picture of frame.pictures)for(const slice of picture.slices)bytes[slice+1]=q;};
    await compare(['-i',patchFrames('proxy.mov',`q${q}-proxy.mov`,qscale),'-f','framemd5'],'out.md5');
    await compare(['-i',patchFrames('xq.mov',`q${q}-xq.mov`,qscale),'-f','framemd5'],'out.md5');
  }
  // Each slice gets its own quantiser.
  await compare(['-i',patchFrames('slice1.mov','q-mixed.mov',(bytes,frame,index)=>{frame.pictures[0]!.slices.forEach((slice,i)=>{bytes[slice+1]=(i*37+index*11)%256;});}),'-f','framemd5'],'out.md5');
  await compare(['-i',patchFrames('standard.mov','version1.mov',(bytes,frame)=>{bytes[frame.header+3]=1;}),'-f','framemd5'],'out.md5');
  // frame_type 3 decodes like 2: the top-field-first fixture with its fields swapped.
  await compare(['-i',patchFrames('interlaced-tff.mov','type3.mov',(bytes,frame)=>{bytes[frame.header+12]=bytes[frame.header+12]!|0x0c;}),'-f','framemd5'],'out.md5');
  await compare(['-i',patchFrames('interlaced-tff.mov','swapped.mov',(bytes,frame)=>{bytes[frame.header+12]=(bytes[frame.header+12]!&~0x0c)|0x08;}),'-f','rawvideo'],'out.yuv');
  await compare(['-i',patchFrames('lt.mov','colour.mov',(bytes,frame)=>{bytes[frame.header+14]=9;bytes[frame.header+15]=16;bytes[frame.header+16]=9;}),'-f','framemd5'],'out.md5');
  // The 4:4:4 chroma flag on a 4:2:2 bitstream's picture read as 4:2:2 again (buf[12] bits 6-7 = 2): same output.
  await compare(['-i',patchFrames('standard.mov','chroma2.mov',(bytes,frame)=>{bytes[frame.header+12]=(bytes[frame.header+12]!&0x3f)|0x40;}),'-f','framemd5'],'out.md5');
},900000);

it('decodes synthesized streams: every pixel format, interlacing, explicit V sizes, empty chroma, huge coefficients, long codewords, 1-8 macroblock slices',async()=>{
  const luma=Array.from({length:64},(_,i)=>4+(i%9)),chroma=Array.from({length:64},(_,i)=>4+((i*5)%60));
  const shapes:{tag:string;frame:Omit<SynthFrame,'pictures'>;q:readonly number[];level:number}[]=[
    {tag:'apcn',frame:{width:48,height:32,chroma444:false,frameType:0,log2SliceWidth:3,lumaMatrix:luma,chromaMatrix:chroma},q:[1,4,60,128],level:40},
    {tag:'apch',frame:{width:40,height:40,chroma444:true,frameType:0,log2SliceWidth:0,lumaMatrix:luma},q:[129,200,224],level:600},
    {tag:'ap4h',frame:{width:37,height:21,chroma444:true,frameType:0,log2SliceWidth:1},q:[2,255,0],level:3000},
    {tag:'ap4x',frame:{width:64,height:16,chroma444:false,frameType:0,log2SliceWidth:2,chromaMatrix:chroma},q:[8,140],level:200},
    {tag:'apco',frame:{width:33,height:35,chroma444:false,frameType:1,log2SliceWidth:3,lumaMatrix:luma},q:[3,17],level:100},
    {tag:'ap4h',frame:{width:32,height:64,chroma444:true,frameType:2,log2SliceWidth:1,lumaMatrix:chroma},q:[1,180],level:9000},
    {tag:'apcs',frame:{width:1,height:1,chroma444:false,frameType:0,log2SliceWidth:0},q:[4],level:20},
    {tag:'apch',frame:{width:200,height:24,chroma444:false,frameType:0,log2SliceWidth:3,lumaMatrix:luma},q:[1,2,4],level:12000},
  ];
  for(const [n,shape] of shapes.entries()){
    const random=rng(100+n),frames:Uint8Array[]=[];
    for(let f=0;f<4;f++)frames.push(buildProresFrame(randomFrame(random,shape.frame,(i,field)=>({qscale:shape.q[(i+f+field)%shape.q.length]!,density:[0.05,0.3,0.7][(i+f)%3]!,maxLevel:shape.level,maxDc:shape.level>1000?4000:400,explicitV:(i+f)%2===1}))));
    const name=`synth-${n}.mov`;
    writeFileSync(join(root,name),writeProresMov(frames,{tag:shape.tag,width:shape.frame.width,height:shape.frame.height,timescale:[25,30000,24,600][n%4]!,duration:[1,1001,1,25][n%4]!}));
    await compare(['-i',name,'-f','framemd5'],'out.md5');
    await compare(['-i',name,'-f','rawvideo'],'out.yuv');
  }
  // Trailing bytes after the coded coefficients: decode_ac_coeffs stops on the (stale) cache's remaining bits being zero,
  // or reads the junk as further run/level pairs.
  // Where Native reports the damage (and drops the packet) the port must refuse; elsewhere the outputs must match.
  let matched=0,damaged=0;
  for(let seed=0;seed<40;seed++){
    const random=rng(500+seed),base=randomFrame(random,{width:32,height:16,chroma444:seed%2===1,frameType:0,log2SliceWidth:1,lumaMatrix:luma},()=>({qscale:3,density:0.2,maxLevel:30,maxDc:200}));
    const junk=(plane:Uint8Array)=>Uint8Array.from([...plane,...(seed<30?[1<<(seed%3)]:Array.from({length:1+seed%4},()=>Math.floor(random()*256)))]);
    const blocks=[8,seed%2?8:4,seed%2?8:4];
    // The junk goes after one plane (Y, U or V) of the first slice.
    const plane=seed%3;
    // A long last level codeword (the final coefficient of the last block) leaves most of the junk behind the shifted cache.
    const long=(coefficients:readonly number[],blocks:number)=>seed<30?coefficients.map((v,k)=>k===blocks*64-1?(seed%2?-1:1)*(2000+seed*150):v):coefficients;
    const frame:SynthFrame={...base,pictures:base.pictures.map(picture=>picture.map((slice,i)=>{
      if(i)return slice;
      const planes=slice.planes.map((coefficients,p)=>p===plane?long(coefficients,blocks[p]!):coefficients) as unknown as SynthFrame['pictures'][number][number]['planes'];
      return {...slice,planes,override:[0,1,2].map(p=>p===plane?junk(encodePlane(planes[p as 0|1|2],blocks[p]!,PROGRESSIVE_SCAN)):null) as unknown as readonly [Uint8Array|null,Uint8Array|null,Uint8Array|null]};
    }))};
    writeFileSync(join(root,`junk-${seed}.mov`),writeProresMov([buildProresFrame(frame)],{tag:'apcn',width:32,height:16,timescale:25,duration:1}));
    const probe=spawnSync(native,['-v','error','-nostdin','-i',join(root,`junk-${seed}.mov`),'-f','framemd5','-'],{encoding:'utf8'});
    if(/ac tex damaged|error decoding picture/.test(probe.stderr)){
      damaged++;
      const result=await api.exec(['-y','-i',`/junk-${seed}.mov`,'-f','framemd5',`/junk-${seed}.md5`]);
      expect(result.exitCode,`junk-${seed}`).toBe(1);
      expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message)).toMatch(/Damaged/);
    }else{matched++;await compare(['-i',`junk-${seed}.mov`,'-f','framemd5'],'out.md5');}
  }
  expect(matched).toBeGreaterThan(4);expect(damaged).toBeGreaterThan(4);
  // Empty chroma scans (decoded as flat grey) and a sample entry with pasp 0/0 and a wider track header (tkhd SAR).
  const grey=randomFrame(rng(9),{width:32,height:16,chroma444:false,frameType:0,log2SliceWidth:1},()=>({qscale:2,density:0.3,maxLevel:50,maxDc:300}));
  const empty:SynthFrame={...grey,pictures:grey.pictures.map(picture=>picture.map(slice=>({...slice,override:[null,new Uint8Array(0),new Uint8Array(0)] as const})))};
  writeFileSync(join(root,'grey.mov'),writeProresMov([buildProresFrame(empty)],{tag:'apcn',width:32,height:16,timescale:25,duration:1}));
  await compare(['-i','grey.mov','-f','framemd5'],'out.md5');
  const sar=writeProresMov([buildProresFrame(grey)],{tag:'apcn',width:32,height:16,timescale:25,duration:1,pasp:[0,0]});
  const tkhd=Buffer.from(sar),box=tkhd.indexOf('tkhd');tkhd.writeUInt32BE(48*65536,box+4+76);
  writeFileSync(join(root,'tkhd-sar.mov'),tkhd);
  await compare(['-i','tkhd-sar.mov','-f','framemd5'],'out.md5');
  writeFileSync(join(root,'pasp.mov'),writeProresMov([buildProresFrame(grey)],{tag:'apcn',width:32,height:16,timescale:25,duration:1,pasp:[40,33]}));
  await compare(['-i','pasp.mov','-f','framemd5'],'out.md5');
},1800000);

it('refuses unported inputs and options explicitly before writing',async()=>{
  await refused(['-i','alpha.mov','-f','framemd5'],'out.md5',/alpha planes/);
  await refused(['-i','audio.mov','-f','framemd5'],'out.md5',/also has an audio track/);
  // A damaged slice (its luma size points past the slice): Native outputs the frame with that slice undecoded.
  await refused(['-i',patchFrames('slice2.mov','damaged.mov',(bytes,frame,index)=>{if(index===0)bytes.writeUInt16BE(0xfff0,frame.pictures[0]!.slices[1]!+2);}),'-f','framemd5'],'out.md5',/slices are damaged/);
  // An interlaced frame holding one field: the other field stays unwritten in Native's buffer.
  const single=randomFrame(rng(5),{width:16,height:32,chroma444:false,frameType:1,log2SliceWidth:0},()=>({qscale:4,density:0.3,maxLevel:20,maxDc:100}));
  writeFileSync(join(root,'one-field.mov'),writeProresMov([buildProresFrame({...single,pictures:[single.pictures[0]!]})],{tag:'apch',width:16,height:32,timescale:25,duration:1}));
  await refused(['-i','one-field.mov','-f','framemd5'],'out.md5',/single field/);
  await refused(['-i','hq.mov','-vf','hflip','-f','rawvideo'],'out.yuv',/-vf on decoded ProRes/);
  await refused(['-i','hq.mov','-pix_fmt','yuv420p','-f','rawvideo'],'out.yuv',/Converting decoded ProRes to yuv420p/);
  await refused(['-i','hq.mov','-ss','0.05','-f','framemd5'],'out.md5',/-ss on decoded ProRes/);
  await refused(['-flags','gray','-i','hq.mov','-f','framemd5'],'out.md5',/-flags on ProRes input/);
  await refused(['-idct','simple','-i','hq.mov','-f','framemd5'],'out.md5',/-idct on ProRes input/);
  // -vn with the audio track auto-mapped (framecrc/framemd5) or mapped by -map 0: Native encodes the audio and succeeds.
  await refused(['-i','audio.mov','-vn','-f','framecrc'],'out.crc',/-vn on ProRes MOV input leaves the input's audio stream/);
  await refused(['-i','audio.mov','-vn','-f','framemd5'],'out.md5',/-vn on ProRes MOV input leaves the input's audio stream/);
  await refused(['-i','audio.mov','-vn','-map','0','-f','framecrc'],'out.crc',/-vn on ProRes MOV input leaves the input's audio stream/);
  await refused(['-i','hq.mov','-fps_mode','passthrough','-f','framemd5'],'out.md5',/-fps_mode on decoded ProRes MOV input/);
  await refused(['-i','audio.mov','-an','-fps_mode:v','cfr','-f','framemd5'],'out.md5',/-fps_mode:v on decoded ProRes MOV input/);
  // A mov input to rawvideo/framecrc with -fps_mode is the MP4 H.264 route's command, refused there before any I/O.
  await refused(['-i','hq.mov','-fps_mode','passthrough','-f','rawvideo'],'out.yuv',/H264 codec module is not configured/);
},600000);

it('refuses MOV files the shared MOV demuxer does not read (QuickTime timecode track, AAC audio) before writing',async()=>{
  // Native prores_ks files: HQ with a tmcd data track, and Standard with a versioned (AAC) audio sample entry. Native
  // decodes both; the mov demuxer port stops at the tmcd handler and the versioned audio entry, so no route claims them.
  const encode=(args:readonly string[],name:string)=>{const run=spawnSync(native,['-v','error','-nostdin','-y',...args,join(root,name)],{encoding:'utf8',timeout:60000});expect(run.status,run.stderr).toBe(0);return name;};
  const timecode=encode(['-f','lavfi','-i','testsrc=s=64x32:r=25:d=0.2','-c:v','prores_ks','-profile:v','3','-timecode','01:00:00:00'],'timecode.mov');
  const aac=encode(['-f','lavfi','-i','testsrc=s=64x32:r=25:d=0.2','-f','lavfi','-i','sine=d=0.2','-c:v','prores_ks','-c:a','aac','-shortest'],'aac.mov');
  await refused(['-i',timecode,'-an','-f','framemd5'],'out.md5',/MP4 track handler is not implemented/);
  await refused(['-i',timecode,'-f','rawvideo'],'out.yuv',/not (implemented|configured)/);
  await refused(['-i',aac,'-an','-f','framemd5'],'out.md5',/Versioned MP4 audio sample entries are not implemented/);
  await refused(['-i',aac,'-f','rawvideo'],'out.yuv',/not (implemented|configured)/);
},300000);

it('runs through the Node CLI launcher like Native',()=>{
  const cli=mkdtempSync(join(root,'cli-'));
  copyFileSync(join(fixtures,'interlaced-tff.mov'),join(cli,'in.mov'));copyFileSync(join(fixtures,'xq.mov'),join(cli,'in2.mov'));
  for(const [index,command] of [['-i','in.mov','-f','framemd5','out.md5'],['-i','in2.mov','out.yuv']].entries()){
    const name=command.at(-1)!,nativeName=`native-${index}-${name}`,edgeName=`edge-${index}-${name}`;
    const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>arg.startsWith('in')&&arg.endsWith('.mov')?join(cli,arg):arg),join(cli,nativeName)]);
    expect(reference.status).toBe(0);
    const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>arg.startsWith('in')&&arg.endsWith('.mov')?'/'+arg:arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
    expect(run.status,run.stderr+run.stdout).toBe(0);
    expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
  }
},300000);
