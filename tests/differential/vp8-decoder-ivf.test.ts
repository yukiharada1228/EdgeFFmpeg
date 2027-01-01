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
import {Vp8Synth,synthIvf} from '../helpers/vp8-synth.js';
import type {FrameSpec} from '../helpers/vp8-synth.js';
pinnedReference();
const native=resolve('.build/reference/ffmpeg');
const fixtures=resolve('tests/fixtures/vp8');
const root=mkdtempSync(join(tmpdir(),'edge-vp8-ivf-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const budget={maxResidentBytes:1<<28,maxBufferBytes:1<<22,maxPendingPackets:8,maxCpuTimeMs:600000};
const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<22,maxWriteBytes:1<<22});
const arithmetic=referencePixelArithmetic();
const api=new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:arithmetic}),budget});
for(const file of readdirSync(fixtures))if(/\.(ivf|webm|mkv)$/.test(file))copyFileSync(join(fixtures,file),join(root,file));
for(const file of ['vp8.webm','vp8-sar.webm','vp9.webm','vp9-opus.webm'])copyFileSync(resolve('tests/fixtures/webm',file),join(root,`webm-${file}`));
const IVF=readdirSync(fixtures).filter(file=>file.endsWith('.ivf')).sort();
const isInput=(arg:string)=>/\.(ivf|webm|mkv)$/.test(arg)&&!arg.startsWith('/')&&!arg.includes('/');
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
  expect(existsSync(join(root,'port',String(id),output))).toBe(false);
}
/** An IVF fixture with its frame headers or file header rewritten. */
function patchIvf(source:string,name:string,edit:(view:DataView,frames:readonly {readonly at:number;readonly size:number}[])=>void,drop=0):string{
  const bytes=readFileSync(join(fixtures,source)),frames:{at:number;size:number}[]=[];let at=32;
  while(at+12<=bytes.length){const size=bytes.readUInt32LE(at);frames.push({at,size});at+=12+size;}
  const kept=frames.slice(drop),out=Buffer.concat([bytes.subarray(0,32),...kept.map(frame=>bytes.subarray(frame.at,frame.at+12+frame.size))]);
  const view=new DataView(out.buffer,out.byteOffset,out.byteLength);let position=32;
  edit(view,kept.map(frame=>{const entry={at:position,size:frame.size};position+=12+frame.size;return entry;}));
  writeFileSync(join(root,name),out);
  return name;
}

/** An IVF fixture whose packet `index` keeps only `fraction` of its payload (a consistent frame header). */
function truncateIvf(source:string,name:string,index:number,fraction:number):string{
  const bytes=readFileSync(join(fixtures,source)),parts:Buffer[]=[bytes.subarray(0,32)];let at=32,n=0;
  while(at+12<=bytes.length){
    const size=bytes.readUInt32LE(at),head=Buffer.from(bytes.subarray(at,at+12));let payload=bytes.subarray(at+12,at+12+size);
    if(n++===index){payload=payload.subarray(0,Math.max(1,Math.floor(size*fraction)));head.writeUInt32LE(payload.length,0);}
    parts.push(head,payload);at+=12+size;
  }
  writeFileSync(join(root,name),Buffer.concat(parts));
  return name;
}

it('decodes every libvpx IVF fixture to framemd5 like Native',async()=>{
  for(const file of IVF)await compare(['-i',file,'-f','framemd5'],'out.md5');
  expect(IVF.length).toBe(20);
},1800000);

it('decodes to rawvideo (cfr duplicates across the altref gap) and framecrc, with frame limits and thread options',async()=>{
  for(const file of ['altref.ivf','base.ivf','odd.ivf','realtime-seg.ivf','profile3.ivf','noise.ivf'])await compare(['-i',file,'-f','rawvideo'],'out.yuv');
  for(const file of ['altref.ivf','parts8.ivf','pan-odd.ivf'])await compare(['-i',file,'-f','framecrc'],'out.crc');
  await compare(['-i','base.ivf'],'out.yuv');
  await compare(['-i','altref.ivf','-frames:v','7','-f','framemd5'],'out.md5');
  await compare(['-i','altref.ivf','-vframes','3','-f','rawvideo'],'out.yuv');
  await compare(['-threads','1','-i','parts8.ivf','-f','framemd5'],'out.md5');
  await compare(['-threads','8','-thread_type','slice','-i','parts8.ivf','-f','framemd5'],'out.md5');
  await compare(['-thread_type','frame','-i','realtime-seg.ivf','-threads','2','-f','framemd5'],'out.md5');
  await compare(['-f','ivf','-c:v','vp8','-i','q63.ivf','-c:v','rawvideo','-pix_fmt','yuv420p','-an','-f','framemd5','-bitexact'],'out.md5');
  await compare(['-i','tiny2.ivf','-map','0:v','-f','framecrc','-fflags','+bitexact'],'out.crc');
},1800000);

it('follows the IVF time base and timestamps: offsets, sparse pts, reduced time bases',async()=>{
  // pts multiplied by three in a 1/30 time base: cfr duplicates, vfr keeps the gaps.
  const sparse=patchIvf('base.ivf','sparse.ivf',(view,frames)=>{view.setUint32(16,30,true);for(const frame of frames)view.setBigInt64(frame.at+4,view.getBigInt64(frame.at+4,true)*3n,true);});
  // The first pts at 5 (ts_offset), and a 2/20 time base that avpriv_set_pts_info reduces to 1/10.
  const offset=patchIvf('base.ivf','offset.ivf',(view,frames)=>{for(const frame of frames)view.setBigInt64(frame.at+4,view.getBigInt64(frame.at+4,true)+5n,true);});
  const reduced=patchIvf('odd.ivf','reduced.ivf',view=>{view.setUint32(16,20,true);view.setUint32(20,2,true);});
  // Header dimensions that disagree with the bitstream, and a lower-case codec tag (ff_codec_get_id's second pass).
  const header=patchIvf('narrow.ivf','header.ivf',view=>{view.setUint16(12,300,true);view.setUint16(14,7,true);view.setUint8(8,0x76);view.setUint8(9,0x70);});
  for(const file of [sparse,offset,reduced,header]){
    await compare(['-i',file,'-f','framemd5'],'out.md5');
    await compare(['-i',file,'-f','rawvideo'],'out.yuv');
  }
  await compare(['-i',sparse,'-f','framecrc'],'out.crc');
},900000);

it('decodes WebM/Matroska VP8 tracks (SAR, offsets, audio left out) like Native',async()=>{
  for(const file of ['base.webm','altref.webm','realtime-offset.webm','odd-tall-aspect.mkv','webm-vp8.webm','webm-vp8-sar.webm']){
    await compare(['-i',file,'-f','framemd5'],'out.md5');
    await compare(['-i',file,'-f','rawvideo'],'out.yuv');
  }
  await compare(['-i','vp8-opus.webm','-an','-f','framemd5'],'out.md5');
  await compare(['-i','vp8-opus.webm','-f','rawvideo'],'out.yuv');
  await compare(['-f','webm','-i','altref.webm','-f','framecrc'],'out.crc');
  await compare(['-f','matroska','-i','odd-tall-aspect.mkv','-frames:v','4','-f','framemd5'],'out.md5');
},900000);

it('decodes synthesized streams: segment maps kept across frames, filter deltas, sign bias, reference copies, invisible frames, huge coefficients',async()=>{
  const big=(_t:number,_b:number,_c:number,l:number)=>[1,1,1,1,null,null,1,null,250,250,250][l]??null;
  const script=(w:number,h:number,profile:number):FrameSpec[]=>[
    {keyframe:true,width:w,height:h,profile,q:{yac:60},level:20,sharpness:3,mbskip:200,segmentation:{updateMap:true,data:{abs:false,quant:[0,10,-10,20],lf:[0,5,-5,10]},probs:[100,120,140]},lfDelta:{update:{ref:[2,-3,4,-5],mode:[6,-7,8,-9]}},partitionsLog2:2,colorspace:1},
    {keyframe:false,profile,q:{yac:50,ydc:3,uvac:-2},level:15,probIntra:100,segmentation:{updateMap:false},lfDelta:{},mbskip:120,refreshGolden:true,signBiasGolden:1},
    {keyframe:false,profile,q:{yac:70},level:30,probIntra:200,segmentation:{updateMap:true,probs:[50,null,200]},copyAlt:1,refreshEntropy:false,partitionsLog2:3},
    {keyframe:false,profile,q:{yac:127,y2dc:15,y2ac:15},level:0,probIntra:60,tokenUpdate:big,signBiasAlt:1,copyGolden:2,refreshLast:false},
    {keyframe:false,profile,show:false,q:{yac:30},level:10,refreshAlt:true,probIntra:250,simple:1},
    {keyframe:false,profile,q:{yac:10},level:63,sharpness:7,mvUpdate:(_c,i)=>i===0?30:null,probIntra:180,copyAlt:2,copyGolden:1},
    {keyframe:true,width:w,height:h,profile,hscale:1,vscale:2,q:{yac:90,uvdc:-15},level:40,simple:1,segmentation:{updateMap:true,data:{abs:true,quant:[5,50,100,127],lf:[0,20,40,63]}},partitionsLog2:1},
    {keyframe:false,profile,q:{yac:20},level:5,probIntra:140,segmentation:{updateMap:false,data:{abs:false,quant:[-5,5,-20,30],lf:[10,-10,3,-3]}},lfDelta:{update:{ref:[null,10,null,-10],mode:[null,null,20,null]}}},
  ];
  const shapes:readonly (readonly [number,number,number,number])[]=[[1,48,32,0],[2,33,17,0],[3,80,48,1],[4,17,65,2],[5,64,40,3],[6,1,1,0],[7,160,16,0],[8,24,120,0]];
  for(const [seed,w,h,profile] of shapes){
    const synth=new Vp8Synth(seed,arithmetic==='aarch64'?'neon':'c');
    const packets=script(w,h,profile).map(spec=>synth.frame(spec).packet);
    const name=`synth-${seed}.ivf`;writeFileSync(join(root,name),synthIvf(packets,w,h));
    await compare(['-i',name,'-f','framemd5'],'out.md5');
    await compare(['-i',name,'-f','rawvideo'],'out.yuv');
  }
},1800000);

it('copies VP8 and VP9 into the ivf muxer from IVF and WebM/Matroska like Native',async()=>{
  for(const file of ['base.ivf','altref.ivf','odd.ivf','parts8.ivf'])await compare(['-i',file,'-c','copy'],'out.ivf');
  await compare(['-i','header.ivf','-c:v','copy','-f','ivf'],'out.bin');
  await compare(['-i','offset.ivf','-c','copy'],'out.ivf');
  await compare(['-i','base.ivf','-c','copy','-frames:v','5'],'out.ivf');
  // Leading inter frames are dropped by of_streamcopy (the parser's key flag).
  await compare(['-i',patchIvf('base.ivf','nokey.ivf',()=>undefined,1),'-c','copy'],'out.ivf');
  for(const file of ['base.webm','altref.webm','realtime-offset.webm','odd-tall-aspect.mkv','vp8-opus.webm','webm-vp8.webm','webm-vp9.webm','webm-vp9-opus.webm'])await compare(['-i',file,'-c','copy'],'out.ivf');
  await compare(['-i','webm-vp9-opus.webm','-map','0:v','-c:v','copy','-f','ivf'],'out.ivf');
  await compare(['-i','webm-vp9.webm','-c','copy','-vframes','4'],'out.ivf');
},900000);

it('refuses unported inputs and outputs explicitly before writing',async()=>{
  // Native drops the leading inter frames with decoding errors; the port refuses.
  await refused(['-i','nokey.ivf','-f','framemd5'],'out.md5',/without a prior keyframe/);
  // A truncated coefficient partition: Native emits the frame with undecoded rows.
  await refused(['-i',truncateIvf('base.ivf','truncated.ivf',0,0.3),'-f','framemd5'],'out.md5',/remaining macroblock rows undecoded/);
  await refused(['-i',truncateIvf('parts8.ivf','partitions.ivf',4,0.6),'-f','framemd5'],'out.md5',/Invalid partitions/);
  const vp9=spawnSync(native,['-v','error','-y','-i',join(root,'webm-vp9.webm'),'-c','copy',join(root,'vp9.ivf')]);expect(vp9.status).toBe(0);
  await refused(['-i','vp9.ivf','-f','framemd5'],'out.md5',/VP9 decoding is not implemented/);
  // The clamping_type bit: with frame threads Native tags only the key frame thread's pictures full range.
  const clampSynth=new Vp8Synth(11,arithmetic==='aarch64'?'neon':'c');
  writeFileSync(join(root,'clamp.ivf'),synthIvf([clampSynth.frame({keyframe:true,width:32,height:32,clamp:1,level:8}).packet,clampSynth.frame({keyframe:false,level:8}).packet],32,32));
  await refused(['-i','clamp.ivf','-f','framemd5'],'out.md5',/clamping_type/);
  await refused(['-i',patchIvf('base.ivf','ms.ivf',(view,frames)=>{view.setUint32(16,1000,true);for(const frame of frames)view.setBigInt64(frame.at+4,view.getBigInt64(frame.at+4,true)*100n,true);}),'-f','framemd5'],'out.md5',/time bases outside/);
  await refused(['-i','base.ivf','-vf','scale=32:32','-f','rawvideo'],'out.yuv',/-vf on decoded IVF/);
  await refused(['-i','base.ivf','-pix_fmt','rgb24','-f','rawvideo'],'out.yuv',/Converting decoded VP8/);
  await refused(['-i','base.ivf','-ss','0.5','-f','framemd5'],'out.md5',/-ss on decoded IVF/);
  await refused(['-i','vp8-opus.webm','-f','framemd5'],'out.md5',/accompanied by other streams/);
  await refused(['-i','base.webm','-c','copy','-f','framemd5'],'out.md5',/WebM input is not implemented here/);
},600000);

it('maps only the VP8 track: repeated maps and maps that select another stream are refused, the track\'s own index is followed',async()=>{
  // Native: a Matroska file whose stream 0 is the Opus track and stream 1 the VP8 track.
  const remux=spawnSync(native,['-v','error','-y','-i',join(root,'vp8-opus.webm'),'-map','0:a','-map','0:v','-c','copy',join(root,'av.webm')]);expect(remux.status).toBe(0);
  /** Native exits with `status`; the port refuses before writing anything, with an explicit message. */
  const refusedNative=async(args:readonly string[],output:string,message:RegExp,status:number)=>{
    const id=serial++,nativeDirectory=join(root,'native',String(id));mkdirSync(nativeDirectory,{recursive:true});mkdirSync(join(root,'port',String(id)),{recursive:true});
    const run=spawnSync(native,['-v','quiet','-nostdin','-y',...args.map(arg=>isInput(arg)?join(root,arg):arg),join(nativeDirectory,output)],{encoding:'utf8',timeout:60000,cwd:root});
    expect(run.status,`${args.join(' ')} native`).toBe(status);
    const result=await api.exec(['-y',...args.map(arg=>isInput(arg)?'/'+arg:arg),`/port/${id}/${output}`]);
    expect(result.exitCode,args.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
    expect(String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message),args.join(' ')).toMatch(message);
    expect(readdirSync(join(root,'port',String(id)))).toEqual([]);
  };
  // Each -map is its own output stream in Native (two framemd5/rawvideo streams, or an ivf muxer error).
  await refused(['-i','base.ivf','-f','framemd5','-map','0:v:0','-map','0:v:0'],'out.md5',/Several -map options/);
  await refused(['-i','base.webm','-map','0:v:0','-map','0:v:0','-f','framemd5'],'out.md5',/Several -map options/);
  await refused(['-i','base.ivf','-map','0','-map','0','-f','rawvideo'],'out.yuv',/Several -map options/);
  await refusedNative(['-i','base.ivf','-c','copy','-map','0','-map','0:v'],'out.ivf',/Several -map options/,234);
  // 0:0 is the Opus track here: Native finds no video stream for framemd5/ivf and no audio encoder for rawvideo.
  await refusedNative(['-i','av.webm','-map','0:0','-an','-f','framemd5'],'out.md5',/does not select the VP8 track/,234);
  await refusedNative(['-i','av.webm','-map','0:0','-c','copy'],'out.ivf',/does not select the VP8 track/,234);
  await refusedNative(['-i','av.webm','-map','0:0','-f','rawvideo'],'out.yuv',/does not select the VP8 track/,8);
  // -map 0 maps the audio track too unless -an drops it.
  await refusedNative(['-i','av.webm','-map','0','-f','rawvideo'],'out.yuv',/also maps the input's audio/,8);
  await refusedNative(['-i','av.webm','-map','0','-c','copy'],'out.ivf',/also maps the input's audio/,234);
  // The VP8 track's own index, and -map 0 with the audio disabled.
  await compare(['-i','av.webm','-map','0:1','-an','-f','framemd5'],'out.md5');
  await compare(['-i','av.webm','-map','0','-an','-f','framemd5'],'out.md5');
  await compare(['-i','av.webm','-map','0:1','-f','rawvideo'],'out.yuv');
  await compare(['-i','av.webm','-map','0:1','-c','copy'],'out.ivf');
  await compare(['-i','av.webm','-map','0','-an','-c','copy'],'out.ivf');
  await compare(['-i','base.ivf','-map','0:0','-f','framemd5'],'out.md5');
  await compare(['-i','base.ivf','-map','0','-c','copy'],'out.ivf');
},600000);

it('runs through the Node CLI launcher like Native',()=>{
  const cli=mkdtempSync(join(root,'cli-'));
  copyFileSync(join(fixtures,'altref.ivf'),join(cli,'in.ivf'));copyFileSync(join(fixtures,'base.webm'),join(cli,'in.webm'));
  for(const [index,command] of [['-i','in.ivf','-f','framemd5','out.md5'],['-i','in.ivf','out.yuv'],['-i','in.webm','-c','copy','out.ivf']].entries()){
    const name=command.at(-1)!,nativeName=`native-${index}-${name}`,edgeName=`edge-${index}-${name}`;
    const reference=spawnSync(native,['-v','error','-y',...command.slice(0,-1).map(arg=>arg.startsWith('in.')?join(cli,arg):arg),join(cli,nativeName)]);
    expect(reference.status).toBe(0);
    const run=spawnSync(process.execPath,['tools/cli/run.mjs','--root',cli,'--max-buffer-bytes','4194304','--max-resident-bytes','268435456','--','-y',...command.slice(0,-1).map(arg=>arg.startsWith('in.')?'/'+arg:arg),`/${edgeName}`],{encoding:'utf8',timeout:120000});
    expect(run.status,run.stderr+run.stdout).toBe(0);
    expect(readFileSync(join(cli,edgeName)).equals(readFileSync(join(cli,nativeName))),command.join(' ')).toBe(true);
  }
},300000);
