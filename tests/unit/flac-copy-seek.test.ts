import {expect,it} from 'vitest';import {parseArgv} from '@edge-ffmpeg/cli';import {ResourceContext} from '@edge-ffmpeg/core';import type {FlacDemuxPacket} from '@edge-ffmpeg/containers';import {createFlacPacketTiming} from '../../packages/containers/src/flac/timing.js';
import {compileFlacCopyTiming,timeFlacCopyPackets} from '../../packages/avformat/src/flac-copy-duration.js';
const command=(input:string[]=[],output:string[]=[])=>parseArgv([...input,'-i','/in.flac',...output,'-c:a','copy','/out']);
const scenarios:[string[],string[],bigint[],number][]=[
 [['-ss','0.008'],[],[-64n,128n,320n],3],
 [['-ss','0.008'],['-ss','0'],[128n,320n],3],
 [[],['-ss','0.000001'],[192n,384n],3],
 [['-ss','0.000063','-t','0'],[],[-1n],1],
 [[],['-ss','-0.008','-t','0.01'],[64n],1],
 [['-ss','-0.008'],['-t','0.01'],[64n],1],
 [['-ss','0.008'],['-ss','0.004','-t','0.02'],[96n],2],
 [[],['-ss','0'],[0n,192n,384n],3],
 [['-ss','-0.008'],['-ss','-0.008'],[128n,320n,512n],3],
];
function setup(){const controller=new AbortController(),resources=new ResourceContext({maxResidentBytes:1024,maxBufferBytes:64,maxPendingPackets:4,maxCpuTimeMs:10000},controller.signal);let acquired=0,released=0,closed=0;
 const packet=(dts:bigint):FlacDemuxPacket=>({pts:dts,dts,duration:192n,timeBase:{num:1n,den:8000n},range:{kind:'frame',sourceOffset:0n,bytes:3n,parserDuration:192,codecPts:dts,parserFrameOffset:0n,parserRawIndex:0},chunks:{async *[Symbol.asyncIterator](){acquired++;const lease=resources.allocate(3);let done=false;const release=()=>{if(!done){done=true;released++;lease.release();}};try{yield {offset:0n,data:lease.data,release};}finally{release();}}}});
 async function* source(){try{for(const dts of [0n,192n,384n])yield packet(dts);}finally{closed++;}}
 return {controller,resources,packet,source,get acquired(){return acquired;},get released(){return released;},get closed(){return closed;}};
}
it.each(scenarios)('copies whole packets with Native seek/start/deadline gates %j %j',async(input,output,expected,reads)=>{
 const s=setup(),policy=compileFlacCopyTiming(command(input,output)),actual:bigint[]=[];
 for await(const packet of timeFlacCopyPackets(s.source(),policy,s.controller.signal)){expect(packet.duration).toBe(192n);expect(packet.pts).toBe(packet.dts);actual.push(packet.dts!);for await(const chunk of packet.chunks)try{expect(chunk.data.length).toBe(3);}finally{chunk.release();}}
 expect(actual).toEqual(expected);expect(s.acquired).toBe(reads);expect(s.released).toBe(reads);expect(s.closed).toBe(1);expect(s.resources.allocatedBytes).toBe(0);
});
it('seeds a post-seek timestamp fallback from the selected Native DTS',()=>{const s=setup(),range={...s.packet(0n).range,codecPts:null};const timing=createFlacPacketTiming({initialDts:3840n});expect(timing.push(range)[0]).toMatchObject({dts:3840n,pts:3840n,duration:192n});timing.close();});
it('releases a skipped packet payload even if cancellation arrives with its borrowed chunk',async()=>{
 const s=setup(),reason=Error('cancel skipped payload'),original=s.packet(0n);let closed=0;const packet={...original,chunks:{async *[Symbol.asyncIterator](){const lease=s.resources.allocate(3);try{s.controller.abort(reason);yield {offset:0n,data:lease.data,release:()=>lease.release()};}finally{lease.release();}}}};
 async function* source(){try{yield packet;}finally{closed++;}}
 const iterator=timeFlacCopyPackets(source(),compileFlacCopyTiming(command([],['-ss','0.000001'])),s.controller.signal)[Symbol.asyncIterator]();await expect(iterator.next()).rejects.toBe(reason);expect(closed).toBe(1);expect(s.resources.allocatedBytes).toBe(0);
});
it('snapshots independent signed scopes before a provider can mutate parsed options',()=>{const parsed=command(['-ss','0.001','-t','0.01'],['-ss','-0.002','-t','0.02']),policy=compileFlacCopyTiming(parsed);for(const file of [...parsed.inputs,...parsed.outputs])for(const option of file.options)option.value='999';expect(policy).toEqual({inputSeekUs:1000n,outputSeekUs:-2000n,inputDurationUs:10000n,outputDurationUs:20000n});expect(Object.isFrozen(policy)).toBe(true);});
for(const [flags,expected] of [[['-copyts'],[192n,384n]],[['-copyts','-start_at_zero'],[0n,192n]],[['-copyts','-nocopyts'],[-64n,128n]]] as const)it(`applies original source start to copy clocks and input deadlines ${flags.join(' ')}`,async()=>{
 const s=setup(),parsed=command(['-ss','0.008','-t','0.02']);parsed.global.push(...flags.map(name=>({name,value:null})));const policy=Object.freeze({...compileFlacCopyTiming(parsed),sourceStartUs:24000n});
 async function* packets(){for(const dts of [192n,384n,576n])yield s.packet(dts);}
 const actual:bigint[]=[];for await(const packet of timeFlacCopyPackets(packets(),policy,s.controller.signal)){actual.push(packet.dts!);for await(const chunk of packet.chunks)chunk.release();}expect(actual).toEqual(expected);expect(s.resources.allocatedBytes).toBe(0);
});
