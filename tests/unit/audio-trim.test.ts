import {expect,it} from 'vitest';
import {trimAudio,planAudioTrim} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
const options={maxFrameBytes:4096};
const frames=async function*(rows:AudioFrameData[]){yield* rows;};
async function collect(rows:AudioFrameData[],selection:Parameters<typeof trimAudio>[1]){const out=[];for await(const frame of trimAudio(frames(rows),selection,options))out.push(frame);return out;}
function frame(format='s16',pts:bigint|null=10n):AudioFrameData {
 const planar=format.endsWith('p'),width=({u8:1,s16:2,s32:4,flt:4,dbl:8} as Record<string,number>)[planar?format.slice(0,-1):format]!;
 return {sampleRate:8000,channels:2,channelLayout:'stereo',sampleFormat:format,samples:8,planes:Array.from({length:planar?2:1},()=>Uint8Array.from({length:8*(planar?1:2)*width},(_,i)=>i)),pts:pts===null?null:{value:pts,timeBase:{num:1n,den:8000n}}};
}
it('slices all packed and planar sample formats as borrowed views and preserves timestamps',async()=>{
 for(const format of ['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp']){
  const input=frame(format),out=await collect([input],{startSample:3n,endSample:7n});expect(out).toHaveLength(1);
  expect(out[0]!.samples).toBe(4);expect(out[0]!.pts!.value).toBe(13n);
  const stride=input.planes[0]!.length/8;for(const [i,plane]of out[0]!.planes.entries()){expect(plane.buffer).toBe(input.planes[i]!.buffer);expect(plane).toEqual(input.planes[i]!.subarray(3*stride,7*stride));}
 }
});
it('retains native greedy constraints, missing timestamps and time-base rounding',async()=>{
 const row=frame();expect((await collect([row],{}))[0]).toBe(row);
 const out=await collect([row],{startSample:6n,startPts:12n,endSample:4n,endPts:17n});expect(out[0]!.samples).toBe(5);expect(out[0]!.pts!.value).toBe(12n);
 const missing=frame('s16',null);expect((await collect([missing],{startPts:2n,endPts:5n}))[0]!.pts).toBeNull();
 const rounded=frame();rounded.pts={value:-1n,timeBase:{num:1n,den:4000n}};expect((await collect([rounded],{startSample:1n}))[0]!.pts!.value).toBe(0n);
 expect(await collect([row],{endSample:0n})).toEqual([]);
 expect((await collect([row],{startSample:-1n,startPts:-(1n<<63n),endPts:-(1n<<63n),start:(1n<<63n)-1n,end:(1n<<63n)-1n}))[0]).toBe(row);
});
it('closes sources at EOF and on cancellation without retaining sample storage',async()=>{
 let reads=0,closed=0;const source=async function*(){try{for(let n=0;n<100;n++){reads++;yield frame('s16',BigInt(n*8));}}finally{closed++;}};
 const out=[];for await(const row of trimAudio(source(),{endSample:3n},options))out.push(row);
 expect(out[0]!.samples).toBe(3);expect(reads).toBe(2);expect(closed).toBe(1);
 const signal=new AbortController();const iterator=trimAudio(source(),{}, {...options,signal:signal.signal})[Symbol.asyncIterator]();await iterator.next();signal.abort(new Error('stop'));await expect(iterator.next()).rejects.toThrow('stop');expect(closed).toBe(2);
});
it('snapshots selection and rejects invalid budgets, overflow and changing frame layouts',async()=>{
 const selection={startSample:2n},stream=trimAudio(frames([frame()]),selection,options);selection.startSample=6n;const out=[];for await(const row of stream)out.push(row);expect(out[0]!.samples).toBe(6);
 expect(()=>trimAudio(frames([]),{startSample:-2n},options)).toThrow('selection');expect(()=>trimAudio(frames([]),{}, {maxFrameBytes:0})).toThrow('budget');
 await expect(collect([frame()],{duration:-1n})).rejects.toThrow('selection');
 await expect(collect([frame('s16',(1n<<63n)-1n)],{})).rejects.toThrow('signed64');
 await expect(collect([frame(),frame('s16p')],{})).rejects.toThrow('Changing');
 const invalid=frame();invalid.planes[0]=new Uint8Array(3);await expect(collect([invalid],{})).rejects.toThrow('frame');
});

it('plans contiguous known and missing clocks with greedy starts and ends',async()=>{
 const selection={startSample:6n,startPts:12n,endSample:4n,endPts:17n};
 expect(planAudioTrim(selection,8n,8000,10n)).toEqual({start:2n,samples:5n,origin:12n});
 expect(planAudioTrim({startSample:3n,endSample:7n},8n,8000,null)).toEqual({start:3n,samples:4n,origin:null});
 expect(planAudioTrim({startSample:100n},8n,8000,10n)).toEqual({start:8n,samples:0n,origin:null});
 expect(planAudioTrim({duration:1n},8n,8000,10n).samples).toBe(8n);
 expect(planAudioTrim({},0n,8000,10n)).toEqual({start:0n,samples:0n,origin:null});
 const missing=frame('s16',null),selected={startPts:2n,endPts:5n};const result=await collect([missing],selected);expect(planAudioTrim(selected,8n,8000,null).samples).toBe(BigInt(result[0]!.samples));
 expect(Object.isFrozen(planAudioTrim({},8n,8000,0n))).toBe(true);
 expect(()=>planAudioTrim({},-1n,8000,0n)).toThrow('clock');expect(()=>planAudioTrim({},1n,0,0n)).toThrow('rate');
});
