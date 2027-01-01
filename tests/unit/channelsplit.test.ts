import {describe,expect,it} from 'vitest';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ChannelSplitError,channelSplitFormat,channelSplitFrames,parseChannelSplit,splitAudioFrame} from '@edge-ffmpeg/avfilter';
import {ChannelLayoutUnsupportedError,parseChannelLayout} from '@edge-ffmpeg/avutil';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {wantsComplexChannelSplit} from '../../packages/avformat/src/complex-channelsplit.js';
const bit=(...ids:number[])=>ids.reduce((mask,id)=>mask|1n<<BigInt(id),0n);
const FL=0,FR=1,FC=2,LFE=3,BL=4,BR=5,SL=9,SR=10;
describe('av_channel_layout_from_string',()=>{
 it('parses names, channel lists, described lists, masks, default and unordered counts like native',()=>{
  const native=(channels:number,mask:bigint)=>({order:'native',channels,mask});
  const cases:readonly (readonly [string,unknown])[]=[
   ['mono',native(1,bit(FC))],['stereo',native(2,bit(FL,FR))],['5.1',native(6,bit(FL,FR,FC,LFE,BL,BR))],['5.1(side)',native(6,bit(FL,FR,FC,LFE,SL,SR))],['downmix',native(2,bit(29,30))],
   ['FL+FR',native(2,bit(FL,FR))],['FC',native(1,bit(FC))],['FR+FL',{order:'custom',channels:2,ids:[FR,FL]}],['FC+FC',{order:'custom',channels:2,ids:[FC,FC]}],
   ['FL+FR+',native(2,bit(FL,FR))],[' FL + FR ',native(2,bit(FL,FR))],["'FL'+F\\R",native(2,bit(FL,FR))],
   ['2 channels (FL+FR)',native(2,bit(FL,FR))],['2channels(FR+FL)',{order:'custom',channels:2,ids:[FR,FL]}],['1 channels (LFE)',native(1,bit(LFE))],
   ['3',native(2,bit(FL,FR))],['0x3F',native(6,bit(FL,FR,FC,LFE,BL,BR))],['0X30',native(2,bit(BL,BR))],['060',native(2,bit(BL,BR))],[' +3',native(2,bit(FL,FR))],['18446744073709551615',native(64,(1n<<64n)-1n)],
   ['6c',native(6,bit(FL,FR,FC,LFE,BL,BR))],['1c',native(1,bit(FC))],['4294967298c',native(2,bit(FL,FR))],['6C',{order:'unspec',channels:6}],['2 channels',{order:'unspec',channels:2}],
   // AVERROR(EINVAL)
   ['',null],['XX',null],['FL++FR',null],['+FL',null],['FL+XX',null],['0',null],['-3',null],['0x',null],['08',null],['18446744073709551616',null],['9c',null],['0c',null],['-2C',null],
   ['3 channels (FL+FR)',null],['2 channels (FL+FR) ',null],['2 channels (FL+FR',null],['@FL',null],['2  C',null],['fl',null]
  ];
  expect(cases).toHaveLength(45);
  for(const [text,expected] of cases)expect(parseChannelLayout(text),JSON.stringify(text)).toEqual(expected);
 });
 it('refuses accepted strings whose layout is not modelled',()=>{
  for(const text of ['ambisonic 1','USR3','FL+USR40','AMBI0','UNK','UNSD','FL@left','FL+FR@right','2 channels (FL+UNK)'])expect(()=>parseChannelLayout(text),text).toThrow(ChannelLayoutUnsupportedError);
 });
});
const refuse=(options:string|null,message:string,status:number|null)=>{
 let error:unknown;try{parseChannelSplit(options);}catch(caught){error=caught;}
 expect(error,String(options)).toBeInstanceOf(ChannelSplitError);expect((error as ChannelSplitError).message,String(options)).toBe(message);expect((error as ChannelSplitError).status,String(options)).toBe(status);
};
describe('channelsplit options and init',()=>{
 it('defaults to stereo and all channels, and names pads and mono output layouts after the channels',()=>{
  expect(parseChannelSplit(null)).toEqual({name:'channelsplit',layout:{channels:2,mask:3n,name:'stereo'},outputs:[
   {pad:'FL',channel:FL,source:0,mask:1n,layout:'1 channels (FL)'},{pad:'FR',channel:FR,source:1,mask:2n,layout:'1 channels (FR)'}]});
  const pads=(options:string)=>parseChannelSplit(options).outputs.map(output=>[output.pad,output.source,output.layout]);
  expect(pads('channel_layout=5.1')).toEqual([['FL',0,'1 channels (FL)'],['FR',1,'1 channels (FR)'],['FC',2,'mono'],['LFE',3,'1 channels (LFE)'],['BL',4,'1 channels (BL)'],['BR',5,'1 channels (BR)']]);
  expect(pads('channel_layout=5.1:channels=FC+LFE')).toEqual([['FC',2,'mono'],['LFE',3,'1 channels (LFE)']]);
  expect(pads('channel_layout=5.1:channels=LFE+FL')).toEqual([['LFE',3,'1 channels (LFE)'],['FL',0,'1 channels (FL)']]);
  expect(pads('5.1:FC+FC')).toEqual([['FC',2,'mono'],['FC',2,'mono']]);
  expect(pads('channels=BC:channel_layout=4.0')).toEqual([['BC',3,'1 channels (BC)']]);
  expect(pads('channel_layout=7.1:channels=3')).toEqual([['FL',0,'1 channels (FL)'],['FR',1,'1 channels (FR)']]);
  expect(pads('channel_layout=5.1(side):channels=SR+SL')).toEqual([['SR',5,'1 channels (SR)'],['SL',4,'1 channels (SL)']]);
  expect(pads('channel_layout=downmix')).toEqual([['DL',0,'1 channels (DL)'],['DR',1,'1 channels (DR)']]);
  // A later option wins; quoting is removed by the option tokenizer.
  expect(pads("channel_layout=mono:channel_layout='stereo':channels=FR")).toEqual([['FR',1,'1 channels (FR)']]);
 });
 it('fails like native init with native text and status, and refuses unmodelled layouts without a status',()=>{
  refuse('channel_layout=5.1:channels=SL',"Channel name 'SL' not present in channel layout '5.1'.",234);
  refuse('channel_layout=quad:channels=FL+FC',"Channel name 'FC' not present in channel layout 'quad'.",234);
  refuse('channels=TFL',"Channel name 'TFL' not present in channel layout 'stereo'.",234);
  refuse('channel_layout=FL+FC:channels=FR',"Channel name 'FR' not present in channel layout '2 channels (FL+FC)'.",234);
  refuse('channels=2C',"Channel name 'NONE' not present in channel layout 'stereo'.",234);
  refuse('channel_layout=6C:channels=FC',"Channel name 'FC' not present in channel layout '6 channels'.",234);
  refuse('channel_layout=6C:channels=2C',"Channel name 'NONE' not present in channel layout '6 channels'.",234);
  refuse('channels=XX','Error initializing filters: channelsplit channels "XX" is not a channel layout',234);
  refuse('channels=','Error initializing filters: channelsplit channels "" is not a channel layout',234);
  refuse('channel_layout=foo','Unable to parse "channel_layout" option value "foo" as channel layout',234);
  refuse('channel_layout=foo:bogus=1','Unable to parse "channel_layout" option value "foo" as channel layout',234);
  refuse('channels=XX:bogus=1',"Error applying option 'bogus' to filter 'channelsplit': Option not found",8);
  refuse('stereo:all:x',"No option name near 'x'",234);
  refuse('channel_layout=FR+FL','Unsupported channelsplit channel_layout: FR+FL',null);
  refuse('channel_layout=6C','Unsupported channelsplit channel_layout: 6C',null);
  refuse('channel_layout=0x40000','Unsupported channelsplit channel_layout: 0x40000',null);
  refuse('channel_layout=ambisonic 1','Unsupported channelsplit channel_layout: ambisonic 1',null);
  refuse('channels=FL@left','Unsupported channelsplit channels: FL@left',null);
  refuse('channels=USR1','Unsupported channelsplit channels: USR1',null);
  refuse('channel_layout=0x1FFFE003FFFF','channelsplit supports at most 32 outputs',null);
 });
 it('negotiates the planar form of the input, requires the channel_layout or an unknown layout of its count, and refuses dbl',()=>{
  const step=parseChannelSplit('channel_layout=5.1');
  for(const [input,working] of <const>[['u8','u8p'],['s16','s16p'],['s32','s32p'],['flt','fltp'],['u8p','u8p'],['s16p','s16p'],['s32p','s32p'],['fltp','fltp'],['dblp','dblp']])
   expect(channelSplitFormat(step,{channels:6,mask:0x3fn,sampleFormat:input}),input).toBe(working);
  expect(channelSplitFormat(step,{channels:6,mask:null,sampleFormat:'s16'})).toBe('s16p');
  const fails=(input:{channels:number;mask:bigint|null;sampleFormat:string},message:string)=>{expect(()=>channelSplitFormat(step,input)).toThrow(message);};
  fails({channels:6,mask:0x60fn,sampleFormat:'s16'},'channelsplit channel_layout 5.1 differs from input layout 5.1(side), which is not implemented');
  fails({channels:2,mask:3n,sampleFormat:'s16'},'channelsplit channel_layout 5.1 differs from input layout stereo, which is not implemented');
  fails({channels:5,mask:null,sampleFormat:'s16'},'channelsplit channel_layout 5.1 differs from input layout 5 channels, which is not implemented');
  fails({channels:6,mask:0x3fn,sampleFormat:'dbl'},'channelsplit with dbl input negotiates s64p, which is not implemented');
 });
});
const widthOf=(format:string)=>({u8:1,s16:2,s32:4,flt:4,dbl:8} as Record<string,number>)[format.replace(/p$/,'')]!;
function frame(format:string,channels:number,samples:number,offset=0):AudioFrameData{
 const width=widthOf(format),planar=format.endsWith('p'),fill=(plane:Uint8Array,channel:number)=>{for(let index=0;index<plane.length;index++)plane[index]=(index*13+offset*7+channel*61+5)&255;return plane;};
 const planes=planar?Array.from({length:channels},(_,channel)=>fill(new Uint8Array(samples*width),channel)):[fill(new Uint8Array(samples*width*channels),0)];
 return {sampleRate:8000,channels,channelLayout:'unspecified',sampleFormat:format,samples,planes,pts:{value:BigInt(offset),timeBase:{num:1n,den:8000n}}};
}
/** Naive restatement: every sample of channel `source`, taken from packed interleaving or the planar plane. */
function channelBytes(input:AudioFrameData,source:number):Uint8Array{
 const width=widthOf(input.sampleFormat);
 if(input.sampleFormat.endsWith('p'))return input.planes[source]!.slice();
 const out=new Uint8Array(input.samples*width);
 for(let sample=0;sample<input.samples;sample++)for(let byte=0;byte<width;byte++)out[sample*width+byte]=input.planes[0]![(sample*input.channels+source)*width+byte]!;
 return out;
}
describe('channelsplit filter_frame',()=>{
 it('emits one mono planar frame per output carrying its input channel and the input timestamp, for every format',()=>{
  for(const format of ['u8','s16','s32','flt','u8p','s16p','s32p','fltp','dblp'])for(const options of ['channel_layout=5.1','channel_layout=5.1:channels=LFE+FL+BR','channel_layout=5.1:channels=FC+FC+FC']){
   const step=parseChannelSplit(options),input=frame(format,6,37,11),before=input.planes.map(plane=>plane.slice());
   const outputs=splitAudioFrame(step,input,{maxFrameBytes:1<<20});
   expect(outputs).toHaveLength(step.outputs.length);
   for(const [index,output] of outputs.entries()){
    const selected=step.outputs[index]!;
    expect(output.channels).toBe(1);expect(output.samples).toBe(37);expect(output.sampleRate).toBe(8000);
    expect(output.sampleFormat).toBe(format.endsWith('p')?format:`${format}p`);expect(output.channelLayout).toBe(selected.layout);
    expect(output.pts).toEqual({value:11n,timeBase:{num:1n,den:8000n}});
    expect(output.planes).toHaveLength(1);expect(output.planes[0]).toEqual(channelBytes(input,selected.source));
   }
   // No two outputs share storage, and the input is untouched.
   const buffers=outputs.map(output=>output.planes[0]!);
   for(const [a,first] of buffers.entries())for(const second of buffers.slice(a+1))expect(first.buffer===second.buffer&&first.byteOffset===second.byteOffset,`${format} ${options}`).toBe(false);
   input.planes.forEach((plane,index)=>expect(plane).toEqual(before[index]));
  }
 });
 it('keeps a null timestamp, refuses a wrong channel count, dbl, over-budget frames and cancellation',()=>{
  const step=parseChannelSplit(null);
  expect(splitAudioFrame(step,{...frame('s16',2,4),pts:null},{maxFrameBytes:1024}).map(output=>output.pts)).toEqual([null,null]);
  expect(()=>splitAudioFrame(step,frame('s16',3,4),{maxFrameBytes:1024})).toThrow('channelsplit expects 2 channels, got 3');
  expect(()=>splitAudioFrame(step,frame('dbl',2,4),{maxFrameBytes:1024})).toThrow('channelsplit with dbl input negotiates s64p, which is not implemented');
  expect(()=>splitAudioFrame(step,frame('s16',2,400),{maxFrameBytes:64})).toThrow();
  const controller=new AbortController();controller.abort(new Error('stop'));
  expect(()=>splitAudioFrame(step,frame('s16',2,4),{maxFrameBytes:1024,signal:controller.signal})).toThrow('stop');
 });
 it('streams one output array per input frame and ends every output with the input',async()=>{
  const step=parseChannelSplit('channel_layout=2.1:channels=LFE+FL');
  async function* input(){yield frame('s32',3,5,0);yield frame('s32',3,7,5);}
  const seen:(readonly AudioFrameData[])[]=[];
  for await(const outputs of channelSplitFrames(step,input(),{maxFrameBytes:1024}))seen.push(outputs);
  expect(seen.map(outputs=>outputs.map(output=>[output.samples,output.pts?.value,output.channelLayout]))).toEqual([[[5,0n,'1 channels (LFE)'],[5,0n,'1 channels (FL)']],[[7,5n,'1 channels (LFE)'],[7,5n,'1 channels (FL)']]]);
 });
});
describe('channelsplit complex graph command',()=>{
 async function harness(budget:Partial<{maxResidentBytes:number;maxBufferBytes:number;maxPendingPackets:number}>={}){
  const root=mkdtempSync(join(tmpdir(),'edgeffmpeg-channelsplit-unit-')),filesystem=await createNodeFileSystem({root,maxReadBytes:65536,maxWriteBytes:65536});
  const frontend=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<20,maxBufferBytes:4096,maxPendingPackets:8,maxCpuTimeMs:1000,...budget}});
  writeFileSync(join(root,'in'),Uint8Array.from({length:4*600},(_,index)=>index*7&255));
  return {root,frontend};
 }
 const input=['-f','s16le','-ar','8000','-ac','2','-i','/in'];
 it('routes only graphs that name channelsplit',()=>{
  const command=(graph:string)=>({global:[{name:'-filter_complex',value:graph}],inputs:[],outputs:[]});
  expect(wantsComplexChannelSplit(command('channelsplit[a][b]'))).toBe(true);
  expect(wantsComplexChannelSplit(command('[0:a]channelsplit@x=5.1[a]'))).toBe(true);
  expect(wantsComplexChannelSplit(command('split[a][b]'))).toBe(false);
  expect(wantsComplexChannelSplit(command('['))).toBe(false);
  expect(wantsComplexChannelSplit({global:[],inputs:[],outputs:[]})).toBe(false);
 });
 it('writes each mapped channel to its own output and publishes them together',async()=>{
  const {root,frontend}=await harness();
  try{
   const result=await frontend.exec([...input,'-filter_complex','channelsplit[l][r]','-map','[r]','-f','s16le','/r.raw','-map','[l]','-f','s16le','/l.raw']);
   expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(result.outputs).toEqual(['/r.raw','/l.raw']);
   const source=readFileSync(join(root,'in')),left=readFileSync(join(root,'l.raw')),right=readFileSync(join(root,'r.raw'));
   expect(left.length).toBe(1200);
   for(let sample=0;sample<600;sample++){expect(left.subarray(sample*2,sample*2+2).equals(source.subarray(sample*4,sample*4+2))).toBe(true);expect(right.subarray(sample*2,sample*2+2).equals(source.subarray(sample*4+2,sample*4+4))).toBe(true);}
  }finally{rmSync(root,{recursive:true,force:true});}
 });
 it('refuses out-of-scope commands, budgets, existing outputs and cancellation before publishing anything',async()=>{
  const {root,frontend}=await harness();
  try{
   const fails=async(argv:readonly string[],message:string,options:{signal?:AbortSignal}={})=>{
    const result=await frontend.exec(argv,options);expect(result.exitCode,argv.join(' ')).not.toBe(0);
    if(message)expect(result.diagnostics.at(-1)?.message,argv.join(' ')).toBe(message);
    for(const name of ['a.raw','b.raw'])expect(existsSync(join(root,name)),`${argv.join(' ')} ${name}`).toBe(false);
   };
   const graph=['-filter_complex','channelsplit[a][b]'],outputs=['-map','[a]','-f','s16le','/a.raw','-map','[b]','-f','s16le','/b.raw'];
   await fails([...input,'-filter_complex','channelsplit[a][b]','-filter_complex','channelsplit[c][d]',...outputs],'Multiple complex graphs are not implemented');
   await fails(['-xerror',...input,...graph,...outputs],'Unsupported global option: -xerror');
   await fails(['-ss','0.1',...input,...graph,...outputs],'Unsupported complex audio input option: -ss');
   await fails([...input,'-i','/in',...graph,...outputs],'channelsplit complex graphs require exactly one input');
   await fails([...input,'-filter_complex','channelsplit,channelsplit[a][b]',...outputs],'');
   await fails([...input,'-filter_complex','channelsplit[a][b];channelsplit[c][d]',...outputs],'Complex audio graphs implement exactly one channelsplit filter');
   await fails([...input,'-filter_complex','[in]channelsplit[a][b]',...outputs],'Unsupported complex audio input stream binding');
   await fails([...input,...graph,'-f','s16le','/a.raw','-map','[b]','-f','s16le','/b.raw'],'Each complex audio output requires -map of a labeled channelsplit output');
   await fails([...input,...graph,'-map','[a]','-map','[b]','-f','s16le','/a.raw'],'One mapped channelsplit output per file is implemented');
   await fails([...input,...graph,'-map','[a]','-f','s16le','/a.raw','-map','[b]','-f','s16le','/a.raw'],'Input and output paths must differ');
   await fails([...input,...graph,'-map','[a]','-f','s16le','/in','-map','[b]','-f','s16le','/b.raw'],'Input and output paths must differ');
   await fails([...input,...graph,'-map','[a]','-c:a','copy','-f','s16le','/a.raw','-map','[b]','-f','s16le','/b.raw'],'Filtering and stream copy cannot be combined');
   await fails([...input,...graph,'-map','[a]','/a.raw','-map','[b]','-f','s16le','/b.raw'],'Output #0 requires wav, framecrc or an explicit raw PCM format');
   await fails([...input,...graph,'-map','[a]','-f','s24le','/a.raw','-map','[b]','-f','s16le','/b.raw'],'channelsplit output codec pcm_s24le converts s16 to s32, which is not implemented');
   await fails([...input,...graph,'-map','[a]','-c:a','pcm_s16be','-f','s16le','/a.raw','-map','[b]','-f','s16le','/b.raw'],'Raw PCM mux format must match the selected codec');
   const small=await harness({maxPendingPackets:1});
   try{const result=await small.frontend.exec([...input,...graph,...outputs]);expect(result.exitCode).toBe(1);expect(result.diagnostics.at(-1)?.message).toBe('channelsplit buffers and output queues exceed the resident-byte budget');}finally{rmSync(small.root,{recursive:true,force:true});}
   const tight=await harness({maxResidentBytes:4096,maxBufferBytes:4096});
   try{const result=await tight.frontend.exec([...input,...graph,...outputs]);expect(result.exitCode).toBe(1);expect(result.diagnostics.at(-1)?.code).toBe('resource-budget');}finally{rmSync(tight.root,{recursive:true,force:true});}
   const controller=new AbortController();controller.abort(new Error('cancel'));
   await fails([...input,...graph,...outputs],'',{signal:controller.signal});
   // -n with an existing output exits before creating any output.
   writeFileSync(join(root,'b.raw'),'keep');
   const result=await frontend.exec(['-n',...input,...graph,...outputs]);
   expect(result.exitCode).toBe(0);expect(result.outputs).toEqual([]);expect(existsSync(join(root,'a.raw'))).toBe(false);expect(readFileSync(join(root,'b.raw'),'utf8')).toBe('keep');
  }finally{rmSync(root,{recursive:true,force:true});}
 });
});
