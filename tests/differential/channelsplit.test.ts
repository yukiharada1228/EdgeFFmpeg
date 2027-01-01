import {describe,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
const native=resolve('.build/reference/ffmpeg');
/** Raw formats: [-f name, bytes per sample, float]. */
const formats=[['u8',1,false],['s16le',2,false],['s24le',3,false],['s32le',4,false],['f32le',4,true],['s16be',2,false],['mulaw',1,false]] as const;
/** Default layouts by channel count with their channel names in order. */
const layouts:Record<number,readonly [string,readonly string[]]>={1:['mono',['FC']],2:['stereo',['FL','FR']],3:['2.1',['FL','FR','LFE']],4:['4.0',['FL','FR','FC','BC']],5:['5.0',['FL','FR','FC','BL','BR']],6:['5.1',['FL','FR','FC','LFE','BL','BR']],7:['6.1',['FL','FR','FC','LFE','BC','SL','SR']],8:['7.1',['FL','FR','FC','LFE','BL','BR','SL','SR']]};
function fixture(width:number,float:boolean,channels:number,samples:number):Uint8Array{
 const data=Uint8Array.from({length:samples*channels*width},(_,i)=>(i*37+13+(i%(channels*width))*101)&255);
 if(float){const view=new DataView(data.buffer);for(let i=0;i<samples*channels;i++)view.setFloat32(i*4,Math.sin(i*.123+(i%channels))*1.1+.3*Math.cos(i*.49),true);}
 return data;
}
async function harness(prefix:string){
 const root=mkdtempSync(join(tmpdir(),prefix)),filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
 const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<20,maxBufferBytes:4096,maxPendingPackets:32,maxCpuTimeMs:1000}});
 return {root,frontend};
}
type Context=Awaited<ReturnType<typeof harness>>;
const local=(context:Context,arg:string,prefix:string)=>arg.startsWith('/')?join(context.root,prefix+arg.slice(1)):arg;
/** Runs native with every virtual path under the root (outputs prefixed `native-`) and the CLI on the same argv; compares every output file byte for byte. */
async function compare(context:Context,argv:readonly string[],label:string):Promise<Buffer[]>{
 const outputs=argv.filter((arg,index)=>arg.startsWith('/')&&argv[index-1]!=='-i');
 const run=spawnSync(native,['-v','error','-y','-filter_threads','1',...argv.map((arg,index)=>local(context,arg,argv[index-1]==='-i'?'':'native-'))]);
 expect(run.status,`${label} native ${run.stderr.toString()}`).toBe(0);
 const result=await context.frontend.exec(['-y',...argv]);
 expect(result.exitCode,`${label} ${JSON.stringify(result.diagnostics)}`).toBe(0);
 expect(result.outputs,label).toEqual(outputs);
 return outputs.map(out=>{const expected=readFileSync(local(context,out,'native-'));expect(readFileSync(local(context,out,'')).equals(expected),`${label} ${out}`).toBe(true);return expected;});
}
/** One -map per label, each to its own file with the given output options. */
const mapped=(labels:readonly string[],extension:string,options:readonly string[]=[],start=0)=>labels.flatMap((label,index)=>['-map',`[${label}]`,...options,`/o${start+index}.${extension}`]);
const graph=(filter:string,labels:readonly string[])=>filter+labels.map(label=>`[${label}]`).join('');
describe('channelsplit against native',()=>{
 it('matches native raw bytes for every output of every default layout from 1 to 8 channels in seven PCM formats',async()=>{
  const context=await harness('edgeffmpeg-channelsplit-raw-');let compared=0;
  try{
   for(const [raw,width,float] of formats)for(let channels=1;channels<=8;channels++){
    const [layout,names]=layouts[channels]!;
    writeFileSync(join(context.root,'input'),fixture(width,float,channels,301));
    const files=await compare(context,['-f',raw,'-ar','8000','-ac',String(channels),'-i','/input','-filter_complex',graph(`channelsplit=channel_layout=${layout}`,names),...mapped(names,'raw',['-f',raw])],`${raw} ${layout}`);
    compared+=files.length;
   }
   expect(compared).toBe(formats.length*36);
  }finally{rmSync(context.root,{recursive:true,force:true});}
 },300000);
 it('matches native for channel subsets, custom orders, duplicates, every layout string form, option forms and input bindings',async()=>{
  const context=await harness('edgeffmpeg-channelsplit-forms-');let compared=0;
  try{
   writeFileSync(join(context.root,'input'),fixture(2,false,6,1237));
   const input=['-f','s16le','-ar','8000','-ac','6','-i','/input'];
   const cases:readonly (readonly [string,number])[]=[
    ['channelsplit=channel_layout=5.1:channels=FC+LFE',2],['channelsplit=channel_layout=5.1:channels=LFE+FL',2],['channelsplit=channel_layout=5.1:channels=FC+FC',2],
    ['channelsplit=channel_layout=5.1:channels=BR+BL+FR+FL',4],['channelsplit=channel_layout=5.1:channels=3',2],['channelsplit=channel_layout=5.1:channels=0x30',2],
    ['channelsplit=channel_layout=5.1:channels=060',2],['channelsplit=channel_layout=5.1:channels=2 channels (FL+FR)',2],['channelsplit=channel_layout=5.1:channels=FR+FL+',2],
    ['channelsplit=channel_layout=5.1:channels=quad',4],['channelsplit=channel_layout=5.1:channels=2c',2],['channelsplit=channel_layout=5.1:channels=all',6],
    ['channelsplit=5.1:FC',1],['channelsplit=channels=LFE:channel_layout=5.1',1],['channelsplit=channel_layout=0x3F',6],['channelsplit=channel_layout=63:channels=LFE',1],
    ['channelsplit=channel_layout=6c:channels=BL',1],['channelsplit=channel_layout=FL+FR+FC+LFE+BL+BR:channels=FR',1],['channelsplit=channel_layout=6 channels (FL+FR+FC+LFE+BL+BR):channels=BR+FC',2],
    ['channelsplit=channel_layout=5.1:channels=FL+FR+FC+LFE+BL+BR+FL',7],["channelsplit=channel_layout='5.1':channels='FC+LFE'",2],['channelsplit@split=channel_layout=5.1:channels=FC',1],
    ['[0:a]channelsplit=channel_layout=5.1:channels=FC',1],['[0]channelsplit=channel_layout=5.1:channels=LFE',1],['[0:0]channelsplit=channel_layout=5.1:channels=BL',1],['[0:a:0] channelsplit=channel_layout=5.1:channels=BR',1],
    [' channelsplit = channel_layout=5.1 : channels=FL+BR ',2]
   ];
   for(const [index,[filter,count]] of cases.entries()){
    const labels=Array.from({length:count},(_,pad)=>`p${index}_${pad}`);
    compared+=(await compare(context,[...input,'-filter_complex',graph(filter,labels),...mapped(labels,'wav')],filter)).length;
   }
   // Stereo default layout with the filter's default options.
   writeFileSync(join(context.root,'stereo'),fixture(2,false,2,997));
   compared+=(await compare(context,['-f','s16le','-ar','44100','-ac','2','-i','/stereo','-filter_complex','channelsplit[L][R]',...mapped(['L','R'],'wav')],'default options')).length;
   expect(compared).toBe(cases.reduce((sum,[,count])=>sum+count,0)+2);
  }finally{rmSync(context.root,{recursive:true,force:true});}
 },300000);
 it('matches native WAV headers, framecrc packets and layout names, WAV inputs with and without masks, unknown layouts and empty input',async()=>{
  const context=await harness('edgeffmpeg-channelsplit-mux-');let compared=0;
  try{
   for(const [raw,width,float] of formats){
    const codec=`pcm_${raw}`,names=layouts[6]![1];
    writeFileSync(join(context.root,'input'),fixture(width,float,6,4001));
    const input=['-f',raw,'-ar','48000','-ac','6','-i','/input'];
    if(raw==='u8'||raw==='s16le'||raw==='s24le'||raw==='s32le'||raw==='f32le'||raw==='mulaw')compared+=(await compare(context,[...input,'-filter_complex',graph('channelsplit=channel_layout=5.1',names),...mapped(names,'wav',['-c:a',codec])],`${raw} wav`)).length;
    const crcs=await compare(context,[...input,'-filter_complex',graph('channelsplit=channel_layout=5.1',names),...mapped(names,'crc',['-c:a',codec,'-bitexact','-f','framecrc'])],`${raw} framecrc`);
    compared+=crcs.length;
    expect(crcs.map(crc=>/#channel_layout_name 0: (.*)/.exec(crc.toString())?.[1])).toEqual(['1 channels (FL)','1 channels (FR)','mono','1 channels (LFE)','1 channels (BL)','1 channels (BR)']);
   }
   // WAV inputs: extensible 5.1, plain six channels (guessed 5.1), extensible 5.1(side) split with its own layout, and a high sample rate.
   for(const [name,mask,layout,rate] of [['ext51',0x3f,'5.1',8000],['plain6',null,'5.1',8000],['side',0x60f,'5.1(side)',8000],['rate96',0x3f,'5.1',96000]] as const){
    writeFileSync(join(context.root,name),wav(6,mask,rate,fixture(2,false,6,700)));
    const labels=layout==='5.1'?layouts[6]![1]:['FL','FR','FC','LFE','SL','SR'];
    compared+=(await compare(context,['-i',`/${name}`,'-filter_complex',graph(`channelsplit=channel_layout=${layout}`,labels),...mapped(labels,'wav')],name)).length;
   }
   // -guess_layout_max 0: an unknown layout of the filter's channel count is accepted unconverted.
   writeFileSync(join(context.root,'input'),fixture(2,false,6,500));
   compared+=(await compare(context,['-guess_layout_max','0','-f','s16le','-ar','8000','-ac','6','-i','/input','-filter_complex',graph('channelsplit=channel_layout=5.1',layouts[6]![1]),...mapped(layouts[6]![1],'wav')],'unknown 5.1')).length;
   compared+=(await compare(context,['-guess_layout_max','0','-f','s16le','-ar','8000','-ac','2','-i','/input','-filter_complex','channelsplit[a][b]',...mapped(['a','b'],'wav')],'unknown stereo')).length;
   // Empty WAV input: every output gets a header and no samples.
   writeFileSync(join(context.root,'empty'),wav(2,null,8000,new Uint8Array(0)));
   compared+=(await compare(context,['-i','/empty','-filter_complex','channelsplit[a][b]',...mapped(['a','b'],'wav')],'empty')).length;
   // Mixed output formats in one command.
   writeFileSync(join(context.root,'input'),fixture(4,true,3,777));
   compared+=(await compare(context,['-f','f32le','-ar','22050','-ac','3','-i','/input','-filter_complex','channelsplit=2.1[a][b][c]','-map','[a]','-c:a','pcm_f32le','/m0.wav','-map','[b]','-f','f32le','/m1.raw','-map','[c]','-c:a','pcm_f32le','-bitexact','-f','framecrc','/m2.crc'],'mixed')).length;
   expect(compared).toBe(6*6+7*6+24+6+2+2+3);
  }finally{rmSync(context.root,{recursive:true,force:true});}
 },300000);
 it('re-interleaves to native join and amerge output, while graphs that combine inside the CLI are refused',async()=>{
  const context=await harness('edgeffmpeg-channelsplit-combine-');
  try{
   for(const [raw,width,float] of formats.filter(([raw])=>['u8','s16le','s32le','f32le'].includes(raw))){
    const names=layouts[6]![1],input=['-f',raw,'-ar','8000','-ac','6','-i','/input'];
    writeFileSync(join(context.root,'input'),fixture(width,float,6,1500));
    const planes=await compare(context,[...input,'-filter_complex',graph('channelsplit=channel_layout=5.1',names),...mapped(names,'raw',['-f',raw])],`${raw} split`);
    const interleaved=new Uint8Array(planes[0]!.length*6);
    for(let sample=0;sample<planes[0]!.length/width;sample++)for(const [channel,plane] of planes.entries())interleaved.set(plane.subarray(sample*width,(sample+1)*width),(sample*6+channel)*width);
    for(const combine of ['join=inputs=6:channel_layout=5.1','amerge=inputs=6']){
     const description=`${graph('channelsplit=channel_layout=5.1',names)};${names.map(name=>`[${name}]`).join('')}${combine}[out]`,out=join(context.root,`combined-${raw}.raw`);
     const run=spawnSync(native,['-v','error','-y',...input.map(arg=>arg==='/input'?join(context.root,'input'):arg),'-filter_complex',description,'-map','[out]','-f',raw,out]);
     expect(run.status,`${raw} ${combine} ${run.stderr.toString()}`).toBe(0);
     expect(readFileSync(out).equals(interleaved),`${raw} ${combine}`).toBe(true);
     const result=await context.frontend.exec([...input,'-filter_complex',description,'-map','[out]','-f',raw,'/combined.raw']);
     expect(result.exitCode,combine).toBe(1);
     expect(result.diagnostics.at(-1)?.message).toBe(`Complex audio graphs implement only channelsplit; unsupported filter: ${combine.split('=')[0]}`);
     expect(existsSync(join(context.root,'combined.raw'))).toBe(false);
    }
   }
  }finally{rmSync(context.root,{recursive:true,force:true});}
 },120000);
 it('refuses native failures with native text and status, and unimplemented graphs native accepts, before any output',async()=>{
  const context=await harness('edgeffmpeg-channelsplit-refuse-');
  try{
   writeFileSync(join(context.root,'in6'),fixture(2,false,6,400));writeFileSync(join(context.root,'in2'),fixture(2,false,2,400));writeFileSync(join(context.root,'f64'),new Uint8Array(8*2*100));
   const i6=['-f','s16le','-ar','8000','-ac','6','-i','/in6'],i2=['-f','s16le','-ar','8000','-ac','2','-i','/in2'];
   // [argv, our message, our exit status, native exit status]
   const cases:readonly (readonly [readonly string[],string,number,number])[]=[
    [[...i6,'-filter_complex','channelsplit=channel_layout=5.1:channels=SL[c]','-map','[c]','/r.wav'],"Channel name 'SL' not present in channel layout '5.1'.",234,234],
    [[...i6,'-filter_complex','channelsplit=channel_layout=5.1:channels=FC+TFL[c][d]','-map','[c]','/r.wav','-map','[d]','/s.wav'],"Channel name 'TFL' not present in channel layout '5.1'.",234,234],
    [[...i6,'-filter_complex','channelsplit=channel_layout=5.1:channels=XX[c]','-map','[c]','/r.wav'],'Error initializing filters: channelsplit channels "XX" is not a channel layout',234,234],
    [[...i6,'-filter_complex','channelsplit=channel_layout=5.1:channels=[c]','-map','[c]','/r.wav'],'Error initializing filters: channelsplit channels "" is not a channel layout',234,234],
    [[...i6,'-filter_complex','channelsplit=channel_layout=foo[c]','-map','[c]','/r.wav'],'Unable to parse "channel_layout" option value "foo" as channel layout',234,234],
    [[...i6,'-filter_complex','channelsplit=channel_layout=5.1:bogus=1[c]','-map','[c]','/r.wav'],"Error applying option 'bogus' to filter 'channelsplit': Option not found",8,8],
    [[...i2,'-filter_complex','channelsplit=stereo:all:x[a][b]','-map','[a]','/r.wav','-map','[b]','/s.wav'],"No option name near 'x'",234,234],
    [[...i2,'-filter_complex','channelsplit=channels=2C[a][b]','-map','[a]','/r.wav','-map','[b]','/s.wav'],"Channel name 'NONE' not present in channel layout 'stereo'.",234,234],
    [[...i2,'-filter_complex','channelsplit=channel_layout=quad:channels=FL+FC[a]','-map','[a]','/r.wav'],"Channel name 'FC' not present in channel layout 'quad'.",234,234],
    [[...i2,'-filter_complex','channelsplit=channel_layout=FL+FC:channels=FR[a]','-map','[a]','/r.wav'],"Channel name 'FR' not present in channel layout '2 channels (FL+FC)'.",234,234],
    [[...i2,'-filter_complex','channelsplit=channel_layout=6C:channels=2C[a]','-map','[a]','/r.wav'],"Channel name 'NONE' not present in channel layout '6 channels'.",234,234],
    [[...i2,'-filter_complex','channelsplit=channels=XX:bogus=1[a]','-map','[a]','/r.wav'],"Error applying option 'bogus' to filter 'channelsplit': Option not found",8,8],
    [[...i2,'-filter_complex','channelsplit=channel_layout=foo:bogus=1[a]','-map','[a]','/r.wav'],'Unable to parse "channel_layout" option value "foo" as channel layout',234,234],
    [[...i2,'-filter_complex','channelsplit=channels=USR1[a]','-map','[a]','/r.wav'],'Unsupported channelsplit channels: USR1',1,0],
    [[...i2,'-filter_complex','channelsplit[a][b]','-map','[a]','/r.wav'],"Filter 'channelsplit' has output 1 (b) unconnected",234,234],
    [[...i2,'-filter_complex','channelsplit[a][b]','-map','[a]','/r.wav','-map','[x]','/s.wav'],"Output with label 'x' does not exist in any defined filter graph, or was already used elsewhere.",234,234],
    [[...i2,'-filter_complex','channelsplit[a][b]','-map','[a]','/r.wav','-map','[a]','/s.wav'],"Output with label 'a' does not exist in any defined filter graph, or was already used elsewhere.",234,234],
    [[...i2,'-filter_complex','[1:a]channelsplit[a][b]','-map','[a]','/r.wav','-map','[b]','/s.wav'],'Invalid file index 1 in filtergraph description [1:a]channelsplit[a][b].',234,234],
    // Native converts or binds implicitly; not implemented here.
    [[...i2,'-filter_complex','channelsplit=channel_layout=5.1:channels=FC[c]','-map','[c]','/r.wav'],'channelsplit channel_layout 5.1 differs from input layout stereo, which is not implemented',1,0],
    [[...i6,'-filter_complex','channelsplit=channel_layout=5.1(side):channels=FC[c]','-map','[c]','/r.wav'],'channelsplit channel_layout 5.1(side) differs from input layout 5.1, which is not implemented',1,0],
    [['-f','f64le','-ar','8000','-ac','2','-i','/f64','-filter_complex','channelsplit[a][b]','-map','[a]','-c:a','pcm_f64le','/r.wav','-map','[b]','-c:a','pcm_f64le','/s.wav'],'channelsplit with dbl input negotiates s64p, which is not implemented',1,0],
    [[...i2,'-filter_complex','channelsplit[a][b]','-map','[a]','-c:a','pcm_f32le','/r.wav','-map','[b]','/s.wav'],'channelsplit output codec pcm_f32le converts s16 to flt, which is not implemented',1,0],
    [[...i2,'-filter_complex','channelsplit=channels=FR','/r.wav'],'Unlabeled channelsplit outputs are not implemented: label every output pad and map it with -map',1,0],
    [[...i2,'-filter_complex','channelsplit[a][b]','-map','[a]','-ss','0.01','/r.wav','-map','[b]','/s.wav'],'Unsupported complex audio output option: -ss',1,0],
    [[...i6,'-filter_complex','channelsplit=channel_layout=5.1:channels=FL@x[c]','-map','[c]','/r.wav'],'Unsupported channelsplit channels: FL@x',1,0],
    [[...i6,'-filter_complex','channelsplit=channel_layout=5.1:channels=FC,anull[c]','-map','[c]','/r.wav'],'Complex audio graphs implement only channelsplit; unsupported filter: anull',1,0],
    [[...i2,'-filter_complex','channelsplit[a][b]','-map','[a]','/r.aiff','-map','[b]','/s.wav'],'channelsplit output format aiff is not implemented (wav, framecrc or raw PCM)',1,0],
    [[...i2,'-af','channelsplit=channels=FR','-f','s16le','/r.raw'],'Unsupported audio filter: channelsplit=channels=FR',1,0]
   ];
   for(const [argv,message,status,nativeStatus] of cases){
    const label=argv.join(' ');
    const nativeRun=spawnSync(native,['-v','error','-y','-filter_threads','1',...argv.map((arg,index)=>arg.startsWith('/')?join(context.root,(argv[index-1]==='-i'?'':'native-')+arg.slice(1)):arg)]);
    expect(nativeRun.status,`${label} ${nativeRun.stderr.toString()}`).toBe(nativeStatus);
    if(nativeStatus===234||nativeStatus===8)expect(nativeRun.stderr.toString(),label).toContain(message.startsWith('Error initializing filters')?'Error initializing filters':message);
    const result=await context.frontend.exec(argv);
    expect(result.exitCode,label).toBe(status);
    expect(result.diagnostics.at(-1)?.message,label).toBe(message);
    for(const out of ['r.wav','s.wav','r.raw','r.aiff'])expect(existsSync(join(context.root,out)),`${label} ${out}`).toBe(false);
   }
  }finally{rmSync(context.root,{recursive:true,force:true});}
 },120000);
});
/** s16 WAV: WAVEFORMATEXTENSIBLE with `mask`, or a plain PCM header when mask is null. */
function wav(channels:number,mask:number|null,rate:number,payload:Uint8Array):Uint8Array{
 const fmt=mask===null?16:40,bytes=new Uint8Array(28+fmt+payload.length),out=new DataView(bytes.buffer),text=(at:number,value:string)=>{for(let index=0;index<value.length;index++)bytes[at+index]=value.charCodeAt(index);};
 text(0,'RIFF');out.setUint32(4,20+fmt+payload.length,true);text(8,'WAVE');text(12,'fmt ');out.setUint32(16,fmt,true);
 out.setUint16(20,mask===null?1:0xfffe,true);out.setUint16(22,channels,true);out.setUint32(24,rate,true);out.setUint32(28,rate*channels*2,true);out.setUint16(32,channels*2,true);out.setUint16(34,16,true);
 if(mask!==null){out.setUint16(36,22,true);out.setUint16(38,16,true);out.setUint32(40,mask>>>0,true);bytes.set([1,0,0,0,0,0,0x10,0,0x80,0,0,0xaa,0,0x38,0x9b,0x71],44);}
 text(20+fmt,'data');out.setUint32(24+fmt,payload.length,true);bytes.set(payload,28+fmt);
 return bytes;
}
