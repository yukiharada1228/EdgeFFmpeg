import {describe,expect,it} from 'vitest';
import {ResourceContext} from '@edge-ffmpeg/core';
import {AudioFilterError,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {parseAudioTrim} from '../../packages/avfilter/src/audio/atrim.js';
import {planClockedOutput,selectClockedOutput} from '../../packages/avformat/src/clocked-output.js';

function frame(start:number,samples:number,pts:bigint|null=BigInt(start)):AudioFrameData {
 const data=new Uint8Array(samples*2);for(let i=0;i<samples;i++)new DataView(data.buffer).setInt16(i*2,start+i,true);
 return {sampleRate:8000,channels:1,channelLayout:'mono',sampleFormat:'s16',samples,planes:[data],pts:pts===null?null:{value:pts,timeBase:{num:1n,den:8000n}}};
}
async function* frames(...items:AudioFrameData[]){yield* items;}
async function collect(stream:AsyncIterable<AudioFrameData>){const result:[bigint|null,number,number][]=[];for await(const item of stream)result.push([item.pts?.value??null,item.samples,new DataView(item.planes[0]!.buffer,item.planes[0]!.byteOffset).getInt16(0,true)]);return result;}
const resources=()=>new ResourceContext({maxResidentBytes:1<<20,maxBufferBytes:65536,maxPendingPackets:2,maxCpuTimeMs:1000},new AbortController().signal);

describe('atrim descriptor',()=>{
 it('parses Native option names, aliases, shorthand order and last-wins overrides',()=>{
  expect(parseAudioTrim('atrim').selection).toEqual({});expect(parseAudioTrim('atrim=').selection).toEqual({});
  // Shorthand skips aliases sharing a field: start, end, start_pts, end_pts, duration, start_sample, end_sample.
  expect(parseAudioTrim('atrim=0.1:0.2:3:4:0.5:6:7').selection).toEqual({start:100000n,end:200000n,startPts:3n,endPts:4n,duration:500000n,startSample:6n,endSample:7n});
  expect(parseAudioTrim('atrim=start=0.1:starti=0.2').selection).toEqual({start:200000n});
  expect(parseAudioTrim('atrim=endi=1500ms:durationi=20us:end=-1').selection).toEqual({end:-1000000n,duration:20n});
  expect(parseAudioTrim('atrim=start_sample=-1:end_sample=0:start_pts=-9:end_pts=+9').selection).toEqual({startSample:-1n,endSample:0n,startPts:-9n,endPts:9n});
  // ff_filter_opt_parse stops at a trailing ':'; get_key and av_get_token trim whitespace around keys and values.
  expect(parseAudioTrim('atrim=0.1:').selection).toEqual({start:100000n});expect(parseAudioTrim('atrim=start=0.1:').selection).toEqual({start:100000n});
  expect(parseAudioTrim('atrim=0.1:0.3:').selection).toEqual({start:100000n,end:300000n});
  expect(parseAudioTrim('atrim=0.1 :0.2').selection).toEqual({start:100000n,end:200000n});
  expect(parseAudioTrim('atrim=start=0.1:end =0.2').selection).toEqual({start:100000n,end:200000n});
  expect(parseAudioTrim('atrim=start_sample= 5000').selection).toEqual({startSample:5000n});
  expect(parseAudioTrim('atrim=start=- 0.1').selection).toEqual({start:-100000n});
  expect(Object.isFrozen(parseAudioTrim('atrim=end=1'))&&Object.isFrozen(parseAudioTrim('atrim=end=1').selection)).toBe(true);
 });
 it('refuses invalid and unimplemented syntax with exact messages',()=>{
  const cases:[string,string][]=[
   ['atrim=0.1:end=0.2:0.3',"No atrim option name near '0.3'"],['atrim=1:2:3:4:5:6:7:8',"No atrim option name near '8'"],['atrim=foo=1','Unsupported atrim option: foo'],
   ['atrim=start=','Invalid atrim start duration: '],['atrim=start_sample=-2','atrim start_sample is out of range'],['atrim=duration=-1','atrim duration is out of range'],['atrim=end_sample=-1','atrim end_sample is out of range'],
   ['atrim=start_pts=1.5','Only integer atrim start_pts values are implemented'],['atrim=end_pts=1e3','Only integer atrim end_pts values are implemented'],
   ['atrim=end_sample=9007199254740993','atrim end_sample beyond 2^53 is not implemented'],['atrim=start=\'1\'','Quoted or escaped atrim options are not implemented'],['atrimx','Unsupported audio filter: atrimx']
  ];
  for(const [text,message]of cases)expect(()=>parseAudioTrim(text),text).toThrow(new AudioFilterError(message));
  expect(()=>compileAudioFilterChain('atrimx')).toThrow('Unsupported audio filter: atrimx');
 });
 it('plans counts, origins and packet sections from the input clock',()=>{
  const chain=compileAudioFilterChain('atrim=start=0.1:end=0.25');
  expect(chain.clocked).toBe(true);expect(compileAudioFilterChain('volume=0.5').clocked).toBe(false);
  const plan=chain.planSamples(3001n,8000,{origin:0n,configuredInput:true,channels:2});
  expect([plan.samples,plan.origin,plan.stages[0]!.packets]).toEqual([1200n,800n,{selection:{start:800n,samples:1200n}}]);
  expect(chain.packetSections(3001n,512n,8000,true,2,0n)).toEqual([{samples:1200n,span:512n,firstPacketSamples:224n}]);
  expect(chain.planSamples(3001n,8000,{origin:240n}).samples).toBe(1200n);expect(chain.planSamples(3001n,8000,{origin:240n}).origin).toBe(800n);
  expect(()=>chain.planSamples(3001n,8000)).toThrow('atrim timestamp selection requires a known input clock origin');
  // Received-sample selections need no clock; an unknown origin stays unknown.
  const samples=compileAudioFilterChain('atrim=start_sample=3:duration=0.001').planSamples(100n,8000);
  expect([samples.samples,Object.hasOwn(samples,'origin')]).toEqual([8n,false]);
  expect(compileAudioFilterChain('atrim=start=1').planSamples(100n,8000,{origin:0n})).toMatchObject({samples:0n,origin:null});
  const reservations=chain.plannedReservations({sampleRate:8000,channels:2,sampleFormat:'s16'},{samples:3001n,origin:0n,configuredInput:true,channels:2});
  expect(reservations.map(entry=>[entry.reservation.frames,entry.reservation.stateBytes,entry.countBuffers])).toEqual([[0,32n,[]]]);
 });
 it('negotiates transparently and refuses unproven neighbours and rate conversion',()=>{
  for(const format of ['u8','s16','s32','flt','dbl','s16p','dblp'] as const)expect(compileAudioFilterChain('atrim=end=1').negotiatedSampleFormats(format)).toEqual([format]);
  expect(compileAudioFilterChain('aformat=sample_fmts=flt,atrim=start=1,volume=0.5').negotiatedSampleFormats('s16')).toEqual(['flt','flt','flt']);
  for(const other of ['asetnsamples=4','apad=pad_len=1','adelay=1S','asetrate=16000'])for(const description of [`${other},atrim`,`atrim,${other}`])
   expect(()=>compileAudioFilterChain(description),description).toThrow(new AudioFilterError(`atrim with the ${other.split('=')[0]} filter is not implemented`));
  expect(()=>compileAudioFilterChain('atrim=start=1').rateBoundary('s16',8000,16000)).toThrow('atrim with sample rate conversion is not implemented');
  expect(compileAudioFilterChain('atrim=start=1').rateBoundary('s16',8000,8000)).toBeNull();
 });
 it('streams borrowed trimmed frames with their original timestamps',async()=>{
  const chain=compileAudioFilterChain('atrim=start_pts=5:end_sample=12,volume=2:precision=fixed');
  expect(await collect(chain.process(frames(frame(0,4),frame(4,4),frame(8,8)),{maxFrameBytes:64}))).toEqual([[5n,3,10],[8n,4,16]]);
 });
});

describe('clocked output time',()=>{
 const sections=[{samples:1200n,span:512n,firstPacketSamples:224n}];
 it('applies Native output atrim, the encoder recording-time gate, the -ss shift and frame limits',()=>{
  const plan=(seek:bigint|null,duration:bigint|null,frames:bigint|null=null)=>planClockedOutput(sections,1200n,800n,8000,{seek,duration},frames);
  expect(plan(null,null)).toEqual({start:0n,samples:1200n,pts:800n,sections});
  // -t without -ss: the encoder drops the first frame whose timestamp reaches 0.15 s; atrim's own duration starts at the first timestamp.
  expect(plan(null,150000n)).toMatchObject({start:0n,samples:736n,pts:800n});
  expect(plan(null,50000n)).toMatchObject({samples:0n});
  // -ss before the filtered origin keeps everything and shifts; -ss inside it selects sample-exactly.
  expect(plan(50000n,100000n)).toMatchObject({start:0n,samples:400n,pts:400n,sections:[{samples:400n,span:512n,firstPacketSamples:224n}]});
  expect(plan(200000n,null)).toEqual({start:800n,samples:400n,pts:0n,sections:[{samples:400n,span:512n,firstPacketSamples:448n}]});
  expect(plan(150000n,100000n)).toMatchObject({start:400n,samples:800n,pts:0n});
  expect(plan(null,null,2n)).toMatchObject({samples:736n});expect(plan(null,null,0n)).toMatchObject({samples:0n});
  // A sub-sample recording time disables atrim's duration and admits exactly the first frame at timestamp zero.
  expect(planClockedOutput([{samples:100n,span:32n}],100n,0n,8000,{seek:null,duration:50n},null)).toMatchObject({samples:32n});
  expect(planClockedOutput([],0n,null,8000,{seek:null,duration:null},null)).toEqual({start:0n,samples:0n,pts:0n,sections:[]});
  expect(()=>planClockedOutput(sections,1201n,800n,8000,{seek:null,duration:null},null)).toThrow('Invalid clocked output plan');
 });
 it('streams the same stages on actual frame timestamps',async()=>{
  const options={resources:resources(),signal:new AbortController().signal,maxFrameBytes:4096};
  const source=()=>frames(frame(800,224),frame(1024,512),frame(1536,464));
  expect(await collect(selectClockedOutput(source(),{seek:null,duration:null},options))).toEqual([[800n,224,800],[1024n,512,1024],[1536n,464,1536]]);
  expect(await collect(selectClockedOutput(source(),{seek:null,duration:150000n},options))).toEqual([[800n,224,800],[1024n,512,1024]]);
  expect(await collect(selectClockedOutput(source(),{seek:150000n,duration:100000n},options))).toEqual([[0n,336,1200],[336n,464,1536]]);
  await expect(collect(selectClockedOutput(frames(frame(0,4,null)),{seek:null,duration:1n},options))).rejects.toThrow('Output time selection without filtered timestamps is not implemented');
  expect(await collect(selectClockedOutput(frames(frame(0,4,null)),{seek:null,duration:null},options))).toEqual([[null,4,0]]);
 });
});
