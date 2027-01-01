import {describe,expect,it} from 'vitest';
import {compileAudioFilterComplex,parseAudioGraphFilter,parseAmixWeights,amergeLayout,joinRouting,parseJoinMaps,parseAudioGraphLayout,fmaFloat,fmaDouble,convertAudioGraphFrame,AudioGraphError,AudioGraphOptionError} from '@edge-ffmpeg/avfilter';
import type {AudioGraphFrame,AudioGraphSampleFormat,AudioGraphLayout} from '@edge-ffmpeg/avfilter';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {muxFrameMd5} from '@edge-ffmpeg/containers';
const mono:AudioGraphLayout={channels:1,mask:4n},stereo:AudioGraphLayout={channels:2,mask:3n};
const limits={maxFrameBytes:1<<20,maxResidentBytes:1<<24,maxSteps:1<<20};
/** Deterministic pseudo-random generator (xorshift32). */
function random(seed:number){let state=seed>>>0||1;return ()=>{state^=state<<13;state>>>=0;state^=state>>>17;state^=state<<5;state>>>=0;return state/4294967296;};}
/** A float32 frame source: `lengths` samples split into `span`-sized frames. */
function floatSource(values:Float32Array,channels:number,span:number){
  let position=0;const total=values.length/channels;
  return {async next():Promise<AudioGraphFrame|null>{
    if(position>=total)return null;const samples=Math.min(span,total-position),plane=new Uint8Array(samples*channels*4);
    new Float32Array(plane.buffer).set(values.subarray(position*channels,(position+samples)*channels));
    const frame:AudioGraphFrame={format:'flt',channels,sampleRate:8000,samples,planes:[plane],pts:BigInt(position)};position+=samples;return frame;
  }};
}
async function collect(description:string,sources:{next():Promise<AudioGraphFrame|null>}[],inputs:{format:AudioGraphSampleFormat;layout:AudioGraphLayout}[],outputs:AudioGraphSampleFormat[],options=limits){
  const plan=compileAudioFilterComplex(description).plan(inputs.map(input=>({...input,sampleRate:8000})),outputs.map(format=>({format})));
  const frames:AudioGraphFrame[][]=outputs.map(()=>[]),ends=outputs.map(()=>0);
  await plan.run(sources,(output,frame)=>{if(frame)frames[output]!.push(frame);else ends[output]!++;},options);
  return {plan,frames,ends};
}
describe('option parsing',()=>{
  it('parses amix, amerge, join and asplit options with defaults, positional values, constants and native refusals',()=>{
    expect(parseAudioGraphFilter('amix',null)).toEqual({filter:'amix',inputs:2,duration:'longest',dropoutTransition:2,weights:[1,1],weightSum:2,normalize:true});
    expect(parseAudioGraphFilter('amix','3:first:0.5:1 2:0')).toMatchObject({inputs:3,duration:'first',dropoutTransition:0.5,weights:[1,2,2],weightSum:5,normalize:false});
    expect(parseAudioGraphFilter('amix','duration=1:normalize=off:dropout_transition=0.1')).toMatchObject({duration:'shortest',normalize:false,dropoutTransition:Math.fround(0.1)});
    expect(parseAudioGraphFilter('amerge','inputs=5:layout_mode=legacy')).toEqual({filter:'amerge',inputs:5});
    expect(parseAudioGraphFilter('join','3:5.1:0.0-FL')).toMatchObject({inputs:3,layout:{channels:6,mask:63n},map:'0.0-FL'});
    expect(parseAudioGraphFilter('asplit','7')).toEqual({filter:'asplit',outputs:7});
    for(const [name,text,pattern]of [['amix','inputs=0',/out of range/],['amix','inputs=32768',/out of range/],['amix','duration=3',/out of range/],['amix','dropout_transition=-1',/out of range/],['amix','normalize=2',/boolean/],['amix','bogus=1',/not found/],['amix','enable=1',/timeline/],['amerge','inputs=65',/out of range/],['asplit','0',/out of range/]] as const){
      expect(()=>parseAudioGraphFilter(name,text),text).toThrow(AudioGraphOptionError);expect(()=>parseAudioGraphFilter(name,text),text).toThrow(pattern);
    }
    for(const [name,text,pattern]of [['amix','inputs=1+1',/integer constants/],['amix','dropout_transition=2*3',/decimal/],['amix','weights=1k',/postfix/],['amix','weights=0x10 1',/decimal/],['amerge','layout_mode=normal',/legacy/],['join','channel_layout=FR+FL',/Custom-order/],['join','channel_layout=3C',/Unordered/]] as const)
      expect(()=>parseAudioGraphFilter(name,text),text).toThrow(pattern);
  });
  it('parses amix weights like parse_weights: any one separator, repeating the last weight, float32 sums',()=>{
    expect(parseAmixWeights('1 1',2)).toEqual({weights:[1,1],sum:2});
    expect(parseAmixWeights('0.1',3).weights).toEqual([Math.fround(0.1),Math.fround(0.1),Math.fround(0.1)]);
    expect(parseAmixWeights('2|-3,4',4)).toEqual({weights:[2,-3,4,4],sum:13});
    expect(parseAmixWeights('1 2 3 4',2)).toEqual({weights:[1,2],sum:3});
    expect(parseAmixWeights(' .5  -1e1',2)).toEqual({weights:[0.5,-10],sum:10.5});
    // No number: av_strtod returns 0 without advancing, then one character is skipped.
    expect(parseAmixWeights('a 3',3).weights).toEqual([0,3,3]);
  });
  it('parses channel layouts and join maps, and routes join and amerge channels like the native guessing rules',()=>{
    expect(parseAudioGraphLayout('stereo','x')).toEqual(stereo);
    expect(parseAudioGraphLayout('FL+FR+LFE','x')).toEqual({channels:3,mask:11n});
    expect(parseAudioGraphLayout('3 channels (FL+FR+FC)','x')).toEqual({channels:3,mask:7n});
    expect(parseAudioGraphLayout('0x3f','x')).toEqual({channels:6,mask:63n});
    expect(parseAudioGraphLayout('4c','x')).toEqual({channels:4,mask:263n});
    expect(()=>parseAudioGraphLayout('nonsense','x')).toThrow(/Invalid channel layout/);
    expect(parseJoinMaps('1.0-FC|0.FL-FL',{channels:3,mask:7n},2)).toEqual([{output:2,input:1,index:0,channel:null},{output:0,input:0,index:null,channel:0}]);
    expect(()=>parseJoinMaps('2.0-FL',stereo,2)).toThrow(/invalid input stream/);
    expect(()=>parseJoinMaps('0.0-FC',stereo,2)).toThrow(/invalid output channel/);
    // Guessing: matching channel names first (in input order), then any unused channel.
    expect(joinRouting(stereo,[],[mono,mono])).toEqual([{input:0,index:0},{input:1,index:0}]);
    expect(joinRouting({channels:3,mask:7n},[],[stereo,mono])).toEqual([{input:0,index:0},{input:0,index:1},{input:1,index:0}]);
    expect(joinRouting({channels:2,mask:3n},[],[{channels:2,mask:null},stereo])).toEqual([{input:1,index:0},{input:1,index:1}]);
    expect(()=>joinRouting({channels:3,mask:7n},[],[mono,{channels:1,mask:null}])).toThrow(/could not find input channel/);
    // amerge (legacy): a naive restatement sorts the channel ids of disjoint inputs; overlaps take the default layout in input order.
    const naive=(inputs:bigint[])=>{const ids=inputs.flatMap(mask=>[...Array(64).keys()].filter(id=>mask>>BigInt(id)&1n));const sorted=[...ids].sort((a,b)=>a-b);return new Set(ids).size===ids.length?ids.map(id=>sorted.indexOf(id)):ids.map((_,index)=>index);};
    for(const masks of [[4n,3n],[3n,4n],[63n,3n<<9n],[4n,4n],[3n,3n],[7n,8n,48n],[1n<<62n,1n]])
      expect(amergeLayout(masks.map(mask=>({channels:[...Array(64).keys()].filter(id=>mask>>BigInt(id)&1n).length,mask}))).route,masks.join(',')).toEqual(naive(masks));
    expect(amergeLayout([stereo,stereo]).layout).toEqual({channels:4,mask:263n});
    expect(amergeLayout([{channels:9,mask:null}]).layout).toEqual({channels:9,mask:511n});
    expect(()=>amergeLayout(Array(33).fill(stereo))).toThrow(/too many channels/);
  });
});
describe('arithmetic',()=>{
  it('matches a single-rounding float32 and binary64 multiply-add on random operands and crafted ties',()=>{
    const next=random(7);
    for(let index=0;index<20000;index++){
      const a=Math.fround((next()-0.5)*4),b=Math.fround(next()),c=Math.fround((next()-0.5)*2);
      expect(fmaFloat(a,b,c)).toBe(Math.fround(fusedMultiplyAdd(a,b,c,24)));
      const x=(next()-0.5)*4,y=next(),z=(next()-0.5);
      expect(fmaDouble(x,y,z)).toBe(fusedMultiplyAdd(x,y,z,53));
    }
    // a*b + c exactly halfway between two float32 values after binary64 rounding.
    const tie=Math.fround(1+2**-23);
    expect(fmaFloat(tie,tie,-1)).toBe(Math.fround(fusedMultiplyAdd(tie,tie,-1,24)));
    expect(fmaFloat(Math.fround(1+2**-12),Math.fround(1+2**-12),Math.fround(2**-50))).toBe(Math.fround(fusedMultiplyAdd(Math.fround(1+2**-12),Math.fround(1+2**-12),Math.fround(2**-50),24)));
    expect(fmaDouble(0.1,3,-0.3)).toBe(fusedMultiplyAdd(0.1,3,-0.3,53));
  });
  it('mixes like a naive restatement of output_frame with constant scales and of calculate_scales during a dropout ramp',async()=>{
    const next=random(11),length=900,a=new Float32Array(length),b=new Float32Array(length),c=new Float32Array(length);
    for(let index=0;index<length;index++){a[index]=Math.fround(next()*2-1);b[index]=Math.fround(next()*2-1);c[index]=Math.fround(next()*2-1);}
    const f=Math.fround,weights=[f(0.3),f(-1.7),f(2.5)],sum=f(f(f(0.3)+f(1.7))+f(2.5));
    const {frames}=await collect('amix=inputs=3:weights=0.3 -1.7 2.5',[floatSource(a,1,256),floatSource(b,1,100),floatSource(c,1,333)],[{format:'flt',layout:mono},{format:'flt',layout:mono},{format:'flt',layout:mono}],['flt']);
    const output=new Float32Array(frames[0]!.flatMap(frame=>[...new Float32Array(frame.planes[0]!.slice().buffer)]));
    expect(frames[0]!.map(frame=>frame.samples)).toEqual([256,256,256,132]);
    for(let index=0;index<length;index++){
      let value=0;
      for(const [input,values]of [a,b,c].entries()){const scale=f(f(1/f(sum/Math.abs(weights[input]!)))*(weights[input]!>0?1:-1));value=f(fusedMultiplyAdd(values[index]!,scale,value,24));}
      expect(output[index],String(index)).toBe(value);
    }
    // Dropout ramp: the second input ends after 300 samples; the first input's 100-sample frames set the ramp steps.
    const long=new Float32Array(1000).fill(0.5),short=new Float32Array(300).fill(0.25);
    const ramp=await collect('amix=dropout_transition=0.05',[floatSource(long,1,100),floatSource(short,1,100)],[{format:'flt',layout:mono},{format:'flt',layout:mono}],['flt']);
    let norm=2;const expected:number[]=[];
    for(let chunk=0;chunk<10;chunk++){
      const on=chunk<3;
      if(!on&&norm>1){norm=f(norm-f(f(f(f(2/1)/2)*100)/f(f(0.05)*8000)));norm=norm>1?norm:1;}
      const scale=f(1/norm);for(let sample=0;sample<100;sample++)expected.push(on?f(fusedMultiplyAdd(0.25,scale,f(0.5*scale),24)):f(0.5*scale));
    }
    expect([...new Float32Array(ramp.frames[0]!.flatMap(frame=>[...new Float32Array(frame.planes[0]!.slice().buffer)]))]).toEqual(expected);
    expect(ramp.frames[0]!.map(frame=>frame.pts)).toEqual(Array.from({length:10},(_,index)=>BigInt(index*100)));
  });
  it('converts through 64-bit integer samples with the swresample formulas',()=>{
    const values=[0,0.5,-0.5,1,-1,0.25+2**-40,-(2**-60),0.999999];
    const plane=new Uint8Array(values.length*8);values.forEach((value,index)=>new DataView(plane.buffer).setFloat64(index*8,value,true));
    const frame:AudioGraphFrame={format:'dbl',channels:1,sampleRate:8000,samples:values.length,planes:[plane],pts:0n};
    const wide=convertAudioGraphFrame(frame,'s64p',1<<20),view=new DataView(wide.planes[0]!.buffer,wide.planes[0]!.byteOffset);
    const llrint=(value:number)=>{const scaled=value*2**63;if(scaled>=2**63)return (1n<<63n)-1n;const floor=Math.floor(scaled),frac=scaled-floor;return BigInt(frac<0.5?floor:frac>0.5?floor+1:floor%2?floor+1:floor);};
    values.forEach((value,index)=>expect(view.getBigInt64(index*8,true),String(value)).toBe(llrint(value)));
    const narrow=convertAudioGraphFrame(wide,'s16',1<<20),s16=new Int16Array(narrow.planes[0]!.slice().buffer);
    values.forEach((value,index)=>expect(s16[index]).toBe(Number(llrint(value)>>48n)));
    const back=convertAudioGraphFrame(wide,'flt',1<<20),floats=new Float32Array(back.planes[0]!.slice().buffer);
    values.forEach((value,index)=>expect(floats[index]).toBe(Math.fround(Math.fround(Number(llrint(value)))*2**-63)));
  });
});
describe('graph planning and execution',()=>{
  it('negotiates sample formats like query_formats, reduce, swap and pick',()=>{
    const plan=(description:string,inputs:AudioGraphSampleFormat[],outputs:AudioGraphSampleFormat[],layouts:AudioGraphLayout[]=inputs.map(()=>mono))=>compileAudioFilterComplex(description).plan(inputs.map((format,index)=>({format,sampleRate:8000,layout:layouts[index]!})),outputs.map(format=>({format})));
    expect(plan('amix',['s16','s16'],['s16']).conversions).toEqual([{from:'s16',to:'flt'},{from:'s16',to:'flt'},{from:'flt',to:'s16'}]);
    expect(plan('amix',['s16','s16'],['dbl']).conversions).toEqual([{from:'s16',to:'dbl'},{from:'s16',to:'dbl'}]);
    expect(plan('amix',['flt','dbl'],['s16']).conversions).toEqual([{from:'dbl',to:'flt'},{from:'flt',to:'s16'}]);
    expect(plan('amix',['dbl','flt'],['flt']).conversions).toEqual([{from:'flt',to:'dbl'},{from:'dbl',to:'flt'}]);
    expect(plan('amix',['s32','u8'],['s32']).conversions).toEqual([{from:'s32',to:'flt'},{from:'u8',to:'flt'},{from:'flt',to:'s32'}]);
    expect(plan('amerge',['s16','flt'],['s16']).conversions).toEqual([{from:'flt',to:'s16'}]);
    expect(plan('join',['s16','s16'],['s16']).conversions).toEqual([{from:'s16',to:'s16p'},{from:'s16',to:'s16p'},{from:'s16p',to:'s16'}]);
    expect(plan('join',['dbl','s16'],['s16']).conversions).toEqual([{from:'dbl',to:'s64p'},{from:'s16',to:'s64p'},{from:'s64p',to:'s16'}]);
    expect(plan('join',['flt','dbl'],['flt']).conversions).toEqual([{from:'flt',to:'fltp'},{from:'dbl',to:'fltp'},{from:'fltp',to:'flt'}]);
    expect(plan('asplit[a][b]',['s16'],['s16','flt']).conversions).toEqual([{from:'s16',to:'flt'}]);
    expect(plan('amix',['s16','s16'],['s16']).floatToInteger).toBe(true);
    expect(plan('amerge',['s16','s16'],['s16']).floatToInteger).toBe(false);
    // amerge defers its query until its input layouts are known, so its converter is created in a later round.
    expect(plan('[0][1]amerge[st];[st][2]amix[mix];[mix]asplit[o1][o2]',['s16','s16','s16'],['s16','flt'],[mono,mono,stereo]).filterNames).toEqual(['Parsed_amerge_0','Parsed_amix_1','Parsed_asplit_2','graph_0_in_0','graph_0_in_1','graph_0_in_2','out_0','format_out_0','out_1','format_out_1','auto_aresample_0','auto_aresample_1','auto_aresample_0']);
    expect(plan('amerge',['s16','s16'],['s16'],[stereo,stereo]).outputs[0]).toMatchObject({layout:{channels:4,mask:263n},layoutName:'4.0'});
    expect(plan('join=channel_layout=3.0',['s16','s16'],['flt'],[stereo,mono]).outputs[0]).toMatchObject({format:'flt',layoutName:'3.0'});
  });
  it('refuses unsupported graphs, streams and frames explicitly',async()=>{
    const planOf=(description:string,inputs:{format:AudioGraphSampleFormat;sampleRate:number;layout:AudioGraphLayout}[])=>()=>compileAudioFilterComplex(description).plan(inputs,[{format:'s16'}]);
    expect(()=>compileAudioFilterComplex('volume')).toThrow(/Unsupported filter in audio filter graph: volume/);
    expect(()=>compileAudioFilterComplex('amix,volume')).toThrow(/volume/);
    expect(()=>compileAudioFilterComplex('[0]amix[x];[x]asplit[y][z];[z]amix[w]').plan([{format:'s16',sampleRate:8000,layout:mono},{format:'s16',sampleRate:8000,layout:mono}],[{format:'s16'},{format:'s16'}])).toThrow(AudioGraphError);
    expect(()=>compileAudioFilterComplex('[x]asplit[x][y]').plan([],[{format:'s16'}])).toThrow(/Cyclic/);
    expect(()=>compileAudioFilterComplex('amix=inputs=33')).toThrow(/32 pads/);
    expect(()=>compileAudioFilterComplex('join=map=0.0')).toThrow(/separator/);
    expect(planOf('amix',[{format:'s16',sampleRate:8000,layout:mono},{format:'s16',sampleRate:16000,layout:mono}])).toThrow(/different sample rates/);
    expect(planOf('amix',[{format:'s16',sampleRate:8000,layout:mono},{format:'s16',sampleRate:8000,layout:stereo}])).toThrow(/different channel layouts/);
    expect(planOf('amix',[{format:'s16',sampleRate:8000,layout:{channels:1,mask:null}},{format:'s16',sampleRate:8000,layout:{channels:1,mask:null}}])).toThrow(/unordered/);
    expect(planOf('join=map=0.FR-FL',[{format:'s16',sampleRate:8000,layout:mono},{format:'s16',sampleRate:8000,layout:mono}])).toThrow(/not present/);
    expect(planOf('amix',[{format:'s16',sampleRate:8000,layout:mono}])).toThrow(/expects 2 inputs/);
    const plan=compileAudioFilterComplex('amix').plan([{format:'flt',sampleRate:8000,layout:mono},{format:'flt',sampleRate:8000,layout:mono}],[{format:'flt'}]);
    const values=new Float32Array(4000).fill(0.5);
    await expect(plan.run([floatSource(values,1,100),floatSource(values,1,100)],()=>{},{...limits,maxSteps:10})).rejects.toThrow(/activation budget/);
    await expect(plan.run([floatSource(values,1,1000),floatSource(values,1,1000)],()=>{},{...limits,maxFrameBytes:1000})).rejects.toThrow(/maxFrameBytes/);
    await expect(plan.run([floatSource(values,1,1000),floatSource(values,1,1000)],()=>{},{...limits,maxResidentBytes:2000})).rejects.toThrow(/maxResidentBytes/);
    await expect(plan.run([floatSource(values,2,100),floatSource(values,1,100)],()=>{},limits)).rejects.toThrow(/does not match/);
    await expect(plan.run([floatSource(values,1,100)],()=>{},limits)).rejects.toThrow(/source count/);
    const controller=new AbortController();controller.abort(new Error('stopped'));
    await expect(plan.run([floatSource(values,1,100),floatSource(values,1,100)],()=>{},{...limits,signal:controller.signal})).rejects.toThrow(/stopped/);
    let closed=0;const closing=(source:{next():Promise<AudioGraphFrame|null>})=>({next:()=>source.next(),async close(){closed++;}});
    await expect(plan.run([closing(floatSource(values,1,100)),closing(floatSource(values,1,100))],()=>{throw new Error('sink failed');},limits)).rejects.toThrow(/sink failed/);
    expect(closed).toBe(2);
  });
  it('duplicates every frame on asplit outputs, ends at the shortest amerge/join input and stamps output timestamps',async()=>{
    const a=new Float32Array(500).map((_,index)=>index/500),b=new Float32Array(300*2).map((_,index)=>-index/600);
    const split=await collect('asplit=3[x][y][z]',[floatSource(a,1,128)],[{format:'flt',layout:mono}],['flt','flt','s16']);
    expect(split.frames.map(frames=>frames.map(frame=>frame.samples))).toEqual([[128,128,128,116],[128,128,128,116],[128,128,128,116]]);
    expect(split.frames[0]![1]!.planes[0]).toBe(split.frames[1]![1]!.planes[0]);expect(split.ends).toEqual([1,1,1]);
    const merged=await collect('amerge',[floatSource(a,1,128),floatSource(b,2,128)],[{format:'flt',layout:mono},{format:'flt',layout:stereo}],['flt']);
    expect(merged.frames[0]!.reduce((sum,frame)=>sum+frame.samples,0)).toBe(300);
    const interleaved=new Float32Array(merged.frames[0]![0]!.planes[0]!.slice().buffer);
    // mono (FC) + stereo (FL FR) routes to FL FR FC.
    expect([...interleaved.subarray(0,6)]).toEqual([b[0],b[1],a[0],b[2],b[3],a[1]]);
    const joined=await collect('join',[floatSource(b.subarray(0,400),2,64),floatSource(a,1,100)],[{format:'flt',layout:stereo},{format:'flt',layout:mono}],['flt']);
    expect(joined.frames[0]!.map(frame=>[frame.pts,frame.samples])).toEqual([[0n,64],[64n,64],[128n,64],[192n,8]]);
  });
});
describe('framemd5 writer',()=>{
  it('writes the framehash v2 header and one row per packet',async()=>{
    const chunks:Uint8Array[]=[];let committed=false;
    await muxFrameMd5({async write(bytes){chunks.push(bytes.slice());},async commit(){committed=true;},async abort(){}},{codec:'pcm_s16le',sampleRate:44100,channelLayout:'stereo'},(async function*(){yield {streamIndex:0,data:new Uint8Array(8),pts:0n,dts:0n,duration:2n,timeBase:{num:1n,den:44100n},flags:1};yield {streamIndex:0,data:new Uint8Array([1,2,3,4]),pts:2n,dts:2n,duration:1n,timeBase:{num:1n,den:44100n},flags:1};})(),{maxWriteBytes:7,bitexact:true});
    expect(committed).toBe(true);
    expect(Buffer.concat(chunks).toString()).toBe('#format: frame checksums\n#version: 2\n#hash: MD5\n#tb 0: 1/44100\n#media_type 0: audio\n#codec_id 0: pcm_s16le\n#sample_rate 0: 44100\n#channel_layout_name 0: stereo\n#stream#, dts,        pts, duration,     size, hash\n0,          0,          0,        2,        8, 7dea362b3fac8e00956a4952a3d4f474\n0,          2,          2,        1,        4, 08d6c05a21512a79a1dfeb9d2a8f262f\n');
  });
});
