import {expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {decodeRawVideo} from '@edge-ffmpeg/avcodec';
import {compileVideoFilterChain,compileVideoFilterGraph,compileMultiInputVideoFilterGraph,createReplayVideoExecution} from '@edge-ffmpeg/avfilter';
import type {ReplayVideoSource} from '@edge-ffmpeg/avfilter';
import {createFrameActors} from '../../packages/avfilter/src/activation/actors.js';
import {FFmpeg} from '@edge-ffmpeg/core';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import {createMediaBackend,createTimedVideoBackend} from '@edge-ffmpeg/avformat';
import type {TimedVideoScheduler} from '@edge-ffmpeg/avformat';
import {referencePixelArithmetic} from '../helpers/reference-pixel-profile.js';
import {collectingOutput} from '../helpers/output.js';
// extractplanes and mergeplanes against the pinned reference: every plane of each source layout with chroma-subsampled
// sizes, several output pads through -filter_complex labels, N-input mergeplanes through framesync, and the failures.
const ffmpeg=resolve('.build/reference/ffmpeg');
const png=new WebAssembly.Module(Buffer.from(readFileSync('tests/fixtures/png/zlib-1.2.12.wasm.base64','utf8'),'base64'));
const pattern=(bytes:number,salt:number)=>{let seed=salt*7919+17;return Uint8Array.from({length:bytes},()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;});};
const media=()=>createMediaBackend({pixelArithmetic:'scalar',png:{module:png}});
const memoryStore=()=>{const records=new Map<number,unknown>();return {async append(index:number,value:unknown){records.set(index,structuredClone(value));},async read(index:number){return structuredClone(records.get(index)) as never;},async discardBefore(index:number){for(const key of records.keys())if(key<index)records.delete(key);},async close(){records.clear();}};};
const timed=(scheduler:TimedVideoScheduler)=>createTimedVideoBackend({storage:memoryStore,limits:{numericProfile:'linux-x64',maxEvents:256,scheduler}});
interface Input {readonly name:string;readonly format:string;readonly width:number;readonly height:number;readonly rate:number;readonly data:Uint8Array}
const raw=(name:string,format:string,width:number,height:number,count:number,salt:number,rate=25):Input=>({name,format,width,height,rate,data:pattern(pixelLayout(format,width,height).bytes*count,salt)});
const rawArgs=(input:Input,path:string)=>['-f','rawvideo','-pixel_format',input.format,'-video_size',`${input.width}x${input.height}`,'-framerate',String(input.rate),'-i',path];
const frame=(input:Input,n:number):VideoFrameData=>{const bytes=pixelLayout(input.format,input.width,input.height).bytes;return decodeRawVideo({streamIndex:0,data:input.data.slice(n*bytes,(n+1)*bytes),pts:BigInt(n),dts:null,duration:1n,timeBase:{num:1n,den:25n},flags:1},{pixelFormat:input.format,width:input.width,height:input.height},{maxFrameBytes:1<<22});};
const tight=(value:VideoFrameData)=>{const layout=pixelLayout(value.pixelFormat,value.width,value.height),out=new Uint8Array(layout.bytes);for(const [index,plane]of layout.planes.entries())for(let y=0;y<plane.height;y++)out.set(value.planes[index]!.subarray(y*value.linesizes[index]!,y*value.linesizes[index]!+plane.rowBytes),plane.offset+y*plane.rowBytes);return out;};
/** Runs the Edge CLI over in-memory inputs, collecting every opened output. */
async function edge(inputs:readonly Input[],backend:ExecutionBackend,args:readonly string[]){
 const files=new Map(inputs.map(input=>[`/${input.name}`,input.data]));const sinks=new Map<string,ReturnType<typeof collectingOutput>>();
 const ff=new FFmpeg({filesystem:{async openRead(path){const data=files.get(path);if(!data)throw new Error('Missing '+path);return {size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(path){const sink=collectingOutput();sinks.set(path,sink);return sink.output;}},backend,budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:16,maxCpuTimeMs:60000}});
 return {result:await ff.exec([...args]),sinks};
}
/** Native with one output file per mapped label ([o0], [o1], ...), each muxed as muxer. */
function native(root:string,inputs:readonly Input[],filter:readonly string[],labels:number,muxer:string,tail:readonly string[]=[]){
 for(const input of inputs)writeFileSync(join(root,input.name),input.data);
 const outputs=Array.from({length:labels},(_,o)=>['-map',`[o${o}]`,...tail,'-bitexact','-f',muxer,join(root,`${o}.out`)]).flat();
 const run=spawnSync(ffmpeg,['-y','-v','error','-cpuflags','0',...inputs.flatMap(input=>rawArgs(input,join(root,input.name))),...filter,...outputs],{timeout:30000});
 const files=Array.from({length:labels},(_,o)=>{const path=join(root,`${o}.out`),data=existsSync(path)?readFileSync(path):null;rmSync(path,{force:true});return data;});
 return {status:run.status,stderr:String(run.stderr),files};
}
const outputArgs=(labels:number,muxer:string,tail:readonly string[]=[])=>Array.from({length:labels},(_,o)=>['-map',`[o${o}]`,...tail,'-bitexact','-f',muxer,`/${o}.out`]).flat();
const timedTail=['-fps_mode','passthrough','-enc_time_base','filter','-c:v','rawvideo'];
const letters=['y','u','v','r','g','b','a'] as const;
const available=(format:string):readonly string[]=>{
 if(['rgb24','bgr24','rgb0','bgr0','0rgb','0bgr','gbrp'].includes(format))return ['r','g','b'];
 if(['rgba','bgra','argb','abgr'].includes(format))return ['r','g','b','a'];
 if(format==='yuva420p')return ['y','u','v','a'];
 if(['gray','gray10le','gray16le'].includes(format))return ['y'];
 if(format==='ya8')return ['y','a'];
 return ['y','u','v'];
};
it('matches native extractplanes on every plane of each linear source layout, with chroma-subsampled and depth-matched outputs',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-extractplanes-linear-'));let count=0,refused=0;
 try{
  const sources=['yuv420p','yuv422p','yuv444p','yuva420p','gray','rgb24','bgr24','rgba','bgra','argb','abgr','rgb0','bgr0','0rgb','0bgr','gbrp','ya8','yuv420p10le','yuv422p10le','yuv444p10le','yuv420p16le','gray10le','gray16le'];
  for(const source of sources)for(const [width,height]of [[7,5],[16,12]] as const){
   const input=raw('in',source,width,height,2,width*height+source.length);writeFileSync(join(root,'in'),input.data);
   for(const letter of letters)for(const description of [`extractplanes=${letter}`,`hflip,extractplanes=${letter},vflip`]){
    const label=`${source}/${width}x${height}/${description}`,run=spawnSync(ffmpeg,['-v','error','-cpuflags','0',...rawArgs(input,join(root,'in')),'-vf',description,'-f','rawvideo','-'],{timeout:20000});
    if(!available(source).includes(letter)){
     expect(run.status,label).not.toBe(0);expect(String(run.stderr),label).toContain('Requested planes not available.');
     expect(()=>compileVideoFilterChain(description).plan(source,width,height,{arithmetic:'scalar'}),label).toThrow('Requested planes not available.');refused++;continue;
    }
    expect(run.status,label+run.stderr).toBe(0);
    // ya8 is packed but not RGB: Native keeps map 3 and reads the next pixel's alpha (and past the row), which is refused.
    if(source==='ya8'&&letter==='a'){expect(()=>compileVideoFilterChain(description).plan(source,width,height,{arithmetic:'scalar'}),label).toThrow('extractplanes alpha plane of a ya8 input is not implemented');refused++;continue;}
    const plan=compileVideoFilterChain(description).plan(source,width,height,{arithmetic:'scalar'}),chroma=['u','v'].includes(letter)&&source.startsWith('yuv')&&!source.startsWith('yuv444');
    expect(plan.pixelFormat,label).toBe(source.includes('10le')?'gray10le':source.includes('16le')?'gray16le':'gray');
    expect([plan.width,plan.height],label).toEqual(chroma?[Math.ceil(width/2),source.startsWith('yuv422')?height:Math.ceil(height/2)]:[width,height]);
    const outputs=[0,1].map(n=>plan.apply(frame(input,n),{maxFrameBytes:1<<22,maxStateBytes:plan.stateBytes}));
    expect(Buffer.concat(outputs.map(tight)),label).toEqual(run.stdout);
    count++;
   }
  }
  expect(count+refused).toBe(sources.length*2*letters.length*2);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native extractplanes through -vf on the media CLI and the timed backends, gray10le and gray16le outputs included',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-extractplanes-cli-'));let count=0;
 try{
  const cases:readonly (readonly [Input,string,readonly string[]])[]=[
   [raw('a','yuv420p',9,7,3,1),'extractplanes=v',[]],[raw('b','rgba',6,5,3,2),'extractplanes=a,hflip',[]],[raw('c','argb',5,4,3,3),'extractplanes=g',[]],
   [raw('d','yuv444p',8,6,3,4),'extractplanes=v,negate',[]],[raw('e','yuv420p10le',7,5,3,5),'extractplanes=u,vflip',[]],[raw('f','yuv422p',7,5,3,6),'extractplanes=u',['-pix_fmt','gray16le']],
   [raw('g','abgr',6,4,3,7),'extractplanes=r',[]],[raw('h','gbrp',5,5,3,8),'extractplanes=b',[]],
  ];
  for(const [input,filter,extra]of cases){
   const label=`${input.format}/${filter}/${extra.join(' ')}`;
   const reference=(muxer:string,tail:readonly string[]=[])=>{writeFileSync(join(root,input.name),input.data);const run=spawnSync(ffmpeg,['-v','error','-cpuflags','0',...rawArgs(input,join(root,input.name)),'-vf',filter,...extra,...tail,'-bitexact','-f',muxer,'-'],{timeout:20000});expect(run.status,label+run.stderr).toBe(0);return run.stdout;};
   const run=async(backend:ExecutionBackend,muxer:string,tail:readonly string[]=[])=>{const {result,sinks}=await edge([input],backend,[...rawArgs(input,'/'+input.name),'-vf',filter,...extra,...tail,'-bitexact','-f',muxer,'/out']);expect(result.exitCode,label+JSON.stringify(result.diagnostics)).toBe(0);return Buffer.from(sinks.get('/out')!.bytes());};
   for(const muxer of ['rawvideo','framecrc'])expect(await run(media(),muxer),`${label}/media/${muxer}`).toEqual(reference(muxer));
   // The timed backends negotiate eight-bit links only: 10/16-bit links are refused before any output opens.
   const deep=input.format.endsWith('le')||extra.includes('gray16le');
   for(const scheduler of ['producer','pull','activation'] as const){
    if(deep){let opened=0;const files=new Map([[`/${input.name}`,input.data]]);const result=await new FFmpeg({filesystem:{async openRead(path){const data=files.get(path)!;return {size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(){opened++;return collectingOutput().output;}},backend:timed(scheduler),budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:16,maxCpuTimeMs:60000}}).exec([...rawArgs(input,'/'+input.name),'-vf',filter,...extra,...timedTail,'-f','rawvideo','/out']);
     expect(result.exitCode,`${label}/${scheduler}`).not.toBe(0);expect(opened,`${label}/${scheduler}`).toBe(0);expect(JSON.stringify(result.diagnostics),`${label}/${scheduler}`).toMatch(/which is not implemented/);continue;}
    for(const muxer of ['rawvideo','framecrc'])expect(await run(timed(scheduler),muxer,timedTail),`${label}/${scheduler}/${muxer}`).toEqual(reference(muxer,timedTail));
   }
   count++;
  }
  expect(count).toBe(cases.length);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
/** [input, graph with outputs [o0]..[oN-1], N]: several extractplanes pads on one input, mapped to separate outputs. */
function multiOutputCases(){
 return [
  [raw('a','yuv420p',9,7,3,11),'[0:v]extractplanes=y+u+v[o0][o1][o2]',3],
  [raw('b','yuva420p',10,6,3,12),'[0:v]extractplanes=a+v+y+u[o0][o1][o2][o3]',4],
  [raw('c','rgba',7,5,3,13),'[0:v]extractplanes=r+g+b+a[o0][o1][o2][o3]',4],
  [raw('d','bgr24',6,5,3,14),'[0:v]extractplanes=b+r[o0][o1]',2],
  [raw('e','gbrp',5,4,3,15),'[0:v]extractplanes=g+b+r[o0][o1][o2]',3],
  [raw('f','yuv422p',7,5,3,16),'[0:v]hflip,extractplanes=u+v[u][v];[u]vflip[o0];[v]negate[o1]',2],
  [raw('g','yuv444p',6,6,3,17),'[0:v]extractplanes=y+v[y][o1];[y]split[o0][o2]',3],
  [raw('h','abgr',6,4,3,18),'[0:v]extractplanes=r+a[r][a];[r][a]hstack[o0]',1],
 ] as const;
}
it('matches native multi-output extractplanes on the graph API and replay execution',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-extractplanes-graph-'));let count=0;
 try{
  for(const [input,graph,labels]of multiOutputCases()){
   const expected=native(root,[input],['-filter_complex',graph],labels,'rawvideo');expect(expected.status,graph+expected.stderr).toBe(0);
   const compiled=compileVideoFilterGraph(graph.replace('[0:v]','[in]')),plan=compiled.plan({format:input.format,width:input.width,height:input.height},Array(labels).fill(null),{arithmetic:'scalar'});
   const order=compiled.graph.outputs.map(pad=>pad.label);
   const batches=[0,1,2].map(n=>plan.apply(frame(input,n),{maxFrameBytes:1<<22,maxStateBytes:plan.stateBytes,maxResidentBytes:1<<24}));
   for(let o=0;o<labels;o++){const index=order.indexOf(`o${o}`);expect(Buffer.concat(batches.map(batch=>tight(batch[index]!))),`${graph}/o${o}`).toEqual(expected.files[o]);}
   const replay:ReplayVideoSource={geometry:{format:input.format,width:input.width,height:input.height},timeBase:{num:1n,den:25n},open(signal){return {async *[Symbol.asyncIterator](){for(let n=0;n<3;n++){signal.throwIfAborted();yield frame(input,n);}}};}};
   const execution=createReplayVideoExecution(graph.replace('[0:v]','[in]'),[replay],Array(labels).fill(null),{maxFrameBytes:1<<16,maxStateBytes:1<<20,maxResidentBytes:1<<24,maxSourceTraversals:16},{arithmetic:'scalar'});
   try{for(let o=0;o<labels;o++){const chunks:Uint8Array[]=[];for await(const value of execution.outputs[order.indexOf(`o${o}`)]!.frames)chunks.push(tight(value));expect(Buffer.concat(chunks),`${graph}/o${o}/replay`).toEqual(expected.files[o]);}}finally{await execution.close();}
   count++;
  }
  expect(count).toBe(multiOutputCases().length);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('matches native multi-output extractplanes in rawvideo and framecrc on the media CLI (graph and stream paths) and the timed backends',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-extractplanes-multi-'));let count=0;
 try{
  for(const [input,graph,labels]of multiOutputCases()){
   // A second input with a null sink moves the media CLI from the single-source graph path to the stream path.
   const second=raw('z','gray',4,4,2,99);
   for(const [mode,inputs,description]of [['graph',[input],graph],['stream',[input,second],`${graph};[1:v]nullsink`]] as const){
    for(const muxer of ['rawvideo','framecrc']){
     const expected=native(root,inputs,['-filter_complex',description],labels,muxer);expect(expected.status,description+expected.stderr).toBe(0);
     const {result,sinks}=await edge(inputs,media(),[...inputs.flatMap(value=>rawArgs(value,'/'+value.name)),'-filter_complex',description,...outputArgs(labels,muxer)]);
     expect(result.exitCode,`${mode}/${description}`+JSON.stringify(result.diagnostics)).toBe(0);
     for(let o=0;o<labels;o++)expect(Buffer.from(sinks.get(`/${o}.out`)!.bytes()),`${mode}/${description}/${muxer}/o${o}`).toEqual(expected.files[o]);
    }
   }
   for(const scheduler of ['producer','pull','activation'] as const)for(const muxer of ['rawvideo','framecrc']){
    const expected=native(root,[input],['-filter_complex',graph],labels,muxer,timedTail);expect(expected.status,graph+expected.stderr).toBe(0);
    const {result,sinks}=await edge([input],timed(scheduler),[...rawArgs(input,'/'+input.name),'-filter_complex',graph,...outputArgs(labels,muxer,timedTail)]);
    expect(result.exitCode,`${scheduler}/${graph}`+JSON.stringify(result.diagnostics)).toBe(0);
    for(let o=0;o<labels;o++)expect(Buffer.from(sinks.get(`/${o}.out`)!.bytes()),`${scheduler}/${graph}/${muxer}/o${o}`).toEqual(expected.files[o]);
   }
   count++;
  }
  expect(count).toBe(multiOutputCases().length);
 }finally{rmSync(root,{recursive:true,force:true});}
},600000);
/** [inputs, graph ending in [o0]]: N-input mergeplanes with mapping and mapNs/mapNp, subsampled planes, unequal lengths and
 * frame rates (framesync EXT_STOP), and round trips through extractplanes. */
function mergeCases(){
 const y=raw('y','gray',9,7,4,21),u=raw('u','gray',5,4,3,22),v=raw('v','gray',5,4,5,23),a=raw('a','gray',9,7,4,24),full=raw('f','gray',9,7,6,25),slow=raw('s','gray',9,7,3,26,10),yuv=raw('p','yuv420p',9,7,3,27),rgb=raw('r','gbrp',6,4,3,28),yuv444=raw('q','yuv444p',9,7,3,29),rgb24=raw('t','rgb24',6,4,4,30);
 return [
  [[y,u,v],'[0:v][1:v][2:v]mergeplanes=0x001020:yuv420p[o0]'],
  [[y,u,v,a],'[0:v][1:v][2:v][3:v]mergeplanes=format=yuva420p:map1s=1:map2s=2:map3s=3[o0]'],
  [[y,full,a],'[0:v][1:v][2:v]mergeplanes=0x001020:yuv444p[o0]'],
  [[full,y,a],'[0:v][1:v][2:v]mergeplanes=0x102000:gbrp[o0]'],
  [[y,slow],'[0:v][1:v]mergeplanes=map1s=1:map2s=1:map2p=0:format=yuv444p[o0]'],
  [[slow,full],'[0:v][1:v]mergeplanes=0x00001010:yuv444p[o0]'],
  [[yuv],'[0:v]mergeplanes=0x000201:yuv420p[o0]'],
  [[yuv],'[0:v]mergeplanes=map0p=0:map1p=1:map2p=2:format=yuv420p,hflip[o0]'],
  [[yuv,y],'[0:v]extractplanes=y+u+v[py][pu][pv];[1:v]negate[n];[n][pu][pv][py]mergeplanes=0x00102030:yuva420p[o0]'],
  [[rgb],'[0:v]extractplanes=r+g+b[r][g][b];[b][r][g]mergeplanes=0x001020:gbrp[o0]'],
  [[yuv],'[0:v]split=3[a][b][c];[a]extractplanes=y[x];[b]extractplanes=u,negate[p];[c]extractplanes=v,hflip[q];[x][p][q]mergeplanes=0x001020:yuv420p[o0]'],
  // The inputs share one format list: the second input is converted to the first one's format before the planes merge.
  [[full,yuv444],'[0:v][1:v]mergeplanes=map1s=1:map2s=1:format=yuv444p[o0]'],
  [[yuv,full],'[0:v][1:v]mergeplanes=0x00010210:yuva420p[o0]'],
  [[rgb24,rgb],'[0:v][1:v]mergeplanes=0x001112:gbrp[o0]'],
 ] as const;
}
it('matches native mergeplanes in rawvideo and framecrc on the media CLI (graph and stream paths) and the timed backends',async()=>{
 referencePixelArithmetic();const root=mkdtempSync(join(tmpdir(),'edge-mergeplanes-cli-'));let count=0;
 try{
  for(const [inputs,graph]of mergeCases()){
   const args=(prefix:string)=>inputs.flatMap(input=>rawArgs(input,prefix+input.name));
   for(const muxer of ['rawvideo','framecrc']){
    const expected=native(root,inputs,['-filter_complex',graph],1,muxer);expect(expected.status,graph+expected.stderr).toBe(0);
    const {result,sinks}=await edge(inputs,media(),[...args('/'),'-filter_complex',graph,...outputArgs(1,muxer)]);
    expect(result.exitCode,graph+JSON.stringify(result.diagnostics)).toBe(0);expect(Buffer.from(sinks.get('/0.out')!.bytes()),`${graph}/media/${muxer}`).toEqual(expected.files[0]);
    for(const scheduler of ['producer','pull','activation'] as const){
     const reference=native(root,inputs,['-filter_complex',graph],1,muxer,timedTail);expect(reference.status,graph+reference.stderr).toBe(0);
     const run=await edge(inputs,timed(scheduler),[...args('/'),'-filter_complex',graph,...outputArgs(1,muxer,timedTail)]);
     expect(run.result.exitCode,`${scheduler}/${graph}`+JSON.stringify(run.result.diagnostics)).toBe(0);expect(Buffer.from(run.sinks.get('/0.out')!.bytes()),`${graph}/${scheduler}/${muxer}`).toEqual(reference.files[0]);
    }
   }
   count++;
  }
  expect(count).toBe(mergeCases().length);
 }finally{rmSync(root,{recursive:true,force:true});}
},900000);
it('matches native mergeplanes on the graph API (one input split into planes) and through replay execution with several inputs',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-mergeplanes-graph-'));let count=0;
 try{
  for(const [source,width,height]of [['yuv420p',9,7],['yuv444p',6,4],['gbrp',5,3],['yuva420p',8,6]] as const){
   const input=raw('in',source,width,height,3,width*height);
   const graphs=source==='yuva420p'?['[0:v]extractplanes=y+u+v+a[y][u][v][a];[a][u][v][y]mergeplanes=0x00102030:yuva420p[o0]']:source==='gbrp'?['[0:v]extractplanes=r+g+b[r][g][b];[g][b][r]mergeplanes=0x102000:gbrp[o0]','[0:v]mergeplanes=0x000102:gbrp[o0]']:[`[0:v]split[a][b];[a][b]mergeplanes=0x000112:${source}[o0]`,`[0:v]mergeplanes=0x000201:${source},vflip[o0]`];
   for(const graph of graphs){
    const expected=native(root,[input],['-filter_complex',graph],1,'rawvideo');expect(expected.status,graph+expected.stderr).toBe(0);
    const plan=compileVideoFilterGraph(graph.replace('[0:v]','[in]')).plan({format:source,width,height},[null],{arithmetic:'scalar'});
    const outputs=[0,1,2].map(n=>plan.apply(frame(input,n),{maxFrameBytes:1<<22,maxStateBytes:plan.stateBytes,maxResidentBytes:1<<24})[0]!);
    expect(Buffer.concat(outputs.map(tight)),`${source}/${graph}`).toEqual(expected.files[0]);count++;
   }
  }
  // Replay execution joins separately opened sources through the framesync port.
  const [inputs,graph]=mergeCases()[4]!,expected=native(root,inputs,['-filter_complex',graph],1,'rawvideo');
  const sources=inputs.map((input):ReplayVideoSource=>({geometry:{format:input.format,width:input.width,height:input.height},timeBase:{num:1n,den:BigInt(input.rate)},open(signal){return {async *[Symbol.asyncIterator](){const bytes=pixelLayout(input.format,input.width,input.height).bytes;for(let n=0;n<input.data.length/bytes;n++){signal.throwIfAborted();yield {...frame(input,n),pts:{value:BigInt(n),timeBase:{num:1n,den:BigInt(input.rate)}}};}}};}}));
  const execution=createReplayVideoExecution(graph.replace('[0:v][1:v]','[i0][i1]'),sources,[null],{maxFrameBytes:1<<16,maxStateBytes:1<<20,maxResidentBytes:1<<24,maxSourceTraversals:8},{arithmetic:'scalar'}),chunks:Uint8Array[]=[];
  try{for await(const value of execution.outputs[0]!.frames)chunks.push(tight(value));}finally{await execution.close();}
  expect(Buffer.concat(chunks),`${graph}/replay`).toEqual(expected.files[0]);count++;
  expect(count).toBe(8);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('negotiates mergeplanes inputs as one shared format and extractplanes outputs by input depth, as native does',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-planes-negotiation-'));const seen:Record<string,string>={};
 try{
  // Native references one format list from every mergeplanes input: a second input of another format is converted to the
  // first input's format.
  for(const [first,second]of [['gray','yuv420p'],['yuv420p','gray'],['rgb24','gray'],['gray','rgba'],['yuv444p','yuv422p'],['gbrp','yuv444p']] as const){
   const a=raw('a',first,8,8,1,1),b=raw('b',second,8,8,1,2);writeFileSync(join(root,'a'),a.data);writeFileSync(join(root,'b'),b.data);
   const run=spawnSync(ffmpeg,['-hide_banner','-v','verbose',...rawArgs(a,join(root,'a')),...rawArgs(b,join(root,'b')),'-filter_complex','[0:v][1:v]mergeplanes=map1s=1:format=yuv444p,showinfo','-f','null','-'],{encoding:'utf8'});
   const picked=[...run.stderr.matchAll(/auto_scale_\d+ @ [^\]]+\] w:\d+ h:\d+ fmt:(\w+) .*-> w:\d+ h:\d+ fmt:(\w+)/g)].map(match=>`${match[1]}->${match[2]}`).join(',');seen[`${first}+${second}`]=picked;
   let actual:string;
   try{const plan=compileMultiInputVideoFilterGraph('[0:v][1:v]mergeplanes=map1s=1:format=yuv444p[out]').plan([{format:first,width:8,height:8},{format:second,width:8,height:8}],[null]);const node=plan.negotiated.nodes.find(value=>value.name==='mergeplanes')!;actual=node.inputs.map((geometry,pad)=>({geometry,pad})).filter(({geometry,pad})=>geometry.format!==[first,second][pad]).map(({geometry,pad})=>`${[first,second][pad]}->${geometry.format}`).join(',');}
   catch(error){actual='refused '+(error as Error).message;}
   expect(actual,`${first}+${second}`).toBe(picked);
  }
  expect(seen).toEqual({'gray+yuv420p':'yuv420p->gray','yuv420p+gray':'gray->yuv420p','rgb24+gray':'rgb24->gray','gray+rgba':'rgba->gray','yuv444p+yuv422p':'yuv422p->yuv444p','gbrp+yuv444p':'yuv444p->gbrp'});
  // extractplanes' output list follows the depth of the formats its input's source offers.
  for(const [source,filter,format]of [['yuv420p10le','extractplanes=u','gray10le'],['yuv420p','format=yuv420p10le,extractplanes=y','gray10le'],['yuv420p16le','extractplanes=v','gray16le'],['yuv420p','extractplanes=u,format=gray16le','gray16le'],['yuv420p10le','format=yuv420p|yuv420p10le,extractplanes=y','gray10le'],['yuv420p','format=yuv420p10le|yuv420p,extractplanes=y','gray']] as const){
   const input=raw('in',source,8,6,1,3);writeFileSync(join(root,'in'),input.data);
   const run=spawnSync(ffmpeg,['-hide_banner',...rawArgs(input,join(root,'in')),'-vf',`${filter},showinfo`,'-f','null','-'],{encoding:'utf8'});
   expect(/showinfo.*fmt:(\w+)/.exec(run.stderr)?.[1],`${source}/${filter}`).toBe(format);
   expect(compileVideoFilterChain(filter).plan(source,8,6,{arithmetic:'scalar'}).pixelFormat,`${source}/${filter}`).toBe(format);
  }
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
it('fails like native or refuses explicitly before opening any output on every path',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-planes-reject-'));let count=0;
 try{
  const yuv=raw('yuv','yuv420p',8,6,2,41),gray=raw('gray','gray',8,6,2,42),small=raw('small','gray',4,4,2,43),half=raw('half','gray',4,3,2,44),g16=raw('g16','gray16le',8,6,2,45),be=raw('be','gray16be',8,6,2,46);
  const all=[yuv,gray,small,half,g16,be],byName=new Map(all.map(input=>[input.name,input]));
  // [inputs, filter arguments, native fails, candidate message]
  const cases:readonly (readonly [readonly string[],readonly string[],boolean,RegExp])[]=[
   [['yuv'],['-vf','extractplanes=y+u'],true,/Simple filtergraph '\(null\)' was expected to have exactly 1 input and 1 output\. However, it had 1 input\(s\) and 2 output\(s\)/],
   [['yuv'],['-vf','scale=w=8:h=6,extractplanes=y'],true,/The following filters could not choose their formats: Parsed_extractplanes_1/],
   [['yuv'],['-vf','extractplanes'],true,/Requested planes not available/],
   [['yuv'],['-filter_complex','[0:v]extractplanes=y+a[o0][x];[x]nullsink'],true,/Requested planes not available/],
   [['gray'],['-filter_complex','[0:v]extractplanes=y+u[o0][x];[x]nullsink'],true,/Requested planes not available/],
   [['yuv'],['-vf','extractplanes=foo'],true,/Unable to parse "planes" option value "foo"/],
   [['yuv'],['-vf','extractplanes=planes=y:bar=1'],true,/Option not found/],
   [['yuv'],['-vf','extractplanes=y:enable=1'],true,/Timeline \('enable' option\) not supported/],
   // Native fails in fftools (a graph without outputs, ENOSYS); a filter without output pads is refused here.
   [['yuv'],['-vf','extractplanes=0'],true,/selects no output plane|A filtergraph has zero outputs, this is not supported/],
   [['be'],['-vf','extractplanes=y'],false,/big-endian gray16be first is not implemented/],
   [['gray','small'],['-filter_complex','[0:v][1:v]mergeplanes=map1s=1:map2s=1:format=yuv444p[o0]'],true,/output plane 1 width 8 does not match input 1 plane 0 width 4/],
   [['gray','half','small'],['-filter_complex','[0:v][1:v][2:v]mergeplanes=0x001020:yuv420p[o0]'],true,/output plane 2 height 3 does not match input 2 plane 0 height 4/],
   [['gray','yuv'],['-filter_complex','[0:v][1:v]mergeplanes=map1s=1:map1p=1:map2s=1:map2p=2:format=yuv444p[o0]'],true,/input 1 does not have 1 plane/],
   [['yuv'],['-filter_complex','[0:v]split[a][b];[a][b]mergeplanes=map1s=1:map1p=1:map2s=1:map2p=3:format=yuv420p[o0]'],true,/input 1 does not have 3 plane/],
   [['gray','g16'],['-filter_complex','[0:v][1:v]mergeplanes=map1s=1:map2s=1:format=yuv444p[o0]'],false,/gray16le|not implemented/],
   [['gray'],['-filter_complex','[0:v]mergeplanes=format=gray[o0]'],true,/Only planar formats with more than one component are supported/],
   [['gray'],['-filter_complex','[0:v]mergeplanes=format=rgb24[o0]'],true,/Only planar formats with more than one component are supported/],
   [['gray'],['-filter_complex','[0:v]mergeplanes=0x00000004:yuv444p[o0]'],true,/Mapping with out of range input and\/or plane number/],
   [['gray'],['-filter_complex','[0:v]mergeplanes=mapping=0x40000000[o0]'],true,/Result too large/],
   [['gray'],['-filter_complex','[0:v]mergeplanes=map0s=4[o0]'],true,/Result too large/],
   [['gray'],['-filter_complex','[0:v]mergeplanes=format=foo[o0]'],true,/Unable to parse "format" option value "foo" as pixel format/],
   [['gray'],['-filter_complex','[0:v]mergeplanes=format=5[o0]'],false,/numeric or none format values/],
   [['gray'],['-filter_complex','[0:v]mergeplanes=enable=1:format=yuv444p[o0]'],true,/Timeline \('enable' option\) not supported/],
   [['gray'],['-filter_complex','[0:v]mergeplanes=format=yuv444p:baz=2[o0]'],true,/Option not found/],
   // Native copies half of each interleaved chroma row and leaves the rest of the pool buffer as it was.
   [['gray','half'],['-filter_complex','[0:v][1:v]mergeplanes=0x0010:nv12[o0]'],false,/output format nv12 is not implemented/],
   [['gray'],['-filter_complex','[0:v]split=3[a][b][c];[a][b][c]mergeplanes=map1s=1:map2s=2[o0]'],false,/yuva444p, which is not implemented/],
  ];
  for(const [names,filter,nativeFails,message]of cases){
   const inputs=names.map(name=>byName.get(name)!),label=filter.join(' ');
   for(const input of inputs)writeFileSync(join(root,input.name),input.data);
   const run=spawnSync(ffmpeg,['-y','-v','error',...inputs.flatMap(input=>rawArgs(input,join(root,input.name))),...filter,...(filter[0]==='-filter_complex'?['-map','[o0]']:[]),'-c:v','rawvideo','-f','rawvideo',join(root,'out.raw')],{timeout:10000});
   if(nativeFails){expect(run.status,label).not.toBe(0);expect(String(run.stderr),label).toMatch(message);expect(existsSync(join(root,'out.raw'))?readFileSync(join(root,'out.raw')).length:0,label).toBe(0);}
   else expect(run.status,label+run.stderr).toBe(0);
   rmSync(join(root,'out.raw'),{force:true});
   for(const [mode,backend]of [['media',media()],['producer',timed('producer')],['pull',timed('pull')],['activation',timed('activation')]] as const){
    let opened=0;const files=new Map(inputs.map(input=>[`/${input.name}`,input.data]));
    const ff=new FFmpeg({filesystem:{async openRead(path){const data=files.get(path)!;return {size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(){opened++;return collectingOutput().output;}},backend,budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:16,maxCpuTimeMs:60000}});
    const result=await ff.exec(['-y',...inputs.flatMap(input=>rawArgs(input,'/'+input.name)),...filter,...(filter[0]==='-filter_complex'?['-map','[o0]']:[]),...(mode==='media'?[]:['-fps_mode','passthrough']),'-c:v','rawvideo','-f','rawvideo','/out']);
    const messages=result.diagnostics.map(diagnostic=>diagnostic.message).join('\n');
    expect(result.exitCode,`${mode}/${label}`).not.toBe(0);expect(opened,`${mode}/${label}`).toBe(0);expect(messages,`${mode}/${label}`).toMatch(message);
    // Native failures keep Native's status; explicit refusals exit 1.
    expect(result.exitCode,`${mode}/${label}`).toBe(nativeFails&&!/not implemented/.test(messages)?run.status:1);
    count++;
   }
  }
  expect(count).toBe(cases.length*4);
 }finally{rmSync(root,{recursive:true,force:true});}
},300000);
it('refuses runtime commands addressed to extractplanes and mergeplanes on the actor command API',()=>{
 const clock={timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}},yuv={...clock,geometry:{format:'yuv420p',width:4,height:4}},gray={...clock,geometry:{format:'gray',width:4,height:4}};
 for(const [description,inputs,filter]of [['[in]extractplanes=y+u[a][b]',[yuv],'extractplanes'],['[i0][i1]mergeplanes=map1s=1:map2s=1:format=yuv444p[out]',[gray,gray],'mergeplanes']] as const){
  const actors=createFrameActors(description,{maxSteps:256,maxQueuedFrames:4,maxQueuedBytes:1<<16,arithmetic:'scalar',numericProfile:'linux-x64',inputs:[...inputs]});
  try{
   expect(()=>actors.sendFilterCommand(filter,'planes','y')).toThrow(`${filter} runtime commands are not implemented`);
   expect(()=>actors.sendEnableCommand('all','0')).toThrow(`${filter} runtime commands are not implemented`);
  }finally{actors.dispose();}
 }
});

it('keeps feeding the other extractplanes outputs after one output reaches its -frames bound, as native does, and refuses closing filters on a branch',async()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-extractplanes-bound-'));let count=0;
 try{
  const input=raw('a','yuv420p',8,6,10,5),graph='[0:v]extractplanes=y+u[o0][o1]';writeFileSync(join(root,'a'),input.data);
  for(const [mode,backend,tail]of [['media',media(),[]],['producer',timed('producer'),timedTail],['pull',timed('pull'),timedTail],['activation',timed('activation'),timedTail]] as const){
   const outs=(prefix:string)=>['-map','[o0]','-frames:v','2',...tail,'-f','framecrc',prefix+'0.out','-map','[o1]',...tail,'-f','framecrc',prefix+'1.out'];
   const run=spawnSync(ffmpeg,['-y','-v','error',...rawArgs(input,join(root,'a')),'-filter_complex',graph,...outs(root+'/')],{timeout:20000});expect(run.status,mode).toBe(0);
   const expected=[0,1].map(o=>readFileSync(join(root,`${o}.out`)));expect(expected.map(data=>data.toString().split('\n').filter(line=>line.startsWith('0,')).length)).toEqual([2,10]);
   const {result,sinks}=await edge([input],backend,[...rawArgs(input,'/a'),'-filter_complex',graph,...outs('/')]);
   expect(result.exitCode,mode+JSON.stringify(result.diagnostics)).toBe(0);for(const o of [0,1])expect(Buffer.from(sinks.get(`/${o}.out`)!.bytes()),`${mode}/${o}`).toEqual(expected[o]);count++;
  }
  // Native stalls here: trim closes its input, extractplanes closes its own (FF_FILTER_FORWARD_STATUS_BACK_ALL) and the
  // other output never ends. trim is chain-only here and refused in graphs with several outputs.
  for(const backend of [media(),timed('producer'),timed('pull'),timed('activation')]){
   let opened=0;const files=new Map([['/a',input.data]]);
   const result=await new FFmpeg({filesystem:{async openRead(path){const data=files.get(path)!;return {size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,4096));}};},async openWrite(){opened++;return collectingOutput().output;}},backend,budget:{maxResidentBytes:1<<24,maxBufferBytes:65536,maxPendingPackets:16,maxCpuTimeMs:60000}}).exec([...rawArgs(input,'/a'),'-filter_complex','[0:v]extractplanes=y+u[a][o1];[a]trim=end_frame=2[o0]','-map','[o0]','-f','rawvideo','/0','-map','[o1]','-f','rawvideo','/1']);
   expect(result.exitCode).not.toBe(0);expect(opened).toBe(0);count++;
  }
  expect(count).toBe(8);
 }finally{rmSync(root,{recursive:true,force:true});}
},120000);
