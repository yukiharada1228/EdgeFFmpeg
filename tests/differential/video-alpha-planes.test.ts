import {expect,it} from 'vitest';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterChain,compileMultiInputVideoFilterGraph,createReplayVideoExecution} from '@edge-ffmpeg/avfilter';
import type {ReplayVideoSource} from '@edge-ffmpeg/avfilter';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
import {hasPngEncoderReferencePin,pinnedPngEncoderReference} from '../helpers/png-reference.js';
// alphaextract and alphamerge against the pinned reference, including alphamerge with a second gray input.
const ffmpeg=resolve('.build/reference/ffmpeg');
const png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},(_,i)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return i%3?seed>>>24:i%9===0?0:i%9===3?255:(i*37+salt*13)&255;});};
const frontend=(files:ReadonlyMap<string,Uint8Array>,backend:ExecutionBackend,open:(path:string)=>ReturnType<typeof collectingOutput>['output'])=>new FFmpeg({filesystem:{async openRead(path){const input=files.get(path);if(!input)throw new Error('Missing '+path);return {size:BigInt(input.length),async readAt(offset,length){return input.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){return open(path);}},backend,budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:16,maxCpuTimeMs:60000}});
const media=()=>createMediaBackend({pixelArithmetic:'scalar',png:{module:png}});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,structuredClone(value));},async read(index:number){return structuredClone(records.get(index)) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:256,scheduler}});
const frame=(data:Uint8Array,format:string,width:number,height:number,n:number)=>{const bytes=pixelLayout(format,width,height).bytes;return decodeRawVideo({streamIndex:0,data:data.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:format,width,height},{maxFrameBytes:1<<22});};
const tight=(value:VideoFrameData)=>{const layout=pixelLayout(value.pixelFormat,value.width,value.height),out=new Uint8Array(layout.bytes);for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(value.planes[index]!.subarray(y*value.linesizes[index]!,y*value.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);return out;};
interface Input {readonly format:string;readonly width:number;readonly height:number;readonly rate:number;readonly data:Uint8Array}
const rawArgs=(input:Input,path:string)=>['-f','rawvideo','-pixel_format',input.format,'-video_size',`${input.width}x${input.height}`,'-framerate',String(input.rate),'-i',path];
const raw=(format:string,width:number,height:number,count:number,salt:number,rate=25):Input=>({format,width,height,rate,data:pattern(pixelLayout(format,width,height).bytes*count,salt)});
const lavfi=(root:string,name:string,source:string,format:string,width:number,height:number,frames:number):Input=>{const file=join(root,name);execFileSync(ffmpeg,['-y','-v','error','-f','lavfi','-i',`${source}=size=${width}x${height}:rate=25`,'-frames:v',String(frames),'-pix_fmt',format,'-f','rawvideo',file]);return {format,width,height,rate:25,data:new Uint8Array(readFileSync(file))};};
const hashes=(framemd5:Buffer)=>framemd5.toString().split('\n').filter(line=>/^0,/.test(line)).map(line=>line.split(',').at(-1)!.trim());
const md5s=(data:Uint8Array,size:number)=>Array.from({length:data.length/size},(_,n)=>createHash('md5').update(data.subarray(n*size,(n+1)*size)).digest('hex'));
it('matches native alphaextract on every executable alpha source and fails like native on sources without alpha',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-alphaextract-kernels-'));let count=0;const crashes:string[]=[];
 try{
  for(const source of ['rgba','argb','bgra','abgr','yuva420p','yuv420p','rgb24','gray','nv12','gbrp'] as const)for(const [width,height]of [[7,5],[16,12]] as const){
   const bytes=pixelLayout(source,width,height).bytes,input=pattern(bytes*2,width*height+source.length),file=join(root,'in.raw');writeFileSync(file,input);
   for(const description of ['alphaextract','alphaextract,hflip','vflip,alphaextract,negate']){
    const label=`${source}/${width}x${height}/${description}`;
    const native=spawnSync(ffmpeg,['-v','error','-cpuflags','0','-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`,'-i',file,'-vf',description,'-f','rawvideo','-'],{timeout:20000});
    if(['rgba','argb','bgra','abgr','yuva420p'].includes(source)){
     expect(native.status,label+native.stderr).toBe(0);
     const plan=compileVideoFilterChain(description).plan(source,width,height,{arithmetic:'scalar'});expect(plan.pixelFormat,label).toBe('gray');
     const outputs=[0,1].map(n=>plan.apply(frame(input,source,width,height,n),{maxFrameBytes:1<<22,maxStateBytes:plan.stateBytes}));
     expect(Buffer.concat(outputs.flatMap(output=>output.planes)),label).toEqual(native.stdout);
     if(description==='alphaextract')expect(outputs.map(output=>output.metadata.colorRange),label).toEqual([2,2]);
    }else{
     // Native reports EINVAL, except that an nv12 source behind vflip crashes it (SIGSEGV) in format negotiation; both open no output.
     expect(native.status,label).not.toBe(0);if(native.signal==='SIGSEGV')crashes.push(label);else expect(native.stderr.toString(),label).toContain('Requested planes not available.');
     expect(()=>compileVideoFilterChain(description).plan(source,width,height,{arithmetic:'scalar'}),label).toThrow('Requested planes not available.');
    }
    count++;
   }
  }
  expect(count).toBe(10*2*3);expect(crashes).toEqual(['nv12/7x5/vflip,alphaextract,negate','nv12/16x12/vflip,alphaextract,negate']);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native alphaextract framecrc, framemd5 and rawvideo on the media CLI and its graph path, and on the timed backend',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-alphaextract-cli-'));let count=0;
 try{
  const inputs=[lavfi(root,'a.raw','testsrc','rgba',40,30,3),lavfi(root,'b.raw','smptebars','yuva420p',48,32,3),raw('argb',9,7,4,11),raw('bgra',6,5,3,12)];
  for(const [index,input]of inputs.entries()){
   const files=new Map([['/in',input.data]]),file=join(root,`in${index}.raw`);writeFileSync(file,input.data);
   for(const [mode,filter]of [['linear',['-vf','alphaextract']],['linear',['-vf','hflip,alphaextract,vflip']],['graph',['-filter_complex','[0:v]split[a][b];[a]alphaextract[x];[b]alphaextract,negate[y];[x][y]hstack[out]','-map','[out]']]] as const){
    const label=`${index}/${filter.join(' ')}`;
    const native=(muxer:string)=>execFileSync(ffmpeg,['-v','error','-cpuflags','0',...rawArgs(input,file),...filter,'-bitexact','-f',muxer,'-']);
    const edge=async(muxer:string,backend:ExecutionBackend,extra:readonly string[]=[])=>{const sink=collectingOutput(),result=await frontend(files,backend,()=>sink.output).exec([...rawArgs(input,'/in'),...filter,...extra,'-bitexact','-f',muxer,'/out']);expect(result.exitCode,`${label}/${mode}`+JSON.stringify(result.diagnostics)).toBe(0);expect(sink.committed).toBe(true);return Buffer.from(sink.bytes());};
    const rawvideo=await edge('rawvideo',media());expect(rawvideo,label).toEqual(native('rawvideo'));
    expect(await edge('framecrc',media()),label).toEqual(native('framecrc'));
    const expected=hashes(native('framemd5'));expect(md5s(rawvideo,rawvideo.length/expected.length),label).toEqual(expected);
    for(const scheduler of ['producer','pull'] as const){
     const tail=['-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo'];
     const expectedTimed=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...rawArgs(input,file),...filter,...tail,'-bitexact','-f','framecrc','-']);
     expect(await edge('framecrc',timed(scheduler),tail),`${label}/${scheduler}`).toEqual(expectedTimed);
    }
    count++;
   }
  }
  expect(count).toBe(inputs.length*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it.skipIf(!hasPngEncoderReferencePin)('matches native gray PNG output of alphaextract (the PNG path takes single chains only)',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-alpha-png-'));let count=0;
 try{
  const main=lavfi(root,'m.raw','testsrc','rgba',32,24,2),key=lavfi(root,'k.raw','smptebars','gray',32,24,2),files=new Map([['/m',main.data],['/k',key.data]]);
  const bars=lavfi(root,'b.raw','smptebars','yuva420p',32,24,2);files.set('/b',bars.data);
  for(const [inputs,filter,format]of [[[main],['-vf','alphaextract'],'gray'],[[bars],['-vf','alphaextract,negate'],'gray']] as const){
   const paths=inputs.map(input=>input===main?['m.raw','/m']:['b.raw','/b']);
   const filtered=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...inputs.flatMap((input,index)=>rawArgs(input,join(root,paths[index]![0]!))),...filter,'-pix_fmt',format,'-f','rawvideo','-']);
   const native=execFileSync(pinnedPngEncoderReference(),['-v','error','-f','rawvideo','-pix_fmt',format,'-s','32x24','-framerate','25','-i','pipe:0','-c:v','png','-f','image2pipe','pipe:1'],{input:filtered});
   const sink=collectingOutput(),result=await frontend(files,media(),()=>sink.output).exec([...inputs.flatMap((input,index)=>rawArgs(input,paths[index]![1]!)),...filter,'-c:v','png','-f','image2pipe','/out.png']);
   expect(result.exitCode,filter.join(' ')+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),filter.join(' ')).toEqual(native);count++;
  }
  expect(count).toBe(2);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
/** [main, alpha, filter]: testsrc/smptebars mains with gray keys, framesync options and inputs of unequal length. */
function alphamergeCases(root:string){
 const testsrc=lavfi(root,'t.raw','testsrc','yuv420p',32,24,5),bars=lavfi(root,'s.raw','smptebars','gray',32,24,3),rgba=lavfi(root,'r.raw','testsrc','rgba',32,24,4),key=lavfi(root,'g.raw','testsrc','gray',32,24,6);
 return [
  [testsrc,bars,'alphamerge'],[rgba,key,'alphamerge'],[testsrc,key,'alphamerge=shortest=1'],[rgba,bars,'alphamerge=eof_action=endall'],
  [testsrc,bars,'alphamerge=eof_action=pass'],[rgba,bars,'alphamerge=repeatlast=0'],[raw('argb',9,7,5,21),raw('gray',9,7,3,22),'alphamerge'],[raw('abgr',6,5,3,23),raw('gray',6,5,5,24),'alphamerge=shortest=true'],
  [raw('bgra',6,4,4,25),raw('gray',6,4,4,26),'alphamerge=eof_action=repeat:repeatlast=1'],[raw('rgba',6,4,5,31),raw('gray',6,4,3,32),'alphamerge=repeatlast=0:eof_action=endall'],[raw('yuva420p',10,8,4,27),raw('gray',10,8,2,28),'alphamerge'],[raw('nv12',8,6,3,29),raw('gray',8,6,3,30),'alphamerge'],
 ] as const;
}
it('matches native alphamerge with a second gray input on the media CLI (stream path) and the timed backend (actor and timed paths)',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-alphamerge-cli-'));let count=0;
 try{
  for(const [main,alpha,filter]of alphamergeCases(root)){
   const files=new Map([['/main',main.data],['/alpha',alpha.data]]);writeFileSync(join(root,'main.raw'),main.data);writeFileSync(join(root,'alpha.raw'),alpha.data);
   // No vflip before alphamerge: native copies a negatively strided alpha plane with a negative width and crashes (see the docs).
   for(const graph of [`[0:v][1:v]${filter}[out]`,`[0:v]hflip[m];[1:v]hflip,negate[k];[m][k]${filter},split[x][y];[x]alphaextract[out];[y]nullsink`]){
    const label=`${main.format}/${alpha.format}/${graph}`,inputs=(a:string,b:string)=>[...rawArgs(main,a),...rawArgs(alpha,b)];
    const after=['-filter_complex',graph,'-map','[out]','-bitexact'];
    const native=(muxer:string,extra:readonly string[]=[])=>execFileSync(ffmpeg,['-v','error','-cpuflags','0',...inputs(join(root,'main.raw'),join(root,'alpha.raw')),...after,...extra,'-f',muxer,'-']);
    const edge=async(muxer:string,backend:ExecutionBackend,extra:readonly string[]=[])=>{const sink=collectingOutput(),result=await frontend(files,backend,()=>sink.output).exec(['-y',...inputs('/main','/alpha'),...after,...extra,'-f',muxer,'/out']);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);expect(sink.committed,label).toBe(true);return Buffer.from(sink.bytes());};
    expect(await edge('framecrc',media()),label).toEqual(native('framecrc'));
    const rawvideo=await edge('rawvideo',media());expect(rawvideo,label).toEqual(native('rawvideo'));
    const expected=hashes(native('framemd5',['-fps_mode','passthrough']));if(expected.length)expect(md5s(rawvideo,rawvideo.length/expected.length),label).toEqual(expected);
    const tail=['-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo'];
    for(const scheduler of ['producer','pull','activation'] as const)for(const muxer of ['rawvideo','framecrc'])expect(await edge(muxer,timed(scheduler),tail),`${label}/${scheduler}/${muxer}`).toEqual(native(muxer,tail));
    count++;
   }
  }
  expect(count).toBe(12*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
it('matches native alphamerge on the graph path (one input split into main and key) and through replay execution',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-alphamerge-graph-'));let count=0;
 try{
  for(const [source,width,height]of [['rgba',9,7],['yuv420p',12,8],['argb',5,3],['yuva420p',8,6]] as const){
   const input=pattern(pixelLayout(source,width,height).bytes*3,width*height),files=new Map([['/in',input]]),file=join(root,'in.raw');writeFileSync(file,input);
   const graphs=[`[0:v]split[m][a];[a]format=gray,negate[k];[m][k]alphamerge[out]`,`[0:v]split[m][a];[a]format=gray[k];[m]hflip[h];[h][k]alphamerge=shortest=1,alphaextract[out]`];
   for(const graph of graphs){
    for(const muxer of ['rawvideo','framecrc']){
     const before=['-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`],after=['-filter_complex',graph,'-map','[out]','-bitexact','-f',muxer];
     const native=execFileSync(ffmpeg,['-v','error','-cpuflags','0',...before,'-i',file,...after,'-']),sink=collectingOutput();
     const result=await frontend(files,media(),()=>sink.output).exec([...before,'-i','/in',...after,'/out']);
     expect(result.exitCode,graph+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sink.bytes()),`${source}/${graph}/${muxer}`).toEqual(native);count++;
    }
    const replay:ReplayVideoSource={geometry:{format:source,width,height},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let index=0;index<3;index++){signal.throwIfAborted();yield frame(input,source,width,height,index);}}};}};
    const execution=createReplayVideoExecution(graph.replace('[0:v]','[in]'),[replay],[null],{maxFrameBytes:1<<16,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:8},{arithmetic:'scalar'}),chunks:Uint8Array[]=[];
    try{for await(const value of execution.outputs[0]!.frames)chunks.push(tight(value));}finally{await execution.close();}
    expect(Buffer.from(Buffer.concat(chunks)),`${source}/${graph}/replay`).toEqual(execFileSync(ffmpeg,['-v','error','-cpuflags','0','-f','rawvideo','-pixel_format',source,'-s',`${width}x${height}`,'-i',file,'-filter_complex',graph,'-map','[out]','-f','rawvideo','-']));count++;
   }
  }
  expect(count).toBe(4*2*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('negotiates alphamerge main and key pads as native does, refusing the unexecutable main picks by name',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-alphamerge-negotiation-'));const seen:Record<string,string>={};
 try{
  for(const format of ['yuv420p','rgb24','bgr24','yuv422p','yuv444p','gray','nv12','nv21','argb','rgba','abgr','bgra','yuva420p','gbrp']){
   writeFileSync(join(root,'in.raw'),new Uint8Array(pixelLayout(format,4,4).bytes));writeFileSync(join(root,'k.raw'),new Uint8Array(16));
   const run=spawnSync(ffmpeg,['-hide_banner','-f','rawvideo','-pixel_format',format,'-video_size','4x4','-i',join(root,'in.raw'),'-f','rawvideo','-pixel_format','rgb24','-video_size','4x4','-i',join(root,'in.raw'),'-filter_complex','[0:v][1:v]alphamerge,showinfo','-f','null','-'],{encoding:'utf8'});
   const picked=/fmt:([a-z0-9]+)/.exec(run.stderr)?.[1];expect(picked,format).toBeDefined();seen[format]=picked!;
   let actual:string;try{const plan=compileMultiInputVideoFilterGraph('[0:v][1:v]alphamerge[out]').plan([{format,width:4,height:4},{format:'rgb24',width:4,height:4}],[null]);const node=plan.negotiated.nodes.find(value=>value.name==='alphamerge')!;expect(node.inputs[1]!.format).toBe('gray');actual=node.inputs[0]!.format;}catch(error){actual='refused '+(error as Error).message;}
   if(['yuva420p','rgba','bgra','argb','abgr'].includes(picked!))expect(actual,format).toBe(picked);else expect(actual,format).toMatch(new RegExp(`refused .*${picked}, which is not implemented`));
  }
  expect(seen).toEqual({yuv420p:'yuva420p',rgb24:'argb',bgr24:'argb',yuv422p:'yuva422p',yuv444p:'yuva444p',gray:'argb',nv12:'yuva420p',nv21:'yuva420p',argb:'argb',rgba:'rgba',abgr:'abgr',bgra:'bgra',yuva420p:'yuva420p',gbrp:'argb'});
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('fails like native or refuses explicitly before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-alpha-reject-'));let count=0;
 try{
  const rgba=raw('rgba',6,4,2,41),gray=raw('gray',6,4,2,42),small=raw('gray',4,4,2,43),slow=raw('gray',6,4,2,44,10),yuv=raw('yuv444p',6,4,2,45);
  const files=new Map([['/rgba',rgba.data],['/gray',gray.data],['/small',small.data],['/slow',slow.data],['/yuv',yuv.data]]);for(const [path,input]of [['rgba',rgba],['gray',gray],['small',small],['slow',slow],['yuv',yuv]] as const)writeFileSync(join(root,path),input.data);
  const inputsOf:Record<string,Input>={rgba,gray,small,slow,yuv};
  // [inputs, filter arguments, native fails, candidate message, backends]
  const cases:readonly (readonly [readonly string[],readonly string[],boolean,RegExp])[]=[
   [['rgba','small'],['-filter_complex','[0:v][1:v]alphamerge[out]','-map','[out]'],true,/Input frame sizes do not match \(6x4 vs 4x4\)/],
   [['rgba','gray'],['-filter_complex','[0:v][1:v]alphamerge=foo[out]','-map','[out]'],true,/No option name near 'foo'/],
   [['rgba','gray'],['-filter_complex','[0:v][1:v]alphamerge=bar=1[out]','-map','[out]'],true,/Option not found/],
   [['rgba','gray'],['-filter_complex','[0:v][1:v]alphamerge=eof_action=3[out]','-map','[out]'],true,/eof_action/],
   [['rgba','gray'],['-filter_complex','[0:v][1:v]alphamerge=enable=1[out]','-map','[out]'],false,/timeline \(enable\) is not implemented/],
   [['rgba','gray'],['-filter_complex','[0:v][1:v]alphamerge=ts_sync_mode=nearest[out]','-map','[out]'],false,/ts_sync_mode=nearest is not implemented/],
   [['rgba','slow'],['-filter_complex','[0:v][1:v]alphamerge[out]','-map','[out]'],false,/framesync time base differs/],
   [['yuv','gray'],['-filter_complex','[0:v][1:v]alphamerge[out]','-map','[out]'],false,/yuva444p, which is not implemented/],
   [['rgba'],['-vf','alphaextract=foo'],true,/No option name near 'foo'/],
   [['rgba'],['-vf','alphaextract=planes=1'],true,/Option not found/],
   [['rgba'],['-vf','alphaextract=enable=1'],true,/Timeline \('enable' option\) not supported/],
   [['yuv'],['-vf','alphaextract'],true,/Requested planes not available/],
   [['gray'],['-filter_complex','[0:v]alphaextract[out]','-map','[out]'],true,/Requested planes not available/],
  ];
  for(const [names,filter,nativeFails,message]of cases){
   const inputs=(prefix:string)=>names.flatMap(name=>rawArgs(inputsOf[name]!,prefix+name));
   const native=spawnSync(ffmpeg,['-y','-v','error',...inputs(root+'/'),...filter,'-c:v','rawvideo','-f','rawvideo',join(root,'out.raw')],{timeout:10000});
   if(nativeFails){expect(native.status,filter.join(' ')).not.toBe(0);expect(existsSync(join(root,'out.raw'))?readFileSync(join(root,'out.raw')).length:0,filter.join(' ')).toBe(0);}
   rmSync(join(root,'out.raw'),{force:true});
   for(const backend of [media(),timed('producer'),timed('pull')]){
    let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...inputs('/'),...filter,...(backend===undefined?[]:['-fps_mode','passthrough']),'-c:v','rawvideo','-f','rawvideo','/out']);
    expect(result.exitCode,filter.join(' ')).not.toBe(0);expect(opened,filter.join(' ')).toBe(0);expect(JSON.stringify(result.diagnostics),filter.join(' ')).toMatch(message);count++;
   }
  }
  expect(count).toBe(cases.length*3);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses runtime commands addressed to alphamerge and alphaextract on the actor command API',()=>{
 const geometry={format:'rgba',width:4,height:4},clock={timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}};
 for(const [description,inputs,filter]of [['[0:v][1:v]alphamerge[out]',[{...clock,geometry},{...clock,geometry:{...geometry,format:'gray'}}],'alphamerge'],['alphaextract',[{...clock,geometry}],'alphaextract']] as const){
  const actors=createFrameActors(description,{maxSteps:256,maxQueuedFrames:4,maxQueuedBytes:1<<16,arithmetic:'scalar',numericProfile:'linux-x64',inputs:[...inputs]});
  try{
   expect(()=>actors.sendFilterCommand(filter,'shortest','1')).toThrow(`${filter} runtime commands are not implemented`);
   expect(()=>actors.sendEnableCommand('all','0')).toThrow(`${filter} runtime commands are not implemented`);
  }finally{actors.dispose();}
 }
});
it('refuses a ya8 alphaextract input before opening any output on every path, where native reads past each pixel',async()=>{
 // ya8 is packed but not RGB, so native keeps map[0] = 3 and extract_from_packed reads src[x * 2 + 3]: the next pixel's
 // alpha, and for the last column the byte past the row (the next row's first alpha, or the zeroed packet padding after
 // the last row of a rawvideo frame). That value depends on the upstream buffer layout, so the input is refused.
 const root=mkdtempSync(join(tmpdir(),'edge-alphaextract-ya8-'));let count=0;
 try{
  const input=raw('ya8',7,5,2,51),rgba=raw('rgba',7,5,2,52),files=new Map([['/in',input.data],['/rgba',rgba.data]]),file=join(root,'in.raw');writeFileSync(file,input.data);
  const native=spawnSync(ffmpeg,['-v','error',...rawArgs(input,file),'-vf','alphaextract','-f','rawvideo','-'],{timeout:10000});
  expect(native.status,String(native.stderr)).toBe(0);
  const frameBytes=7*5*2,expected=Uint8Array.from({length:7*5*2},(_,index)=>{const n=Math.floor(index/35),at=index%35,y=Math.floor(at/7),x=at%7,offset=n*frameBytes+y*14+x*2+3;return offset<(n+1)*frameBytes?input.data[offset]!:0;});
  expect(new Uint8Array(native.stdout)).toEqual(expected);
  const message=/alphaextract input ya8 is not implemented|negotiates ya8, which is not implemented/;
  expect(()=>compileVideoFilterChain('alphaextract').plan('ya8',7,5,{arithmetic:'scalar'})).toThrow('alphaextract input ya8 is not implemented');
  expect(()=>compileVideoFilterChain('format=ya8,alphaextract').plan('rgba',7,5,{arithmetic:'scalar'})).toThrow('alphaextract input ya8 is not implemented');
  const replay:ReplayVideoSource={geometry:{format:'ya8',width:7,height:5},timeBase:{num:1n,den:25n},open(){return {async *[Symbol.asyncIterator](){yield frame(input.data,'ya8',7,5,0);}};}};
  expect(()=>createReplayVideoExecution('[in]alphaextract[out]',[replay],[null],{maxFrameBytes:1<<16,maxStateBytes:1<<20,maxResidentBytes:1<<22,maxSourceTraversals:4},{arithmetic:'scalar'})).toThrow(message);
  const tail=['-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo','-f','rawvideo'];
  const runs:readonly (readonly [string,ExecutionBackend,readonly string[]])[]=[
   ['linear',media(),[...rawArgs(input,'/in'),'-vf','alphaextract','-f','rawvideo']],
   ['linear-converted',media(),[...rawArgs(rgba,'/rgba'),'-vf','format=ya8,alphaextract','-f','rawvideo']],
   ['graph',media(),[...rawArgs(input,'/in'),'-filter_complex','[0:v]split[a][b];[a]alphaextract[x];[b]alphaextract,negate[y];[x][y]hstack[o]','-map','[o]','-f','rawvideo']],
   ['stream',media(),[...rawArgs(input,'/in'),...rawArgs(input,'/in'),'-filter_complex','[0:v]alphaextract[o];[1:v]nullsink','-map','[o]','-f','rawvideo']],
   ['producer',timed('producer'),[...rawArgs(input,'/in'),'-vf','alphaextract',...tail]],
   ['pull',timed('pull'),[...rawArgs(input,'/in'),'-vf','alphaextract',...tail]],
   ['activation',timed('activation'),[...rawArgs(input,'/in'),'-vf','alphaextract',...tail]],
  ];
  for(const [mode,backend,args]of runs){
   let opened=0;const result=await frontend(files,backend,()=>{opened++;return collectingOutput().output;}).exec(['-y',...args,'/out']);
   expect(result.exitCode,mode).not.toBe(0);expect(opened,mode).toBe(0);expect(JSON.stringify(result.diagnostics),mode).toMatch(message);count++;
  }
 }finally{rmSync(root,{recursive:true,force:true});}
 expect(count).toBe(7);
},120000);
