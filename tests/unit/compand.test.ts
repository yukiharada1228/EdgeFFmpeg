import {expect,it} from 'vitest';
import {AudioFilterError,audioFilterCapabilities,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {compand,compandChannels,compandDelaySamples,compandTransfer,compandVolume,parseAudioCompand} from '../../packages/avfilter/src/audio/compand.js';
import {darwinAtan2,darwinExp,darwinExp2,darwinHypot,darwinLog,darwinSinCos} from '../../packages/avfilter/src/audio/darwin-libm.js';
async function* input(...frames:AudioFrameData[]){yield*frames;}
async function collect(frames:AsyncIterable<AudioFrameData>){const result:AudioFrameData[]=[];for await(const value of frames)result.push(value);return result;}
const refuse=(text:string,message:RegExp)=>{expect(()=>compileAudioFilterChain(text),text).toThrow(AudioFilterError);expect(()=>compileAudioFilterChain(text),text).toThrow(message);};
/** The exact BigInt FMA (not the port's fast path) for the fused sites of af_compand.o. */
const fma=(a:number,b:number,c:number)=>Number.isFinite(a)&&Number.isFinite(b)&&Number.isFinite(c)?fusedMultiplyAdd(a,b,c,53):a*b+c;
/** Naive restatement of af_compand.c config_output (segments as structs, the S()/L() macros as index helpers), written from the C source:
 * libm calls go to the recorded-host restatements, and the fmadd/fmsub sites of the reference object code use the exact FMA. */
function naiveTransfer(points:string,curve_dB:number,gain_dB:number) {
  let nb_points=1;for(const c of points)if(c===' '||c==='|')nb_points++;
  const nb_segments=(nb_points+4)*2,segments=Array.from({length:nb_segments},()=>({x:0,y:0,a:0,b:0})),radius=curve_dB*Math.LN10/20.0;
  const tokens=points.split(/[ |]/).filter(Boolean);
  let S=(i:number)=>segments[2*(i+1)]!,num=0;
  for(let i=0;i<nb_points;i++){const [x,y]=tokens[i]!.split('/').map(Number) as [number,number];S(i).x=x;S(i).y=y;if(i&&S(i-1).x>S(i).x)throw new Error('increasing');S(i).y-=S(i).x;num++;}
  if(num===0||S(num-1).x)num++;
  S=(i:number)=>segments[2*i]!;
  S(0).x=fma(curve_dB,-2,S(1).x);S(0).y=S(1).y;num++;
  for(let i=2;i<num;i++){
    const g1=(S(i-1).y-S(i-2).y)*(S(i-0).x-S(i-1).x),g2=(S(i-0).y-S(i-1).y)*(S(i-1).x-S(i-2).x);
    if(Math.abs(g1-g2)!==0)continue;// C truthiness: NaN is true
    num--;for(let j=--i;j<num;j++)Object.assign(S(j),S(j+1));
  }
  for(let i=0;i<nb_segments;i+=2){segments[i]!.y+=gain_dB;segments[i]!.x*=Math.LN10/20;segments[i]!.y*=Math.LN10/20;}
  let i=4;const L=(x:number)=>segments[i-x]!;
  for(;i<nb_segments;i+=2){
    L(4).a=0;L(4).b=(L(2).y-L(4).y)/(L(2).x-L(4).x);
    L(2).a=0;L(2).b=(L(0).y-L(2).y)/(L(0).x-L(2).x);
    let theta=darwinAtan2(L(2).y-L(4).y,L(2).x-L(4).x),len=darwinHypot(L(2).x-L(4).x,L(2).y-L(4).y),r=Math.min(radius,len);
    let [sin,cos]=darwinSinCos(theta);
    L(3).x=fma(-r,cos,L(2).x);L(3).y=fma(-r,sin,L(2).y);
    theta=darwinAtan2(L(0).y-L(2).y,L(0).x-L(2).x);len=darwinHypot(L(0).x-L(2).x,L(0).y-L(2).y);r=Math.min(radius,len/2);[sin,cos]=darwinSinCos(theta);
    const x=fma(r,cos,L(2).x),y=fma(r,sin,L(2).y),cx=(L(3).x+L(2).x+x)/3,cy=(L(3).y+L(2).y+y)/3;
    L(2).x=x;L(2).y=y;
    const in1=cx-L(3).x,out1=cy-L(3).y,in2=L(2).x-L(3).x,out2=L(2).y-L(3).y;
    L(3).a=(out2/in2-out1/in1)/(in2-in1);L(3).b=fma(-L(3).a,in1,out1/in1);
  }
  L(3).x=0;L(3).y=L(2).y;
  return {segments,in_min_lin:darwinExp(segments[1]!.x),out_min_lin:darwinExp(segments[1]!.y)};
}
function naiveVolume(t:ReturnType<typeof naiveTransfer>,in_lin:number):number {
  if(in_lin<t.in_min_lin)return t.out_min_lin;
  let in_log=darwinLog(in_lin),i=1;
  for(;i<t.segments.length;i++)if(in_log<=t.segments[i]!.x)break;
  const cs=t.segments[i-1]!;in_log-=cs.x;
  return darwinExp(fma(in_log,fma(cs.a,in_log,cs.b),cs.y));
}
const same=(a:number,b:number)=>Object.is(a,b)||Number.isNaN(a)&&Number.isNaN(b);
const planar=(channels:readonly number[][],rate:number,pts:bigint):AudioFrameData=>{const samples=channels[0]!.length,data=new Float64Array(samples*channels.length);channels.forEach((plane,c)=>data.set(plane,c*samples));const bytes=new Uint8Array(data.buffer);return {sampleRate:rate,channels:channels.length,channelLayout:channels.length===1?'mono':'stereo',sampleFormat:'dblp',samples,planes:channels.map((_,c)=>bytes.subarray(c*samples*8,(c+1)*samples*8)),pts:{value:pts,timeBase:{num:1n,den:BigInt(rate)}}};};
const planesOf=(frame:AudioFrameData)=>frame.planes.map(plane=>[...new Float64Array(plane.buffer.slice(plane.byteOffset,plane.byteOffset+plane.byteLength))]);
const tone=(samples:number,seed:number)=>Array.from({length:samples},(_,n)=>((Math.floor(n/113)+seed)%4===0?0.002:0.9)*Math.sin(n*0.05*(seed+1))+0.05*Math.sin(n*1.3));
it('parses defaults, positional and named options and keeps list strings for config_output',()=>{
  const step=parseAudioCompand('compand');
  expect(step).toMatchObject({name:'compand',attacks:'0',decays:'0.8',points:'-70/-70|-60/-20|1/0',softKnee:0.01,gain:0,volume:0,delay:0});
  expect(parseAudioCompand('compand=.3|.3:1|1:-90/-60|-60/-40|-40/-30|-20/-20:6:0:-90:0.2')).toMatchObject({attacks:'.3|.3',decays:'1|1',points:'-90/-60|-60/-40|-40/-30|-20/-20',softKnee:6,gain:0,volume:-90,delay:0.2});
  expect(parseAudioCompand('compand=gain=-3:soft-knee=900:volume=-900:delay=20:attacks=0.1 0.2')).toMatchObject({gain:-3,softKnee:900,volume:-900,delay:20,attacks:'0.1 0.2'});
  expect(Object.isFrozen(step)).toBe(true);
});
it('builds the transfer function like config_output for tail-off, colinear joins, gain and soft knees',()=>{
  const cases:readonly (readonly [string,number,number])[]=[['-70/-70|-60/-20|1/0',0.01,0],['-90/-60|-60/-40|-40/-30|-20/-20',6,0],['-80/-80|-12/-12|0/-6',2,3],['-900/-900|-20/-20|0/-10|20/-10',0.01,0],
    ['-40/-40|-30/-30|-20/-20|0/0',0.01,0],['-20/-10',6,-5],['-90/-90|-6/-6|0/-3|10/-3',900,-900],['0/0',0.01,0],['-50/-50|-50/-10|0/0',0.01,900],['-70/-70 -60/-20 1/0',3,1],
    // g1/g2 overflow to NaN (inf*0, inf-inf): C keeps these segments unjoined.
    ['-1e308/-1e308|1e308/-20',0.01,0],['-90/-90|-1/-1|1e308/-1e308',0.01,0],['-1e308/-1e308|-30/-10|-20/-20|1e308/0',0.01,0],['-1e308/5|-1e307/-1e307|0/-3',0.01,0]];
  for(const [points,knee,gain]of cases){
    const ours=compandTransfer(points,knee,gain),naive=naiveTransfer(points,knee,gain);
    expect(ours.x.length,points).toBe(naive.segments.length);
    naive.segments.forEach((segment,index)=>{for(const key of ['x','y','a','b'] as const)expect(same(ours[key][index]!,segment[key]),`${points} ${index}.${key}`).toBe(true);});
    expect(same(ours.inMinLin,naive.in_min_lin)&&same(ours.outMinLin,naive.out_min_lin),points).toBe(true);
    for(let k=0;k<400;k++){const v=10**(-k/40)*1.3;expect(same(compandVolume(ours,v),naiveVolume(naive,v)),`${points} ${v}`).toBe(true);}
  }
  // A colinear middle point is joined away: 4 points become the tail-off, one line and the added 0,0 slot.
  expect(compandTransfer('-40/-40|-30/-30|-20/-20|0/0',0.01,0).x.length).toBe(16);
});
it('derives per-channel attack/decay coefficients, the initial volume and delay_samples',()=>{
  const step=parseAudioCompand('compand=attacks=0.1|0.00001:decays=0.5|0.2:volume=-20:delay=0.05');
  const plan=compandChannels(step,44100,3);
  expect([...plan.attack]).toEqual([1.0-darwinExp(-1.0/(0.1*44100)),1,1]);
  expect([...plan.decay]).toEqual([1.0-darwinExp(-1.0/(0.5*44100)),1.0-darwinExp(-1.0/(0.2*44100)),1.0-darwinExp(-1.0/(0.2*44100))]);
  expect(plan.volume).toBe(darwinExp2(-20/20*3.321928094887362));expect(plan.delaySamples).toBe(2205);
  // More attacks than channels: the rest are ignored (and never parsed).
  expect([...compandChannels(parseAudioCompand('compand=attacks=0.1|junk:decays=0.2|junk'),8000,1).attack]).toEqual([1.0-darwinExp(-1.0/(0.1*8000))]);
  expect(compandDelaySamples({delay:20},2147483647)).toBe(2147483647);expect(compandDelaySamples({delay:0.0001},8000)).toBe(0);
  expect(()=>compandChannels(parseAudioCompand('compand=attacks=0.1|0.2:decays=0.3'),8000,2)).toThrow(/^Number of attacks 2 differs from number of decays 1\.$/);
  expect(()=>compandChannels(parseAudioCompand('compand=attacks=0.1|junk:decays=0.2|0.2'),8000,2)).toThrow(/not implemented/);
  expect(()=>compandChannels(parseAudioCompand('compand=attacks=-1'),8000,1)).toThrow(/Negative compand attack/);
  expect(()=>compandChannels(parseAudioCompand('compand=attacks=|'),8000,2)).toThrow(/Missing compand attack/);
});
it('refuses native errors and unimplemented option forms',()=>{
  refuse('compand=points=-70/-70|-80/-20',/^Transfer function input values must be increasing\.$/);refuse('compand=points=',/^Invalid and\/or missing input\/output value\.$/);refuse('compand=points=-70/-70||',/Invalid and\/or missing/);
  refuse('compand=soft-knee=0',/^Value 0\.000000 for parameter 'soft-knee' out of range \[0\.01 - 900\]$/);refuse('compand=gain=-901',/out of range/);refuse('compand=volume=0.5',/out of range \[-900 - 0\]/);refuse('compand=delay=20.5',/out of range \[0 - 20\]/);
  refuse('compand=foo=1',/^Unsupported compand option: foo$/);refuse('compand=enable=1',/^Timeline \('enable' option\) not supported with filter 'compand'$/);
  for(const points of ['-70/-70abc','0x10/0','inf/0','-70'])refuse(`compand=points=${points}`,/not implemented|Invalid and\/or missing/);
  for(const value of ['1/2','10m','PI'])refuse(`compand=gain=${value}`,/not implemented \(plain decimal numbers only\)/);
});
it('streams compand_nodelay, compand_delay and compand_drain like the restated C loops, with frame sizes and timestamps',async()=>{
  for(const chainText of ['compand=attacks=0.01|0.002:decays=0.1|0.3:points=-80/-80|-30/-10|0/-3:soft-knee=4','compand=attacks=0.001:decays=0.05:delay=0.005','compand=delay=0.3']){
    const step=parseAudioCompand(chainText),rate=8000,t=naiveTransfer(step.points,step.softKnee,step.gain),plan=compandChannels(step,rate,2);
    const sizes=[700,1,1500,64],left=tone(2265,1),right=tone(2265,2),frames:AudioFrameData[]=[];let at=0;
    for(const size of sizes){frames.push(planar([left.slice(at,at+size),right.slice(at,at+size)],rate,BigInt(1000+at)));at+=size;}
    // Restated loops over the whole input: per channel volume follower, delay ring, then drain with the last volume.
    const D=plan.delaySamples,volume=[plan.volume,plan.volume],expected=[[] as number[],[] as number[]];
    const update=(c:number,x:number)=>{const delta=x-volume[c]!;volume[c]=fma(delta,delta>0.0?plan.attack[c]!:plan.decay[c]!,volume[c]!);};
    [left,right].forEach((src,c)=>{
      const dbuf=new Array<number>(Math.max(D,1)).fill(0);let count=0,dindex=0;
      for(const value of src){update(c,Math.abs(value));if(D<=0){expected[c]!.push(value*naiveVolume(t,volume[c]!));continue;}if(count>=D)expected[c]!.push(dbuf[dindex]!*naiveVolume(t,volume[c]!));else count++;dbuf[dindex]=value;dindex=dindex+1>=D?dindex+1-D:dindex+1;}
      if(D>0){const v=naiveVolume(t,volume[c]!);for(let k=0;k<count;k++){expected[c]!.push(dbuf[dindex]!*v);dindex=dindex+1>=D?dindex+1-D:dindex+1;}}
    });
    const output=await collect(compileAudioFilterChain(chainText).process(input(...frames),{maxFrameBytes:1<<22}));
    const got=[output.flatMap(frame=>planesOf(frame)[0]!),output.flatMap(frame=>planesOf(frame)[1]!)];
    expect(got[0]!.length).toBe(2265);
    for(const c of [0,1])got[c]!.forEach((value,index)=>expect(same(value,expected[c]![index]!),`${chainText} ${c} ${index}`).toBe(true));
    // Frames: input frames unchanged without delay; with delay the first delay_samples are held and drained in 2048-sample frames on a continuous clock from the first pts.
    if(D<=0){expect(output.map(frame=>frame.samples)).toEqual(sizes);expect(output.map(frame=>frame.pts!.value)).toEqual([1000n,1700n,1701n,3201n]);}
    else{
      const sizesOut=output.map(frame=>frame.samples);let pts=1000n;
      for(const frame of output){expect(frame.pts!.value).toBe(pts);pts+=BigInt(frame.samples);}
      expect(sizesOut.reduce((a,b)=>a+b,0)).toBe(2265);expect(output.every(frame=>frame.sampleFormat==='dblp')).toBe(true);
      const drain:number[]=[];for(let left=Math.min(D,2265);left>0;left-=2048)drain.push(Math.min(left,2048));
      expect(sizesOut.slice(-drain.length)).toEqual(drain);
    }
  }
});
it('plans delayed packets as a clipped input plus a trailing 2048-sample drain, declares dblp and reserves the ring',()=>{
  const chain=compileAudioFilterChain('compand=delay=0.05');
  expect(chain.planSamples(10000n,44100).stages[0]!.packets).toEqual({selection:{start:2205n,samples:7795n},trailing:{samples:2205n,span:2048n}});
  expect(chain.planSamples(100n,44100).stages[0]!.packets).toEqual({selection:{start:100n,samples:0n},trailing:{samples:100n,span:2048n}});
  expect(compileAudioFilterChain('compand').planSamples(100n,44100).stages[0]!.packets).toBeUndefined();
  expect(audioFilterCapabilities(parseAudioCompand('compand'))).toMatchObject({generatesOutput:false,reframes:true,stateless:false,rateConversion:false,flacInput:false});
  expect(audioFilterCapabilities(parseAudioCompand('compand=delay=0.1'))).toMatchObject({generatesOutput:true});
  expect(compand.formats!(parseAudioCompand('compand'))).toEqual(['dblp']);
  expect(compileAudioFilterChain('compand').negotiatedSampleFormats('s16')).toEqual(['dblp']);
  expect(compand.reserve!(parseAudioCompand('compand=delay=0.05'),{sampleRate:44100,channels:2,sampleFormat:'dblp'})).toEqual({frames:1,buffers:[],stateBytes:2206n*2n*8n});
  for(const example of compand.examples)expect(()=>compileAudioFilterChain(example)).not.toThrow();
});
it('rejects unstable formats, tiny budgets and cancellation explicitly, and emits nothing for an empty input',async()=>{
  const chain=compileAudioFilterChain('compand=delay=0.01'),frame=planar([tone(64,1),tone(64,2)],8000,0n);
  await expect(collect(chain.process(input(frame,planar([tone(64,1)],8000,64n)),{maxFrameBytes:1<<20}))).rejects.toThrow(/stable input format/);
  await expect(collect(compileAudioFilterChain('compand=delay=1').process(input(frame),{maxFrameBytes:4096}))).rejects.toThrow(/allocation limit/);
  const controller=new AbortController();controller.abort();
  await expect(collect(chain.process(input(frame),{maxFrameBytes:1<<20,signal:controller.signal}))).rejects.toThrow();
  expect(await collect(chain.process(input(),{maxFrameBytes:1<<20,inputFormat:{sampleRate:8000,channels:2,channelLayout:'stereo',sampleFormat:'s16',pts:{value:0n,timeBase:{num:1n,den:8000n}}}}))).toEqual([]);
});
