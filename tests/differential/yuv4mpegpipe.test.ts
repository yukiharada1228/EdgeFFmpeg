import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend,WriteHandle} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
import {pngCase} from '../helpers/png-cases.js';
import {pngPhysicalChunk,withPngPhysical} from '../helpers/png-phys-cases.js';
import {hasPngCliReferencePin,pinnedPngCliReference} from '../helpers/png-reference.js';
const ffmpeg=resolve('.build/reference/ffmpeg');
/** Ramps, extremes and LCG noise so every plane and row offset is distinguishable. */
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%3===2?seed>>>24:i%7===0?0:i%7===3?255:(i*37+salt*13)&255;});};
interface Run {exitCode:number;bytes:Uint8Array|null;opened:number;committed:boolean;diagnostics:readonly {code:string;message:string}[]}
/** Frontend over in-memory inputs; counts destination opens so refusals can prove nothing was opened. */
async function runEdge(files:ReadonlyMap<string,Uint8Array>,argv:readonly string[],backend:ExecutionBackend=createMediaBackend({pixelArithmetic:'scalar'})):Promise<Run>{
 let opened=0,sink:ReturnType<typeof collectingOutput>|undefined;
 const result=await new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite():Promise<WriteHandle>{opened++;sink=collectingOutput();return sink.output;}},backend,budget:{maxResidentBytes:1<<23,maxBufferBytes:1<<17,maxPendingPackets:8,maxCpuTimeMs:20000}}).exec(argv);
 return {exitCode:result.exitCode,bytes:sink?.committed?sink.bytes():null,opened,committed:sink?.committed??false,diagnostics:result.diagnostics as Run['diagnostics']};
}
const native=(args:readonly string[],input?:Uint8Array)=>spawnSync(ffmpeg,['-hide_banner','-v','error','-cpuflags','0',...args],{timeout:20000,maxBuffer:1<<26,...(input?{input}:{})});
const sources=[['yuv420p',5,3],['yuv420p',7,5],['yuv420p',1,1],['yuv422p',7,5],['yuv444p',5,3],['gray',7,5],['gray',4,2],['rgb24',5,3],['yuva420p',6,4],['nv12',6,4],['gbrp',5,3]] as const;
const variants:readonly (readonly string[])[]=[
 [],['-c:v','rawvideo'],['-c:v','wrapped_avframe'],['-vcodec','rawvideo'],['-codec:v:0','wrapped_avframe'],
 ['-pix_fmt','yuv420p'],['-pix_fmt','yuv422p'],['-pix_fmt','yuv444p'],['-pix_fmt','gray'],['-pix_fmt','gray','-c:v','rawvideo'],
 ['-vf','vflip'],['-vf','scale=4:2'],['-vf','hflip,scale=6:4'],['-vf','format=gray'],['-s','3x5'],
 ['-r','10'],['-r','30000/1001'],['-r','50'],['-r','24','-pix_fmt','yuv444p'],['-frames:v','2'],['-frames:v','0'],['-t','0.05'],['-ss','0.04'],['-t','0'],
 ['-aspect','4:3'],['-aspect','16:9','-vf','scale=4:2'],['-flags','+ildct'],['-flags:v','ilme'],['-flags','+ildct-ildct'],['-flags','+bitexact'],
 ['-chroma_sample_location','left'],['-chroma_sample_location','topleft'],['-chroma_sample_location','3'],['-chroma_sample_location:v','center'],['-chroma_sample_location','left','-pix_fmt','yuv422p'],
 ['-strict','-1'],['-strict','unofficial'],['-strict:v','experimental'],['-strict','very'],
 ['-enc_time_base','1:100'],['-fpsmax','10'],['-fps_mode','passthrough'],['-bitexact'],
];
/** Same exit status. Published output must match Native's bytes; a Native
 * yuv4_init refusal must match its message with the destination never opened. */
async function compare(label:string,reference:ReturnType<typeof native>,edge:Run):Promise<'accepted'|'refused'>{
 expect(reference.error,label).toBeUndefined();expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)+String(reference.stderr)).toBe(reference.status);
 if(edge.committed){expect(Buffer.from(edge.bytes!),label).toEqual(reference.stdout);return 'accepted';}
 expect(reference.stdout.length,label).toBe(0);expect(edge.opened,label).toBe(0);expect(String(reference.stderr),label).toContain(edge.diagnostics.at(-1)!.message);return 'refused';
}
it('matches native yuv4mpegpipe bytes for declared rawvideo across formats, codecs, header tags, filters and clocks',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-y4m-raw-'));const counts={accepted:0,refused:0};
 try{
  for(const [format,width,height] of sources){
   const input=pattern(pixelLayout(format,width,height).bytes*3,width*31+height),file=join(root,'input.raw');writeFileSync(file,input);const files=new Map([['/in',input]]);
   for(const variant of variants){
    const before=['-f','rawvideo','-pixel_format',format,'-s',`${width}x${height}`],label=`${format}/${width}x${height}/${variant.join(' ')}`;
    counts[await compare(label,native([...before,'-i',file,...variant,'-f','yuv4mpegpipe','-']),await runEdge(files,[...before,'-i','/in',...variant,'-f','yuv4mpegpipe','/out.y4m']))]++;
   }
  }
  expect(counts).toEqual({accepted:333,refused:140});
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native yuv4mpegpipe stream rates from declared input rates, the rawvideo rate probe and empty or partial inputs',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-y4m-rate-'));const counts={accepted:0,refused:0};
 try{
  for(const frames of [0,1,3,7])for(const tail of [0,5]){
   const frameBytes=pixelLayout('yuv420p',5,3).bytes,input=pattern(frameBytes*frames+tail,frames*7+tail),file=join(root,'input.raw');writeFileSync(file,input);const files=new Map([['/in',input]]);
   for(const rate of [[],['-t','0'],['-ss','1'],['-framerate','30000/1001'],['-framerate','1/3'],['-framerate','12.5'],['-r','5']])for(const variant of [[],['-r','25'],['-frames:v','1'],['-pix_fmt','gray']]){
    const before=['-f','rawvideo','-pixel_format','yuv420p','-s','5x3',...rate],label=`${frames}+${tail}/${rate.join(' ')}/${variant.join(' ')}`;
    // Pre-existing rawvideo gap, independent of the muxer: an input seek past a corrupt tail exits 69 in Native.
    if(rate[0]==='-ss'&&tail)continue;
    counts[await compare(label,native([...before,'-i',file,...variant,'-f','yuv4mpegpipe','-']),await runEdge(files,[...before,'-i','/in',...variant,'-f','yuv4mpegpipe','/out.y4m']))]++;
   }
  }
  expect(counts).toEqual({accepted:208,refused:0});
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
/** Image streams encoded by the reference itself: three frames per stream. */
function imageStream(root:string,codec:'bmp'|'qoi'|'pbm',pixelFormat:string,width:number,height:number,salt:number):Uint8Array{
 const raw=join(root,'image-source.raw');writeFileSync(raw,pattern(pixelLayout(pixelFormat,width,height).bytes*3,salt));
 const encoded=native(['-f','rawvideo','-pixel_format',pixelFormat,'-s',`${width}x${height}`,'-i',raw,'-c:v',codec,'-f','image2pipe','-']);
 expect(encoded.status,String(encoded.stderr)).toBe(0);return Uint8Array.from(encoded.stdout);
}
const imageVariants:readonly (readonly string[])[]=[
 [],['-pix_fmt','yuv420p'],['-pix_fmt','yuv422p'],['-pix_fmt','yuv444p'],['-pix_fmt','gray'],['-c:v','rawvideo','-pix_fmt','yuv444p'],['-vf','scale=4:2','-pix_fmt','yuv420p'],['-vf','vflip,format=gray'],
 ['-r','10','-pix_fmt','gray'],['-frames:v','2','-pix_fmt','yuv420p'],['-frames:v','0','-pix_fmt','gray'],['-t','0.05','-pix_fmt','yuv444p'],['-ss','0.04','-pix_fmt','yuv420p'],
 ['-aspect','4:3','-pix_fmt','yuv420p'],['-flags','+ildct','-pix_fmt','gray'],['-chroma_sample_location','topleft','-pix_fmt','yuv420p'],['-strict','-1','-pix_fmt','yuv422p'],['-s','6x4','-pix_fmt','yuv420p'],
];
it('matches native yuv4mpegpipe bytes for BMP, QOI and PBM image streams on declared and probed routes',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-y4m-image-'));const counts={accepted:0,refused:0},extra={accepted:0,refused:0};
 try{
  for(const [codec,pixelFormat,width,height,pipe] of [['bmp','bgr24',5,3,'bmp_pipe'],['bmp','pal8',7,5,'bmp_pipe'],['bmp','gray',4,3,'bmp_pipe'],['qoi','rgba',5,3,'qoi_pipe'],['qoi','rgb24',7,5,'qoi_pipe'],['pbm','monow',9,3,'pbm_pipe'],['pbm','monow',7,5,'pbm_pipe']] as const){
   const input=imageStream(root,codec,pixelFormat,width,height,width*height),file=join(root,'image.bin');writeFileSync(file,input);const files=new Map([['/in',input]]);
   for(const route of [['-f','image2pipe','-c:v',codec],['-f',pipe],[]])for(const variant of imageVariants){
    const label=`${codec}/${pixelFormat}/${width}x${height}/${route.join(' ')}/${variant.join(' ')}`;
    counts[await compare(label,native([...route,'-i',file,...variant,'-f','yuv4mpegpipe','-']),await runEdge(files,[...route,'-i','/in',...variant,'-f','yuv4mpegpipe','/out.y4m']))]++;
   }
   // Input selections that may leave the filter graph unconfigured.
   for(const route of [['-ss','1','-f',pipe],['-t','0','-f',pipe],['-ss','0.04','-f',pipe]])for(const variant of [['-pix_fmt','gray'],['-pix_fmt','yuv420p']]){
    const label=`${codec}/${pixelFormat}/${width}x${height}/${route.join(' ')}/${variant.join(' ')}`;
    extra[await compare(label,native([...route,'-i',file,...variant,'-f','yuv4mpegpipe','-']),await runEdge(files,[...route,'-i','/in',...variant,'-f','yuv4mpegpipe','/out.y4m']))]++;
   }
  }
  expect(counts).toEqual({accepted:357,refused:21});expect(extra).toEqual({accepted:42,refused:0});
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
/** The pinned PNG references link no yuv4mpegpipe muxer. Their rawvideo run
 * supplies the frame bytes, and the verbose output stream dump supplies the
 * encoder fields yuv4_write_header reads: pixel format, range, field order,
 * chroma location, dimensions, SAR and the stream time base (integral here). */
function pngOracle(stderr:string,stdout:Uint8Array):{readonly pixelFormat:string;readonly expected:(header:boolean)=>Uint8Array}{
 const output=stderr.slice(stderr.indexOf('Output #0, rawvideo')),start=output.indexOf('Stream #0:0: Video: rawvideo');expect(start,stderr).toBeGreaterThanOrEqual(0);
 const line=output.slice(start,output.indexOf('\n',start)),format=/^Stream #0:0: Video: rawvideo(?:, 1 reference frame)?(?: \([^)]*\))?, (\w+)/.exec(line);expect(format,line).not.toBeNull();
 let at=format![0].length,details:string[]=[];
 if(line[at]==='('){let depth=0,end=at;for(;end<line.length;end++){if(line[end]==='(')depth++;else if(line[end]===')'&&--depth===0)break;}details=line.slice(at+1,end).split(', ');at=end+1;}
 const rest=line.slice(at),size=/^, (\d+)x(\d+)(?: \[SAR (\d+):(\d+) DAR [^\]]+\])?/.exec(rest),tbn=/, (\d+) tbn/.exec(rest);expect(size,line).not.toBeNull();expect(tbn,line).not.toBeNull();
 const pixelFormat=format![1]!,width=Number(size![1]),height=Number(size![2]),chroma=details.includes('left')?' C420mpeg2 XYSCSS=420MPEG2':details.includes('topleft')?' C420paldv XYSCSS=420PALDV':' C420jpeg XYSCSS=420JPEG';
 const colorspace=({gray:' Cmono',yuv420p:chroma,yuv422p:' C422 XYSCSS=422',yuv444p:' C444 XYSCSS=444'} as Record<string,string>)[pixelFormat]??'';
 const field=details.some(item=>item.startsWith('bottom'))?'b':details.some(item=>item.startsWith('top'))?'t':'p',range=details.includes('pc')?' XCOLORRANGE=FULL':details.includes('tv')?' XCOLORRANGE=LIMITED':'';
 const header=`YUV4MPEG2 W${width} H${height} F${tbn![1]}:1 I${field} A${size![3]?`${size![3]}:${size![4]}`:'0:0'}${colorspace}${range}\n`;
 return {pixelFormat,expected(withHeader){
  if(!colorspace)return new Uint8Array(0);const frameBytes=pixelLayout(pixelFormat,width,height).bytes;expect(stdout.length%frameBytes,line).toBe(0);
  const parts=[Buffer.from(withHeader?header:'')];for(let offset=0;offset<stdout.length;offset+=frameBytes)parts.push(Buffer.from('FRAME\n'),Buffer.from(stdout.subarray(offset,offset+frameBytes)));return Uint8Array.from(Buffer.concat(parts));
 }};
}
const pngVariants:readonly (readonly string[])[]=[
 [],['-pix_fmt','yuv420p'],['-pix_fmt','yuv422p'],['-pix_fmt','yuv444p'],['-pix_fmt','gray'],['-pix_fmt','yuv420p','-color_range','tv'],['-pix_fmt','gray','-color_range','tv'],
 ['-r','10','-pix_fmt','gray'],['-frames:v','2','-pix_fmt','yuv420p'],['-frames:v','0','-pix_fmt','yuv444p'],['-aspect','4:3','-pix_fmt','yuv420p'],['-vf','scale=4:2,format=yuv420p'],['-vf','vflip','-pix_fmt','gray','-c:v','rawvideo'],
 ['-flags','+ildct','-pix_fmt','yuv422p'],['-chroma_sample_location','left','-pix_fmt','yuv420p'],['-s','6x4','-pix_fmt','yuv444p'],
];
it.skipIf(!hasPngCliReferencePin)('matches the Native PNG rawvideo frames and encoder stream fields as yuv4mpegpipe on the PNG path',async()=>{
 const binary=pinnedPngCliReference(),counts={accepted:0,refused:0};
 for(const [type,depth,physical] of [[0,8,false],[2,8,false],[6,8,false],[3,8,false],[0,16,false],[2,8,true],[0,8,true]] as const){
  const input=Uint8Array.from(Buffer.concat([0,1,2].map(seed=>{const data=pngCase(5,3,depth,type,0,1,false,64,false,seed).data;return physical?withPngPhysical(data,[pngPhysicalChunk(3,2)]):data;}))),files=new Map([['/in',input]]);
  const plans=[...(depth===16?pngVariants.filter(variant=>!variant.length||variant.join(' ')==='-pix_fmt gray'):pngVariants).map(variant=>({seek:[] as string[],variant})),
   // Input selections that drop every frame before the graph leave the encoder range unspecified.
   ...(depth===8&&!physical&&type<3?[['-ss','0.04'],['-ss','1'],['-t','0']].flatMap(seek=>[['-pix_fmt','gray'],['-pix_fmt','yuv420p']].map(variant=>({seek,variant}))):[])];
  for(const {seek,variant} of plans){
   const label=`c${type}d${depth}${physical?'/pHYs':''}/${seek.join(' ')}/${variant.join(' ')}`,before=['-cpuflags','0',...seek,'-f','image2pipe','-c:v','png'];
   const reference=spawnSync(binary,['-hide_banner','-v','verbose',...before,'-i','pipe:0',...variant,'-f','rawvideo','pipe:1'],{input,timeout:20000,maxBuffer:1<<26});expect(reference.status,label+String(reference.stderr)).toBe(0);
   const oracle=pngOracle(String(reference.stderr),Uint8Array.from(reference.stdout)),edge=await runEdge(files,[...before,'-i','/in',...variant,'-f','yuv4mpegpipe','/out.y4m']);
   const expected=oracle.expected(true);
   if(expected.length){expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.from(edge.bytes!),label).toEqual(Buffer.from(expected));counts.accepted++;}
   else{expect(edge.exitCode,label).toBe(183);expect(edge.opened,label).toBe(0);expect(edge.diagnostics.at(-1)?.message,label).toContain('ERROR: yuv4mpeg can only handle');counts.refused++;}
  }
 }
 expect(counts).toEqual({accepted:105,refused:5});
},600000);
it('refuses like native before opening the output: codecs, pixel formats and AVOption values',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-y4m-refusal-'));let checked=0;
 try{
  const yuv=pattern(pixelLayout('yuv420p',5,3).bytes*2,3),rgb=pattern(pixelLayout('rgb24',5,3).bytes*2,4);writeFileSync(join(root,'yuv.raw'),yuv);writeFileSync(join(root,'rgb.raw'),rgb);
  const files=new Map([['/yuv',yuv],['/rgb',rgb]]);
  for(const [source,options,status,message] of [
   ['rgb',[],183,'ERROR: yuv4mpeg can only handle'],['rgb',['-strict','-1'],183,'ERROR: yuv4mpeg can only handle'],['yuv',['-pix_fmt','yuva420p','-strict','experimental'],183,'ERROR: yuv4mpeg can only handle'],['yuv',['-pix_fmt','nv12'],183,'ERROR: yuv4mpeg can only handle'],['yuv',['-c:v','rawvideo','-pix_fmt','rgb24'],183,'ERROR: yuv4mpeg can only handle'],
   ['yuv',['-c:v','bmp'],183,'ERROR: Codec not supported.'],['yuv',['-c:v','qoi'],183,'ERROR: Codec not supported.'],['yuv',['-vcodec','pbm'],183,'ERROR: Codec not supported.'],
   ['yuv',['-strict','foo'],234,null],['yuv',['-strict:v','foo'],234,null],['yuv',['-strict','2147483648'],222,null],['yuv',['-flags','+foo'],234,null],['yuv',['-chroma_sample_location','foo'],234,null],['yuv',['-chroma_sample_location','-1'],222,null],['yuv',['-chroma_sample_location','all'],222,null],
  ] as const){
   const pixel=source==='rgb'?'rgb24':'yuv420p',before=['-f','rawvideo','-pixel_format',pixel,'-s','5x3'],label=`${source}/${options.join(' ')}`;
   const reference=native([...before,'-i',join(root,`${source}.raw`),...options,'-f','yuv4mpegpipe','-']),edge=await runEdge(files,[...before,'-i',`/${source}`,...options,'-f','yuv4mpegpipe','/out.y4m']);
   expect(reference.status,label).toBe(status);expect(reference.stdout.length,label).toBe(0);expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(status);expect(edge.opened,label).toBe(0);
   if(message!==null){expect(String(reference.stderr),label).toContain(message);expect(edge.diagnostics.at(-1)!.message,label).toContain(message);}checked++;
  }
  // Scoped refusals with no Native counterpart: explicit, before any output exists.
  for(const argv of [
   ['-f','rawvideo','-pixel_format','yuv420p','-s','5x3','-i','/yuv','-c:v','copy','-f','yuv4mpegpipe','/out.y4m'],
   ['-f','rawvideo','-pixel_format','yuv420p','-s','5x3','-i','/yuv','-flags','+gray','-f','yuv4mpegpipe','/out.y4m'],
   ['-f','rawvideo','-pixel_format','yuv420p','-s','5x3','-i','/yuv','-c:v','mpeg4','-f','yuv4mpegpipe','/out.y4m'],
   ['-f','rawvideo','-pixel_format','yuv420p','-s','5x3','-i','/yuv','-filter_complex','[0:v]null[v]','-map','[v]','-f','yuv4mpegpipe','/out.y4m'],
   ['-f','rawvideo','-pixel_format','yuv420p','-s','5x3','-i','/yuv','-f','yuv4mpegpipe','/a.y4m','-f','rawvideo','/b.raw'],
  ]){const edge=await runEdge(files,argv);expect(edge.exitCode,argv.join(' ')).toBe(1);expect(edge.diagnostics.at(-1)!.code,argv.join(' ')).toBe('unsupported-command');expect(edge.opened).toBe(0);checked++;}
  expect(checked).toBe(20);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('selects yuv4mpegpipe from the .y4m extension like native and honours option dictionary order',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-y4m-extension-'));let compared=0;
 try{
  const input=pattern(pixelLayout('yuv422p',7,5).bytes*3,11),files=new Map([['/in',input]]);writeFileSync(join(root,'in.raw'),input);
  for(const [name,options] of [['out.y4m',[]],['OUT.Y4M',['-pix_fmt','gray']],['clip.y4m',['-flags','+ildct','-flags','ilme','-flags','-ilme']],['clip.y4m',['-flags','+ildct','-flags','+ilme']],['clip.y4m',['-strict:a','1','-flags','-1.7']],['clip.y4m',['-chroma_sample_location','1.5','-pix_fmt','yuv420p']],['clip.y4m',['-chroma_sample_location','0.5','-pix_fmt','yuv420p']]] as const){
   const before=['-f','rawvideo','-pixel_format','yuv422p','-s','7x5'],path=join(root,name);rmSync(path,{force:true});
   const reference=native([...before,'-i',join(root,'in.raw'),...options,'-y',path]);expect(reference.status,String(reference.stderr)).toBe(0);
   const edge=await runEdge(files,[...before,'-i','/in',...options,'/'+name]);expect(edge.exitCode,JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.from(edge.bytes!)).toEqual(readFileSync(path));expect(existsSync(path)).toBe(true);compared++;
  }
  expect(compared).toBe(7);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it.skipIf(!hasPngCliReferencePin)('takes the bottom-first field order of Adam7 PNG frames from the frame enc_open configures from like native',async()=>{
 const binary=pinnedPngCliReference(),counts={accepted:0,refused:0},fields={p:0,b:0};
 // Interlace method per frame: Adam7 throughout, and mixed streams where the first encoded frame decides.
 for(const [type,depth,methods] of [[0,8,[1,1,1]],[2,8,[1,1,1]],[6,8,[1,1,1]],[3,8,[1,1,1]],[0,16,[1,1,1]],[0,8,[1,0,0]],[2,8,[0,1,1]]] as const){
  const input=Uint8Array.from(Buffer.concat(methods.map((method,seed)=>pngCase(5,3,depth,type,method,1,false,64,false,seed).data))),files=new Map([['/in',input]]);
  for(const [seek,variant] of [[[],[]],[[],['-pix_fmt','yuv420p']],[[],['-pix_fmt','gray']],[[],['-pix_fmt','yuv444p','-c:v','rawvideo']],[[],['-flags','+ildct','-pix_fmt','yuv422p']],[[],['-vf','scale=4:2,format=yuv420p']],[[],['-r','10','-pix_fmt','gray']],[[],['-frames:v','0','-pix_fmt','gray']],
   [['-ss','0.04'],['-pix_fmt','yuv420p']],[['-ss','1'],['-pix_fmt','gray']],[['-t','0'],['-pix_fmt','yuv420p']]] as const){
   // 16-bit sources keep to the conversions the PNG path implements (see the progressive PNG case above).
   if(depth===16&&!(seek.length===0&&(variant.length===0||variant.join(' ')==='-pix_fmt gray')))continue;
   const label=`c${type}d${depth}/${methods.join('')}/${seek.join(' ')}/${variant.join(' ')}`,before=['-cpuflags','0',...seek,'-f','image2pipe','-c:v','png'];
   const reference=spawnSync(binary,['-hide_banner','-v','verbose',...before,'-i','pipe:0',...variant,'-f','rawvideo','pipe:1'],{input,timeout:20000,maxBuffer:1<<26});expect(reference.status,label+String(reference.stderr)).toBe(0);
   const oracle=pngOracle(String(reference.stderr),Uint8Array.from(reference.stdout)),edge=await runEdge(files,[...before,'-i','/in',...variant,'-f','yuv4mpegpipe','/out.y4m']),expected=oracle.expected(true);
   if(expected.length){expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(0);expect(Buffer.from(edge.bytes!),label).toEqual(Buffer.from(expected));fields[Buffer.from(expected).toString('latin1').split('\n')[0]!.includes(' Ib ')?'b':'p']++;counts.accepted++;}
   else{expect(edge.exitCode,label).toBe(183);expect(edge.opened,label).toBe(0);counts.refused++;}
  }
 }
 expect(counts).toEqual({accepted:63,refused:5});expect(fields).toEqual({p:19,b:44});
},600000);
it('fails stream selection like native for audio-only inputs before opening the output',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-y4m-audio-'));let checked=0;
 try{
  const raw=Uint8Array.from({length:1600},(_,i)=>(i*29+7)&255),rawFile=join(root,'a.raw');writeFileSync(rawFile,raw);
  const encode=(name:string,args:readonly string[])=>{const reference=native(['-f','s16le','-ar','8000','-ac','1','-i',rawFile,...args,'-y',join(root,name)]);expect(reference.status,String(reference.stderr)).toBe(0);return Uint8Array.from(readFileSync(join(root,name)));};
  const inputs=new Map<string,Uint8Array>([['a.wav',encode('a.wav',['-c:a','pcm_s16le'])],['f.wav',encode('f.wav',['-c:a','pcm_f32le'])],['ima.wav',encode('ima.wav',['-c:a','adpcm_ima_wav'])],['a.flac',encode('a.flac',['-c:a','flac'])],['a.raw',raw]]);
  const files=new Map([...inputs].map(([name,data])=>['/'+name,data] as const));
  for(const [name,before,options] of [
   ['a.wav',[],[]],['a.wav',[],['-vn']],['a.wav',[],['-an']],['a.wav',[],['-c:v','rawvideo']],['a.wav',[],['-pix_fmt','gray','-flags','+ildct']],['a.wav',['-f','wav'],[]],['f.wav',[],[]],
   ['ima.wav',[],[]],['ima.wav',['-f','wav'],['-vn']],['a.flac',[],[]],['a.raw',['-f','s16le','-ar','8000','-ac','1'],[]],['a.raw',['-f','s16le','-ar','8000','-ac','1'],['-strict','-1']],
  ] as const){
   const label=`${name}/${before.join(' ')}/${options.join(' ')}`,reference=native([...before,'-i',join(root,name),...options,'-f','yuv4mpegpipe','-']),edge=await runEdge(files,[...before,'-i','/'+name,...options,'-f','yuv4mpegpipe','/out.y4m']);
   expect(reference.status,label).toBe(234);expect(reference.stdout.length,label).toBe(0);expect(String(reference.stderr),label).toContain('Output file does not contain any stream');
   expect(edge.exitCode,label+JSON.stringify(edge.diagnostics)).toBe(234);expect(edge.opened,label).toBe(0);expect(edge.diagnostics.at(-1)!.message,label).toBe('Output file does not contain any stream');checked++;
  }
  expect(checked).toBe(12);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
