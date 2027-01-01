import {describe,expect,it} from 'vitest';
import {compileAudioFilterChain,parseAudioReverse,parseAudioLoop,reverseAudio,reverseAudioSamples,audioReverseReservation,loopAudio,audioLoopSamples,audioLoopUnbounded,aloopNegativeEnd,AudioFilterError,AudioTimestampRefusal} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
const INT64_MAX=(1n<<63n)-1n,rate=8000;
/** A mono s16 frame whose samples are start, start+1, ...; pts in 1/rate. */
const mono=(pts:bigint,samples:number,start:number):AudioFrameData=>{const plane=new Uint8Array(samples*2),view=new DataView(plane.buffer);for(let i=0;i<samples;i++)view.setInt16(i*2,start+i,true);return {sampleRate:rate,channels:1,channelLayout:'mono',sampleFormat:'s16',samples,planes:[plane],pts:{value:pts,timeBase:{num:1n,den:BigInt(rate)}}};};
const values=(frame:AudioFrameData)=>{const view=new DataView(frame.planes[0]!.buffer,frame.planes[0]!.byteOffset,frame.planes[0]!.byteLength);return Array.from({length:frame.samples},(_,i)=>view.getInt16(i*2,true));};
async function collect(frames:AsyncIterable<AudioFrameData>){const out:AudioFrameData[]=[];for await(const frame of frames)out.push(frame);return out;}
async function* source(frames:readonly AudioFrameData[]){for(const frame of frames)yield frame;}
/** Frames of the given sizes from sample 0, contiguous unless pts are given. */
const frames=(sizes:readonly number[],pts?:readonly bigint[])=>{let at=0;return sizes.map((size,index)=>{const frame=mono(pts?.[index]??BigInt(at),size,at);at+=size;return frame;});};
describe('areverse',()=>{
 it('parses the no-option filter and refuses timeline, generic and unknown options',()=>{
  expect(parseAudioReverse('areverse')).toEqual({name:'areverse'});expect(parseAudioReverse('areverse=')).toEqual({name:'areverse'});
  for(const text of ['areverse=1','areverse=foo=1','areverse=enable=1','areverse=threads=2',"areverse=\\'x\\'"])expect(()=>parseAudioReverse(text),text).toThrow(AudioFilterError);
 });
 it('reverses whole samples for packed and planar formats of every width (independent index restatement)',()=>{
  for(const format of ['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp'] as const){
   const planar=format.endsWith('p'),width={u8:1,s16:2,s32:4,flt:4,dbl:8}[planar?format.slice(0,-1) as 'u8':format as 'u8'],channels=3,samples=5;
   const planes=Array.from({length:planar?channels:1},(_,p)=>Uint8Array.from({length:samples*width*(planar?1:channels)},(_,i)=>(i*7+p*31)&255));
   const out=reverseAudioSamples({sampleRate:rate,channels,channelLayout:'3.0',sampleFormat:format,samples,planes,pts:null});
   for(const [p,plane]of planes.entries())for(let i=0;i<plane.length;i++){
    const block=planar?width:width*channels,sample=Math.floor(i/block),within=i%block;
    expect(out[p]![(samples-1-sample)*block+within],`${format} ${p} ${i}`).toBe(plane[i]);
   }
  }
 });
 /** Independent restatement of areverse_request_frame: frame k (from 0) of the output is input frame N-1-k with pts[k] minus the
  * sum, over j < k with j < N-1, of pts[j+1] - pts[j] - size[N-1-j]. */
 const naive=(input:readonly AudioFrameData[])=>input.map((_,k)=>{let shift=0n;for(let j=0;j<k&&j<input.length-1;j++)shift+=input[j+1]!.pts!.value-input[j]!.pts!.value-BigInt(input[input.length-1-j]!.samples);return {pts:input[k]!.pts!.value-shift,values:values(input[input.length-1-k]!).reverse()};});
 it('emits frames last first with rebased timestamps for contiguous and gapped input',async()=>{
  for(const input of [[],frames([4]),frames([4,4,4,2]),frames([3,5,1]),frames([4,4,4],[100n,110n,105n]),frames([2,6,3],[-50n,0n,1000n])]){
   const out=await collect(reverseAudio(source(input)));
   expect(out.map(frame=>({pts:frame.pts!.value,values:values(frame)}))).toEqual(naive(input));
  }
  // Contiguous input stays contiguous from the first pts, with the frame sizes reversed.
  expect((await collect(reverseAudio(source(frames([512,512,300]))))).map(frame=>[frame.pts!.value,frame.samples])).toEqual([[0n,300],[300n,512],[812n,512]]);
 });
 it('refuses missing timestamps, other time bases and buffers beyond the state budget',async()=>{
  await expect(collect(reverseAudio(source([{...mono(0n,4,0),pts:null}])))).rejects.toBeInstanceOf(AudioTimestampRefusal);
  await expect(collect(reverseAudio(source([{...mono(0n,4,0),pts:{value:0n,timeBase:{num:1n,den:1000n}}}])))).rejects.toBeInstanceOf(AudioTimestampRefusal);
  await expect(collect(reverseAudio(source(frames([4,4,4])),{maxStateBytes:2*(8+24)}))).rejects.toThrow(`areverse buffering 3 frames exceeds the ${2*(8+24)}-byte state budget`);
  expect((await collect(reverseAudio(source(frames([4,4])),{maxStateBytes:2*(8+24)}))).length).toBe(2);
 });
 it('declares whole-input buffering and a retimed, FLAC-refused chain step',()=>{
  expect(audioReverseReservation(0n)).toEqual({frames:0,buffers:[],stateBytes:0n});
  expect(audioReverseReservation(2500n)).toEqual({frames:0,buffers:[{samples:1024,copies:2},{samples:452,copies:1}],stateBytes:72n});
  const chain=compileAudioFilterChain('areverse');expect([chain.retimes,chain.clocked,chain.retimingStep,chain.unbounded]).toEqual([true,true,'areverse',null]);
  expect(chain.capabilities[0]).toMatchObject({flacInput:false,rateConversion:false,allocatesFrames:true,generatesOutput:false});
  expect(()=>compileAudioFilterChain('areverse,apad=pad_len=4')).toThrow('areverse with the apad filter is not implemented');
  expect([...chain.reservations({sampleRate:rate,channels:1,sampleFormat:'s16'})][0]!.stateBytes).toBe(BigInt(Number.MAX_SAFE_INTEGER));
 });
});
describe('aloop',()=>{
 it('parses aloop_options like loop_options with the INT32_MAX size bound',()=>{
  expect(parseAudioLoop('aloop').settings).toEqual({loop:0,size:0,start:0n,time:INT64_MAX});
  expect(parseAudioLoop('aloop=2:300:10:0.5').settings).toEqual({loop:2,size:300,start:10n,time:500000n});
  expect(parseAudioLoop('aloop=size=2147483647:loop=all').settings).toEqual({loop:-1,size:2147483647,start:0n,time:INT64_MAX});
  for(const text of ['aloop=size=2147483648','aloop=loop=-2','aloop=start=-2','aloop=foo=1','aloop=time=abc','aloop=1:2:3:4:5','aloop=enable=1','aloop=size=1+1','aloop=threads=2'])expect(()=>parseAudioLoop(text),text).toThrow(AudioFilterError);
  expect(audioLoopUnbounded(parseAudioLoop('aloop=loop=-1:size=3').settings)).toBe(true);expect(audioLoopUnbounded(parseAudioLoop('aloop=loop=-1').settings)).toBe(false);
  expect(audioLoopSamples(parseAudioLoop('aloop=loop=2:size=300').settings,1000n)).toBe(1600n);expect(audioLoopSamples(parseAudioLoop('aloop=loop=3:size=5000').settings,1000n)).toBe(4000n);
  expect(compileAudioFilterChain('aloop=loop=-1:size=3').unbounded).toBe('aloop');
  expect(()=>compileAudioFilterChain('aloop=loop=-1:size=3,areverse')).toThrow('areverse after the endless aloop is not implemented');
 });
 /** Independent restatement of f_loop.c for mono sample arrays: the running pts starts at 0; frames before the start pass on it;
  * the first looping frame keeps its pts, drains the samples before the start from the loop buffer, and puts the running pts
  * after the start plus the written samples; frames are truncated to what fits in size; once size is held the loop replays in
  * 1024-sample frames, then the rest of the completing frame follows as one frame; EOF replays a partial buffer. */
 function naive(settings:{loop:number;size:number;start:bigint},input:readonly AudioFrameData[]){
  const out:{pts:bigint;values:number[]}[]=[];const start=Number(settings.start);let loop=settings.loop,size=settings.size,held:number[]=[],rest:number[]=[],ignored=0,pts=0n,holding=0;
  const replay=()=>{while(loop!==0&&size>0&&holding>=size){for(let at=0;at<holding;at+=1024){const chunk=held.slice(at,Math.min(holding,at+1024));out.push({pts,values:chunk});pts+=BigInt(chunk.length);}if(loop>0)loop--;}if(loop===0&&rest.length){out.push({pts,values:rest});pts+=BigInt(rest.length);rest=[];}};
  for(const frame of input){
   const samples=values(frame),n=samples.length;
   if(start>=0&&ignored+n>start&&size>0&&loop!==0){
    const written=Math.min(n,size-holding);
    if(holding===0){const drain=start-ignored;held=samples.slice(drain,written);holding=written-drain;pts=frame.pts!.value+BigInt(drain);}
    else{held.push(...samples.slice(0,written));holding+=written;}
    if(holding===size&&n>written)rest=samples.slice(written);
    pts+=BigInt(written);out.push({pts:frame.pts!.value,values:samples.slice(0,written)});
    replay();
   }else{ignored+=n;out.push({pts,values:samples});pts+=BigInt(n);}
  }
  size=holding;replay();
  return out;
 }
 const inputs=[frames([512,512,512,512,300]),frames([4,4,4]),frames([1024,1024]),frames([700,700,700],[50n,750n,2000n])];
 const settings=[{loop:0,size:0,start:0n},{loop:1,size:64,start:0n},{loop:2,size:1500,start:100n},{loop:2,size:1500,start:700n},{loop:3,size:512,start:512n},{loop:1,size:5000,start:0n},{loop:2,size:3,start:1n},{loop:0,size:500,start:0n},{loop:1,size:100,start:100000n},{loop:2,size:2000,start:1023n}];
 it('matches the independent f_loop.c restatement on finite loops',async()=>{
  for(const setting of settings)for(const input of inputs){
   const out=await collect(loopAudio({...setting,time:INT64_MAX},source(input)));
   expect(out.map(frame=>({pts:frame.pts!.value,values:values(frame)})),JSON.stringify(setting,(_,value)=>typeof value==='bigint'?String(value):value)).toEqual(naive(setting,input));
  }
 });
 it('loops without end lazily and follows the time threshold with start=-1',async()=>{
  const iterator=loopAudio({loop:-1,size:3,start:0n,time:INT64_MAX},source(frames([4,4])))[Symbol.asyncIterator](),seen:[bigint,number][]=[];
  for(let n=0;n<5;n++){const next=await iterator.next();seen.push([next.value!.pts!.value,next.value!.samples]);}
  await iterator.return?.();expect(seen).toEqual([[0n,3],[3n,3],[6n,3],[9n,3],[12n,3]]);
  // time=1 ms at 8000 Hz is pts 8: the third frame loops; start becomes sample_count_out - written (12 - 4 = 8).
  const timed=await collect(loopAudio({loop:1,size:4,start:-1n,time:1000n},source(frames([4,4,4,4]))));
  expect(timed.map(frame=>[frame.pts!.value,values(frame)])).toEqual([[0n,[0,1,2,3]],[4n,[4,5,6,7]],[8n,[8,9,10,11]],[12n,[8,9,10,11]],[16n,[12,13,14,15]]]);
 });
 it('refuses an input that ends while the loop holds a negative sample count, and buffers beyond the state budget',async()=>{
  // start 300 is more than size 100 samples into its 512-sample frame: nb_samples becomes 100 - 300.
  await expect(collect(loopAudio({loop:1,size:100,start:300n,time:INT64_MAX},source(frames([512]))))).rejects.toThrow(aloopNegativeEnd);
  // A following frame fills it up again, as in Native (pinned build: 100@0, 300@512, 100@700, 212@800).
  expect((await collect(loopAudio({loop:1,size:100,start:300n,time:INT64_MAX},source(frames([512,512]))))).map(frame=>frame.samples)).toEqual([100,300,100,212]);
  await expect(collect(loopAudio({loop:1,size:1000,start:0n,time:INT64_MAX},source(frames([512,512])),{maxStateBytes:1024}))).rejects.toThrow('aloop buffering 1000 samples exceeds the 1024-byte state budget');
  await expect(collect(loopAudio({loop:1,size:4,start:0n,time:INT64_MAX},source([{...mono(0n,4,0),pts:null}])))).rejects.toBeInstanceOf(AudioTimestampRefusal);
 });
});
