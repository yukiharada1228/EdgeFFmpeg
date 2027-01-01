import {expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {AudioFilterError,audioFilterCapabilities,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {chorusPacketSamples,chorusPlan} from '../../packages/avfilter/src/audio/chorus.js';
import type {AudioChorusStep} from '../../packages/avfilter/src/audio/chorus.js';
import {flangerPlan} from '../../packages/avfilter/src/audio/flanger.js';
import type {AudioFlangerStep} from '../../packages/avfilter/src/audio/flanger.js';
import {darwinSin} from '../../packages/avfilter/src/audio/darwin-libm.js';
import {generateWaveTable} from '../../packages/avfilter/src/audio/modulation.js';
import {libmReference} from '../../packages/avfilter/src/audio/biquads-math.js';
const step=<T>(text:string)=>compileAudioFilterChain(text).steps[0] as unknown as T;
const refuse=(text:string,message:string|RegExp)=>{expect(()=>compileAudioFilterChain(text),text).toThrow(AudioFilterError);expect(()=>compileAudioFilterChain(text),text).toThrow(message);};
const view=new DataView(new ArrayBuffer(8));
const fromHex=(hex:string)=>{view.setBigUint64(0,BigInt(`0x${hex}`));return view.getFloat64(0);};
const toHex=(value:number)=>{view.setFloat64(0,value);return view.getBigUint64(0).toString(16).padStart(16,'0');};
const fma=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53),fmaf=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,24),f=Math.fround;
let seed=0x2468ace;const random=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed/2**32;};
const chorusText='chorus=0.7:0.9:55:0.4:0.25:2';
it('parses chorus and flanger: defaults, shorthand, names, constants, expressions and float32 lists',()=>{
 expect(step(chorusText)).toEqual({name:'chorus',inGain:f(0.7),outGain:f(0.9),delays:[f(55)],decays:[f(0.4)],speeds:[f(0.25)],depths:[f(2)]});
 expect(step('chorus=delays=40|60:decays=0.4|0.3:speeds=0.25|0.4:depths=2|2.3')).toMatchObject({inGain:f(0.4),outGain:f(0.4),delays:[40,60],decays:[f(0.4),f(0.3)],depths:[2,f(2.3)]});
 // av_strtok skips empty fields; gains are AV_OPT_TYPE_FLOAT through av_expr; a later key wins.
 expect(step('chorus=in_gain=max/2:out_gain=default:delays=||5|:decays=|.5:speeds=1|:depths=-0|:in_gain=0.25')).toMatchObject({inGain:0.25,outGain:f(0.4),delays:[5],decays:[0.5],speeds:[1],depths:[-0]});
 expect(step('chorus=0.5:0.9:50:-0.4:+0.25:2')).toMatchObject({decays:[f(-0.4)],speeds:[0.25]});
 expect(Object.isFrozen(step(chorusText))).toBe(true);
 const flanger=step<AudioFlangerStep>('flanger');
 expect(flanger).toMatchObject({delay:0,depth:2,regen:0,width:71,speed:0.5,shape:'sin',phase:25,interp:'linear',delayMin:0,delayDepth:0.002,feedbackGain:0,channelPhase:0.25});
 // init(): in_gain = 1 / (1 + 0.71); delay_gain = 0.71 / 1.71 * (1 - |regen|).
 expect(flanger.inGain).toBe(1/(1+0.71));expect(flanger.delayGain).toBe((1-0)*(0.71/(1+0.71)));
 expect(step<AudioFlangerStep>('flanger=regen=-30').delayGain).toBe((1-0.3)*(0.71/1.71));
 expect(step('flanger=1:3:10:80:0.7:t:10:quadratic')).toMatchObject({delay:1,depth:3,regen:10,width:80,speed:0.7,shape:'tri',phase:10,interp:'quadratic',delayMin:0.001,delayDepth:0.003,feedbackGain:0.1});
 for(const [value,shape]of [['s','sin'],['sinusoidal','sin'],['0','sin'],['t','tri'],['triangular','tri'],['1','tri']] as const)expect(step(`flanger=shape=${value}`)).toMatchObject({shape});
 for(const [value,interp]of [['linear','linear'],['0','linear'],['quadratic','quadratic'],['1','quadratic']] as const)expect(step(`flanger=interp=${value}`)).toMatchObject({interp});
 expect(step('flanger=depth=max:speed=1k/100:delay=min+30')).toMatchObject({depth:10,speed:10,delay:30});
});
it('refuses native init failures, range errors and the forms native accepts but this port does not implement',()=>{
 refuse('chorus','chorus: Both delays & decays & speeds & depths must be set.');refuse('chorus=0.5:0.9:50:0.4:0.25','chorus: Both delays & decays & speeds & depths must be set.');
 refuse('chorus=delays=1|2:decays=0.4:speeds=0.25:depths=2','chorus: Number of delays & decays & speeds & depths given must be same.');
 refuse('chorus=delays=:decays=:speeds=:depths=','chorus: At least one delay & decay & speed & depth must be set.');
 refuse('chorus=delays=1|2:decays=0.4:speeds=0.25|0.3:depths=2|2','chorus with unequal numbers of delays, decays, speeds and depths is not implemented (native reads past the shorter lists)');
 refuse('chorus=in_gain=2:delays=5:decays=.4:speeds=.25:depths=2','Value 2 for chorus in_gain is out of range [0 - 1]');refuse('chorus=out_gain=-1:delays=5:decays=.4:speeds=.25:depths=2',/out_gain is out of range/);
 for(const value of ['5ms','1e1','0x10','inf','nan','abc','.','1.0000000596046447753906250'])refuse(`chorus=delays=${value}:decays=.4:speeds=.25:depths=2`,`Unsupported chorus delays value: ${value}`);
 refuse('chorus=delays=5| 6:decays=.4|.4:speeds=.25|.25:depths=2|2','Unsupported chorus delays value:  6');
 refuse('chorus=delays=-5:decays=.4:speeds=.25:depths=2',/chorus delay -5 is not implemented/);refuse('chorus=delays=5:decays=.4:speeds=.25:depths=-1',/chorus depth -1 is not implemented/);
 refuse('chorus=delays=5:decays=.4:speeds=0:depths=2',/chorus speed 0 is not implemented/);refuse('chorus=delays=5:decays=.4:speeds=-1:depths=2',/chorus speed -1 is not implemented/);
 refuse('chorus=enable=1:delays=5:decays=.4:speeds=1:depths=2',"Timeline ('enable' option) is not supported with filter chorus");refuse('chorus=threads=2:delays=5:decays=.4:speeds=1:depths=2','chorus option threads is not implemented');
 refuse('chorus=foo=1','Unsupported chorus option: foo');refuse(`${chorusText}:7`,/No option name near '7' in chorus/);refuse("chorus=delays='5':decays=.4:speeds=1:depths=2",'Quoted or escaped chorus options are not implemented');
 refuse('flanger=enable=1',"Timeline ('enable' option) is not supported with filter flanger");refuse('flanger=speed=11','Value 11 for flanger speed is out of range [0.1 - 10]');
 refuse('flanger=speed=0.05',/speed is out of range/);refuse('flanger=delay=31',/delay is out of range \[0 - 30\]/);refuse('flanger=depth=10.5',/depth is out of range \[0 - 10\]/);
 refuse('flanger=regen=-96',/regen is out of range \[-95 - 95\]/);refuse('flanger=width=101',/width is out of range/);refuse('flanger=phase=-1',/phase is out of range/);
 refuse('flanger=shape=2','Value 2 for flanger shape is out of range [0 - 1]');refuse('flanger=interp=cubic',"Only constants and decimal integers are implemented for flanger interp: 'cubic'");
 refuse('flanger=foo=1','Unsupported flanger option: foo');refuse('flanger=1:2:3:4:5:s:6:linear:9',/No option name near '9' in flanger/);refuse('flanger=delay=0/0',/nan result/);
});
const fixture=JSON.parse(readFileSync(new URL('../fixtures/darwin-libm/sin.json',import.meta.url),'utf8')) as {sin:[string,string][]};
it('reproduces libsystem_m sin() bit for bit on recorded reference-host values, where V8 Math.sin and correct rounding differ',()=>{
 expect(fixture.sin.length).toBeGreaterThan(2000);let math=0,rounded=0;
 for(const [input,result]of fixture.sin){const x=fromHex(input);expect(toHex(darwinSin(x)),input).toBe(result);if(toHex(Math.sin(x))!==result)math++;if(toHex(libmReference('sin',x)[0])!==result)rounded++;}
 // Neither V8's sin nor the correctly rounded value is a substitute for the reference host's.
 expect(fixture.sin.length).toBe(2200);expect(math).toBe(1400);expect(rounded).toBe(1280);
 expect(Object.is(darwinSin(-0),-0)).toBe(true);expect(darwinSin(0)).toBe(0);
 for(const x of [524289,Infinity,Number.NaN,-1e300])expect(()=>darwinSin(x)).toThrow(RangeError);
});
/** ff_generate_wave_table restated from generate_wave_table.c (doubles, an exact fma where the object code fuses), with the given sin. */
function naiveWave(type:'sin'|'tri',size:number,min:number,max:number,phase:number,sin:(x:number)=>number):number[]{
 const offset=fma(phase/Math.PI/2,size,0.5),phaseOffset=offset<=0?0:Math.min(4294967295,Math.floor(offset)),out:number[]=[];
 for(let i=0;i<size;i++){
  const point=Number((BigInt(i)+BigInt(phaseOffset))%(2n**32n))%size;let d:number;
  if(type==='sin')d=(sin(point/size*2*Math.PI)+1)/2;
  else{d=point*2/size;const q=Number((4n*BigInt(point))%(2n**32n)/BigInt(size));d=q===0?d+0.5:q===1||q===2?1.5-d:q===3?d-1.5:d;}
  out.push(fma(d,max-min,min));
 }
 return out;
}
const int32=(d:number)=>{const v=d+(d<0?-0.5:0.5);return v>=2**31-1?2**31-1:v<=-(2**31)?-(2**31):Math.trunc(v);};
/** config_output of af_chorus.c restated in float32 (sample_rate converted to float, divisions by 1000.0 in double). */
function naiveChorusPlan(s:AudioChorusStep,rate:number){
 const r=f(rate);let max=0;
 const tables=s.delays.map((delay,n)=>{
  const samples=Math.trunc(f(f(delay+s.depths[n]!)*r)/1000),depthSamples=Math.trunc(f(s.depths[n]!*r)/1000),length=Math.trunc(f(r/s.speeds[n]!));
  max=Math.max(max,samples);return naiveWave('sin',length,0,depthSamples,0,darwinSin).map(int32);
 });
 return {max,tables};
}
it('plans chorus and flanger as config_output / config_input do, with the reference-host sin',()=>{
 for(const rate of [8000,44100,48000,22050])for(const text of [chorusText,'chorus=0.6:0.9:50|60:0.4|0.32:0.25|0.4:2|1.3','chorus=delays=0:decays=1:speeds=7:depths=0.3','chorus=delays=12.5|3:decays=.5|.5:speeds=3|90:depths=1|0.1']){
  const s=step<AudioChorusStep>(text),plan=chorusPlan(s,rate),naive=naiveChorusPlan(s,rate);
  expect(plan.maxSamples,`${rate}/${text}`).toBe(naive.max);expect(plan.tables.map(table=>Array.from(table)),`${rate}/${text}`).toEqual(naive.tables);
 }
 const plan=chorusPlan(step<AudioChorusStep>(chorusText),44100);
 // (int)((55 + 2) * 44100f / 1000.0) = 2513; length = (int)(44100f / 0.25f) = 176400; depth_samples = 88.
 expect(plan.maxSamples).toBe(2513);expect(plan.tables[0]!.length).toBe(176400);expect(plan.tables[0]!.reduce((a,b)=>Math.max(a,b),0)).toBe(88);expect(plan.tables[0]![0]).toBe(44);
 expect(()=>chorusPlan(step<AudioChorusStep>('chorus=delays=0.01:decays=.4:speeds=.25:depths=0.01'),8000)).toThrow('chorus delay buffer is empty: delays and depths are shorter than one sample');
 expect(()=>chorusPlan(step<AudioChorusStep>('chorus=delays=5:decays=.4:speeds=9000:depths=2'),8000)).toThrow('chorus speed 9000 at 8000 Hz gives an empty modulation table, which native reads out of bounds');
 expect(()=>chorusPlan(step<AudioChorusStep>('chorus=delays=5:decays=.4:speeds=0.0000001:depths=2'),8000)).toThrow(/chorus modulation table of \d+ entries is not implemented/);
 for(const rate of [8000,44100,48000,96000])for(const text of ['flanger','flanger=delay=5:depth=4:speed=2:shape=t','flanger=delay=30:depth=10:speed=0.1','flanger=delay=0.7:depth=0:speed=10','flanger=delay=2.5:depth=1.25:speed=3.3']){
  const s=step<AudioFlangerStep>(text),plan=flangerPlan(s,rate),max=Math.trunc(fma(s.delay/1000+s.depth/1000,rate,2.5)),rint=(x:number)=>{const low=Math.floor(x);return x-low===0.5?(low%2===0?low:low+1):Math.round(x);};
  expect(plan.maxSamples,`${rate}/${text}`).toBe(max);
  expect(Array.from(plan.lfo),`${rate}/${text}`).toEqual(naiveWave(s.shape,Math.trunc(rate/s.speed),rint(s.delay/1000*rate),max-2,3*Math.PI/2,darwinSin).map(f));
 }
 const flanger=flangerPlan(step<AudioFlangerStep>('flanger'),44100);
 // max_samples = (int)(0.002 * 44100 + 2.5) = 90; lfo_length = 88200; phase 3pi/2 starts the sweep at its minimum.
 expect(flanger.maxSamples).toBe(90);expect(flanger.lfo.length).toBe(88200);expect(flanger.lfo[0]).toBe(0);expect(flanger.lfo.reduce((a,b)=>Math.max(a,b),0)).toBe(88);
 expect(()=>flangerPlan(step<AudioFlangerStep>('flanger=speed=10'),9)).toThrow('flanger speed 10 at 9 Hz gives an empty LFO, which native reads out of bounds');
 // The candidate model (any result within the libm error bound) leaves these tiny LFO entries ambiguous; the reproduced sin fixes them.
 let ambiguous=0;generateWaveTable('sin',88200,0,88,4.71238898038469,(_index,values)=>{if(new Set(values.map(f)).size>1)ambiguous++;});expect(ambiguous).toBeGreaterThan(0);
},60000);
const frame=(format:AudioSampleFormat,channels:number,values:readonly number[],pts:bigint,rate:number):AudioFrameData=>{
 const width=format.startsWith('dbl')?8:format.startsWith('s16')?2:4,samples=values.length/channels,data=new Uint8Array(values.length*width),dataView=new DataView(data.buffer),planar=format.endsWith('p');
 values.forEach((value,index)=>{const channel=index%channels,sample=Math.floor(index/channels),at=(planar?channel*samples+sample:index)*width;
  if(format.startsWith('dbl'))dataView.setFloat64(at,value,true);else if(format.startsWith('flt'))dataView.setFloat32(at,value,true);else dataView.setInt16(at,value,true);});
 return {sampleRate:rate,channels,channelLayout:channels===1?'mono':channels===2?'stereo':`${channels} channels`,sampleFormat:format,samples,planes:planar?Array.from({length:channels},(_,c)=>data.subarray(c*samples*width,(c+1)*samples*width)):[data],pts:{value:pts,timeBase:{num:1n,den:BigInt(rate)}}};
};
const values=(output:AudioFrameData):number[]=>{
 const format=output.sampleFormat,width=format.startsWith('dbl')?8:4,planar=format.endsWith('p'),result:number[]=[];
 for(let n=0;n<output.samples;n++)for(let c=0;c<output.channels;c++){const plane=output.planes[planar?c:0]!,planeView=new DataView(plane.buffer,plane.byteOffset,plane.byteLength),at=(planar?n:n*output.channels+c)*width;
  result.push(format.startsWith('dbl')?planeView.getFloat64(at,true):planeView.getFloat32(at,true));}
 return result;
};
async function run(chain:string,format:AudioSampleFormat,channels:number,rate:number,input:readonly number[],splits:readonly number[],output:AudioSampleFormat):Promise<{out:number[];frames:AudioFrameData[]}>{
 const frames:AudioFrameData[]=[];let at=0,pts=0n;
 for(let k=0;at<input.length/channels;k++){const count=Math.min(splits[k%splits.length]!,input.length/channels-at);frames.push(frame(format,channels,input.slice(at*channels,(at+count)*channels),pts,rate));at+=count;pts+=BigInt(count);}
 const result:AudioFrameData[]=[];
 for await(const out of compileAudioFilterChain(chain,{outputSampleFormat:output}).process((async function*(){yield* frames;})(),{maxFrameBytes:1<<24}))result.push(out);
 return {out:result.flatMap(values),frames:result};
}
/** af_chorus.c filter_frame and the request_frame tail restated: channel by channel, fmaf for each voice as af_chorus.o fuses it. */
function naiveChorus(s:AudioChorusStep,rate:number,channels:number,input:readonly number[]):number[]{
 const {max,tables}=naiveChorusPlan(s,rate),count=input.length/channels+max,out=new Array<number>(count*channels);
 const MOD=(a:number,b:number)=>a>=b?a-b:a;
 for(let c=0;c<channels;c++){
  const buf=new Float32Array(max),phase=new Array<number>(tables.length).fill(0);let counter=0;
  for(let i=0;i<count;i++){
   const x=i*channels+c<input.length?input[i*channels+c]!:0;let o=f(x*s.inGain);
   for(let n=0;n<tables.length;n++){o=fmaf(buf[MOD(max+counter-tables[n]![phase[n]!]!,max)]!,s.decays[n]!,o);phase[n]=MOD(phase[n]!+1,tables[n]!.length);}
   out[i*channels+c]=f(o*s.outGain);buf[counter]=x;counter=MOD(counter+1,max);
  }
 }
 return out;
}
/** af_flanger.c filter_frame restated in C order, with an exact fma at each fmadd/fnmadd site of af_flanger.o. */
function naiveFlanger(s:AudioFlangerStep,rate:number,channels:number,input:readonly number[]):number[]{
 const {maxSamples:max,lfo}=flangerPlan(s,rate),length=lfo.length,count=input.length/channels,out=new Array<number>(input.length);
 const buffers=Array.from({length:channels},()=>new Float64Array(max)),last=new Float64Array(channels);let pos=0,lfoPos=0;
 for(let i=0;i<count;i++){
  pos=(pos+max-1)%max;
  for(let chan=0;chan<channels;chan++){
   const channelPhase=Math.trunc(fma(chan*length,s.channelPhase,0.5)),delay=lfo[(lfoPos+channelPhase)%length]!;let intDelay=Math.trunc(delay);const frac=delay-Math.trunc(delay),buf=buffers[chan]!,x=input[i*channels+chan]!;
   buf[pos]=fma(last[chan]!,s.feedbackGain,x);
   const d0=buf[(pos+intDelay++)%max]!;let d1=buf[(pos+intDelay++)%max]!,delayed:number;
   if(s.interp==='linear')delayed=fma(d1-d0,frac,d0);
   else{let d2=buf[(pos+intDelay++)%max]!;d2-=d0;d1-=d0;const a=d2*0.5-d1,b=d1*2-d2*0.5;delayed=fma(fma(a,frac,b),frac,d0);}
   last[chan]=delayed;out[i*channels+chan]=fma(x,s.inGain,delayed*s.delayGain);
  }
  lfoPos=(lfoPos+1)%length;
 }
 return out;
}
it('runs chorus like the restated C loop across odd frame splits, with the max_samples tail in 2048-sample frames',async()=>{
 for(const [text,rate]of [[chorusText,8000],['chorus=0.6:0.9:50|60:0.4|0.32:0.25|0.4:2|1.3',44100],['chorus=1:1:1|7:1|-0.5:9|200:0.3|5',8000],['chorus=0.5:0.7:300:0.8:0.5:4',8000]] as const)for(const channels of [1,2,3]){
  const s=step<AudioChorusStep>(text),input=Array.from({length:3000*channels},()=>f((random()*2-1)*0.9)),expected=naiveChorus(s,rate,channels,input);
  const {out,frames}=await run(text,'flt',channels,rate,input,[1,999,2048,7],'flt'),max=chorusPlan(s,rate).maxSamples;
  expect(out,`${text}/${channels}`).toEqual(expected);
  const tail=frames.slice(frames.findIndex((_,index)=>frames.slice(0,index).reduce((sum,x)=>sum+x.samples,0)>=3000)).map(x=>x.samples);
  expect(tail.reduce((a,b)=>a+b,0)).toBe(max);expect(tail.slice(0,-1).every(samples=>samples===chorusPacketSamples)).toBe(true);
  expect(frames.at(-1)!.pts).toEqual({value:BigInt(3000+max-tail.at(-1)!),timeBase:{num:1n,den:BigInt(rate)}});
  expect(frames.every(x=>x.sampleFormat==='fltp')).toBe(true);
 }
},60000);
it('runs flanger like the restated C loop for both shapes and interpolations, frame for frame in dblp',async()=>{
 for(const [text,rate]of [['flanger',8000],['flanger',44100],['flanger=delay=5:depth=4:regen=-30:width=60:speed=2:shape=t:phase=50:interp=quadratic',8000],['flanger=1:3:95:100:10:s:100:quadratic',48000],['flanger=delay=30:depth=10:regen=-95:width=0:speed=0.1',8000]] as const)for(const channels of [1,2,5]){
  const s=step<AudioFlangerStep>(text),input=Array.from({length:4000*channels},()=>(random()*2-1)*0.9),expected=naiveFlanger(s,rate,channels,input);
  const {out,frames}=await run(text,'dbl',channels,rate,input,[3,1500,1],'dbl');
  expect(out,`${text}/${rate}/${channels}`).toEqual(expected);expect(frames.map(x=>x.samples).slice(0,3)).toEqual([3,1500,1]);expect(frames.every(x=>x.sampleFormat==='dblp')).toBe(true);
  expect(frames[2]!.pts).toEqual({value:1503n,timeBase:{num:1n,den:BigInt(rate)}});
 }
},60000);
it('negotiates fltp / dblp, declares capabilities, counts and reservations, and refuses budgets, unstable input and cancellation',async()=>{
 for(const name of [chorusText,'flanger'])expect(audioFilterCapabilities(compileAudioFilterChain(name).steps[0]!)).toMatchObject({reframes:true,stateless:false,rateConversion:false,changesRate:false,flacInput:false});
 expect(audioFilterCapabilities(compileAudioFilterChain(chorusText).steps[0]!).generatesOutput).toBe(true);expect(audioFilterCapabilities(compileAudioFilterChain('flanger').steps[0]!).generatesOutput).toBe(false);
 for(const input of ['u8','s16','s32','flt','dbl','s16p','fltp','dblp'] as const){
  expect(compileAudioFilterChain(chorusText,{outputSampleFormat:'s16'}).negotiatedSampleFormats(input)).toEqual(['fltp']);
  expect(compileAudioFilterChain('flanger',{outputSampleFormat:'s16'}).negotiatedSampleFormats(input)).toEqual(['dblp']);
 }
 const reserve=(text:string,channels:number)=>[...compileAudioFilterChain(text,{outputSampleFormat:'s16'}).reservations({sampleRate:44100,channels,sampleFormat:'s16'})][0];
 expect(reserve(chorusText,2)).toEqual({frames:1,buffers:[],stateBytes:2513n*2n*4n+176400n*4n+1n*2n*4n});
 expect(reserve('flanger',3)).toEqual({frames:1,buffers:[],stateBytes:88200n*4n+3n*8n+90n*3n*8n});
 const chain=compileAudioFilterChain(chorusText,{outputSampleFormat:'s16'});expect(chain.outputSamples(1000n,8000)).toBe(1000n+BigInt(chorusPlan(step<AudioChorusStep>(chorusText),8000).maxSamples));
 const process=(text:string,frames:AudioFrameData[],maxFrameBytes=1<<22,signal?:AbortSignal)=>(async()=>{let total=0;for await(const output of compileAudioFilterChain(text,{outputSampleFormat:'s16'}).process((async function*(){yield* frames;})(),{maxFrameBytes,...(signal?{signal}:{})}))total+=output.samples;return total;})();
 const a=frame('s16',2,[1,2,3,4],0n,8000),b=frame('s16',1,[1,2],2n,8000);
 for(const name of [chorusText,'flanger'])await expect(process(name,[a,b])).rejects.toThrow(/requires a stable input format/);
 await expect(process('chorus=delays=5:decays=.4:speeds=0.1:depths=2',[a],1<<16)).rejects.toThrow('chorus state exceeds allocation limit');
 await expect(process('flanger=speed=0.1',[a],1<<16)).rejects.toThrow('flanger state exceeds allocation limit');
 const controller=new AbortController();controller.abort();await expect(process('flanger',[a],1<<20,controller.signal)).rejects.toThrow();
 // A configured empty input: chorus still emits its max_samples tail (silence through the delay line), flanger nothing.
 const empty=async(text:string)=>{let emitted=0;for await(const output of compileAudioFilterChain(text,{outputSampleFormat:'s16'}).process((async function*(){})(),{maxFrameBytes:1<<20,inputFormat:{sampleRate:8000,channels:2,channelLayout:'stereo',sampleFormat:'s16',pts:{value:0n,timeBase:{num:1n,den:8000n}}}}))emitted+=output.samples;return emitted;};
 expect(await empty(chorusText)).toBe(chorusPlan(step<AudioChorusStep>(chorusText),8000).maxSamples);expect(await empty('flanger')).toBe(0);
});
