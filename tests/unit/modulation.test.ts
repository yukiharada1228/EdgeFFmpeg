import {expect,it} from 'vitest';
import {AudioFilterError,audioFilterCapabilities,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {tremoloGains} from '../../packages/avfilter/src/audio/tremolo.js';
import type {AudioTremoloStep} from '../../packages/avfilter/src/audio/tremolo.js';
import {vibratoPlan} from '../../packages/avfilter/src/audio/vibrato.js';
import type {AudioVibratoStep} from '../../packages/avfilter/src/audio/vibrato.js';
import {phaserPlan} from '../../packages/avfilter/src/audio/aphaser.js';
import type {AudioPhaserStep} from '../../packages/avfilter/src/audio/aphaser.js';
import {LibmGuard,generateWaveTable,refuseUncertain,waveTableInteger} from '../../packages/avfilter/src/audio/modulation.js';
import {libmCandidates,libmReference} from '../../packages/avfilter/src/audio/biquads-math.js';
const step=<T>(text:string)=>compileAudioFilterChain(text).steps[0] as unknown as T;
const refuse=(text:string,message:string|RegExp)=>{expect(()=>compileAudioFilterChain(text),text).toThrow(AudioFilterError);expect(()=>compileAudioFilterChain(text),text).toThrow(message);};
/** C99 hexadecimal floating literal. */
const hex=(text:string)=>{const match=/^(-?)0x([01])\.([0-9a-f]+)p([+-]\d+)$/.exec(text)!;return (match[1]?-1:1)*(Number(match[2])+parseInt(match[3]!,16)/16**match[3]!.length)*2**Number(match[4]);};
const fma=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53);
let seed=0x1234567;const random=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed/2**32;};
it('parses defaults, positional shorthand, names, constants and AV_OPT_TYPE_DOUBLE expressions',()=>{
 expect(step('tremolo')).toEqual({name:'tremolo',frequency:5,depth:0.5});expect(step('vibrato')).toEqual({name:'vibrato',frequency:5,depth:0.5});
 expect(step('aphaser')).toEqual({name:'aphaser',inGain:0.4,outGain:0.74,delay:3,decay:0.4,speed:0.5,type:'tri'});
 expect(step('tremolo=2:0.3')).toMatchObject({frequency:2,depth:0.3});expect(step('vibrato=f=1k/100:d=max')).toMatchObject({frequency:10,depth:1});
 expect(step('tremolo=d=min+0.25:f=default*2')).toMatchObject({frequency:10,depth:0.25});expect(step('vibrato=12: d = 0.25 ')).toMatchObject({frequency:12,depth:0.25});
 expect(step('aphaser=0.6:0.66:3:0.6:0.5:t')).toMatchObject({inGain:0.6,outGain:0.66,delay:3,decay:0.6,speed:0.5,type:'tri'});
 for(const [value,type]of [['s','sin'],['sinusoidal','sin'],['0','sin'],['t','tri'],['triangular','tri'],['1','tri']] as const)expect(step(`aphaser=type=${value}`)).toMatchObject({type});
 expect(step('aphaser=out_gain=1e9:delay=5:decay=0.99:speed=2:in_gain=1')).toMatchObject({outGain:1e9,delay:5,decay:0.99,speed:2,inGain:1});
 expect(step('tremolo=f=1:f=3')).toMatchObject({frequency:3});expect(step('tremolo=')).toMatchObject({frequency:5});
 expect(Object.isFrozen(step('aphaser'))).toBe(true);
});
it('refuses native range errors, unknown options and unimplemented forms with explicit messages',()=>{
 refuse('tremolo=f=0','Value 0 for tremolo f is out of range [0.1 - 20000]');refuse('tremolo=f=20001','Value 20001 for tremolo f is out of range [0.1 - 20000]');
 refuse('vibrato=d=1.5','Value 1.5 for vibrato d is out of range [0 - 1]');refuse('vibrato=d=-0.1','Value -0.1 for vibrato d is out of range [0 - 1]');
 refuse('aphaser=decay=1','Value 1 for aphaser decay is out of range [0 - 0.99]');refuse('aphaser=out_gain=2e9','Value 2e9 for aphaser out_gain is out of range [0 - 1000000000]');
 refuse('aphaser=speed=0.05','Value 0.05 for aphaser speed is out of range [0.1 - 2]');refuse('aphaser=delay=6','Value 6 for aphaser delay is out of range [0 - 5]');
 refuse('aphaser=type=2','Value 2 for aphaser type is out of range [0 - 1]');refuse('aphaser=type=x',"Only constants and decimal integers are implemented for aphaser type: 'x'");
 refuse('tremolo=f=0/0',"Invalid tremolo f value '0/0': nan result");refuse('tremolo=f=foo(',/Invalid tremolo f value 'foo\('/);
 refuse('tremolo=x=1','Unsupported tremolo option: x');refuse('vibrato=1:0.5:2',/No option name near '2' in vibrato/);refuse('aphaser=f=1','Unsupported aphaser option: f');
 refuse('tremolo=enable=1','tremolo timeline enable is not implemented');refuse('vibrato=enable=1','vibrato timeline enable is not implemented');
 refuse('aphaser=enable=1',"Timeline ('enable' option) is not supported with filter aphaser");refuse('tremolo=threads=2','tremolo option threads is not implemented');
 refuse("tremolo=f='5'",'Quoted or escaped tremolo options are not implemented');refuse('vibrato=enable=gt(t\\,1)','Quoted or escaped vibrato options are not implemented');
});
/** ff_generate_wave_table restated from the C source, one candidate sin value at a time, with an exact (BigInt) fma. */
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
it('generates wave tables as the restated generate_wave_table.c, with every admissible sin result',()=>{
 for(const [size,min,max,phase]of [[1,0,239,3*Math.PI/2],[7,1,24,Math.PI/2],[160,1,24,Math.PI/2],[9600,0,220,4.71238898038469],[4093,1,40,Math.PI/2]] as const){
  const tri:number[]=[],nearest:number[]=[],sets:(readonly number[])[]=[];
  generateWaveTable('tri',size,min,max,phase,(index,values)=>{expect(values.length).toBe(1);tri[index]=values[0]!;});
  generateWaveTable('sin',size,min,max,phase,(index,values,value)=>{nearest[index]=value;sets[index]=values;expect(values).toContain(value);expect([...values].sort((a,b)=>a-b)).toEqual(values);});
  expect(tri).toEqual(naiveWave('tri',size,min,max,phase,Math.sin));
  // The correctly rounded sin gives the emitted table; every candidate's table entry is admitted.
  expect(nearest).toEqual(naiveWave('sin',size,min,max,phase,x=>libmReference('sin',x)[0]));
  for(const pick of [0,1,2])expect(naiveWave('sin',size,min,max,phase,x=>{const c=libmCandidates('sin',x);return c[Math.min(pick,c.length-1)]!;}).every((value,index)=>sets[index]!.includes(value))).toBe(true);
 }
 // (point * 4) wraps in uint32 for points >= 2^30, as the C expression does.
 const wide:number[]=[];generateWaveTable('tri',1,0,1,0,(index,values)=>{wide[index]=values[0]!;});expect(wide).toEqual([0.5]);
 for(const [value,int]of [[0.5,1],[-0.5,-1],[1.49,1],[-1.49,-1],[2.5,3],[3e9,2147483647],[-3e9,-2147483648],[Number.NaN,0]] as const)expect(waveTableInteger(value)).toBe(int);
});
it('admits the observed darwin-arm64 sin results at the probe worst cases and at the filters own arguments',()=>{
 // tools/libm-probe/modulation-sin.c and libm-error.c worst arguments, tremolo entries 1-4 at 44100 Hz and wave-table points 1-4 of a 9600 table, with libsystem_m's sin.
 const observed=[['0x1.253e698d86937p+1','0x1.80dde9d57868fp-1'],['0x1.5e6551a4e8e4p+2','-0x1.723795f1a8c36p-1'],['0x1.f8f5d7ed22017p+1','-0x1.70802332a2981p-1'],
  ['0x1.924e6501ffbe4p+0','0x1.fffff77c5f313p-1'],['0x1.927d14bfbcaafp+0','0x1.ffffddf17d0d4p-1'],['0x1.92abc47d7997bp+0','0x1.ffffb35f5a6dap-1'],['0x1.92da743b36844p+0','0x1.ffff77c5f8bcep-1'],
  ['0x1.57254c2c98978p-11','0x1.57254a91931b7p-11'],['0x1.57254c2c98978p-10','0x1.572545c082ae3p-10'],['0x1.015bf9217271ap-9','0x1.015bee4b0d8b6p-9'],['0x1.57254c2c98978p-9','0x1.5725327c4161p-9']] as const;
 for(const [x,y]of observed)expect(libmCandidates('sin',hex(x)),x).toContain(hex(y));
 // The tremolo entries above are the filter's own arguments.
 for(let i=1;i<5;i++){let env=5*i/44100;env+=0.25;env-=Math.trunc(env);expect(env*6.283185307179586).toBe(hex(observed[2+i]![0]));}
});
it('plans tremolo, vibrato and aphaser configurations as config_input / config_output do',()=>{
 const tremolo=tremoloGains(step<AudioTremoloStep>('tremolo'),44100);
 expect(tremolo.values.length).toBe(8820);expect(tremolo.values[0]).toBe(fma(1,0.25,0.75));
 expect(tremoloGains(step<AudioTremoloStep>('tremolo=f=3'),8000).values.length).toBe(2667);// lrint(2667.1666...)
 expect(tremoloGains(step<AudioTremoloStep>('tremolo=f=20000'),8000).values.length).toBe(1);expect(tremoloGains(step<AudioTremoloStep>('tremolo=f=16000'),8000).values.length).toBe(1);// lrint(1.0)
 expect(tremoloGains(step<AudioTremoloStep>('tremolo=f=3200'),8000).values.length).toBe(3);expect(tremoloGains(step<AudioTremoloStep>('tremolo=f=4000'),8000).values.length).toBe(2);// lrint(2.5) and lrint(5.5) round to even
 expect(tremoloGains(step<AudioTremoloStep>('tremolo=f=1600'),8000).values.length).toBe(6);
 expect(tremoloGains(step<AudioTremoloStep>('tremolo=d=0'),44100).uncertain).toBe(0);expect(tremolo.uncertain).toBeGreaterThan(0);
 // Each uncertain gain differs from the emitted one and comes from another admissible sin.
 for(const [index,others]of tremolo.alternatives.entries())if(others)for(const other of others)expect(other).not.toBe(tremolo.values[index]);
 const vibrato=vibratoPlan(step<AudioVibratoStep>('vibrato'),48000);
 expect(vibrato.bufferSize).toBe(240);expect(vibrato.offsets.length).toBe(9600);// lrint(240.5) rounds to even
 expect(vibratoPlan(step<AudioVibratoStep>('vibrato'),44100).bufferSize).toBe(221);expect(vibratoPlan(step<AudioVibratoStep>('vibrato'),8000).bufferSize).toBe(40);
 expect(vibratoPlan(step<AudioVibratoStep>('vibrato'),100).bufferSize).toBe(1);
 // Phase 3pi/2 starts the table at its minimum: offset 0, fraction 0.
 expect([vibrato.offsets[0],vibrato.fractions[0]]).toEqual([0,0]);expect(vibratoPlan(step<AudioVibratoStep>('vibrato=d=0'),48000).uncertain).toBe(0);
 const phaser=phaserPlan(step<AudioPhaserStep>('aphaser'),44100);
 expect(phaser.delayLength).toBe(132);expect(phaser.modulation.length).toBe(88200);// (int)(3 * 0.001 * 44100 + 0.5), (int)(44100 / 0.5 + 0.5)
 expect(Array.from(phaser.modulation).every(value=>value>=1&&value<=132)).toBe(true);
 expect(Array.from(phaser.modulation)).toEqual(naiveWave('tri',88200,1,132,Math.PI/2,Math.sin).map(waveTableInteger));
 expect(phaserPlan(step<AudioPhaserStep>('aphaser=delay=0.07'),8000).delayLength).toBe(1);
 expect(()=>phaserPlan(step<AudioPhaserStep>('aphaser=delay=0.05'),8000)).toThrow('aphaser delay is too small');
 expect(()=>phaserPlan(step<AudioPhaserStep>('aphaser=delay=0'),48000)).toThrow('aphaser delay is too small');
 expect(phaserPlan(step<AudioPhaserStep>('aphaser=type=s'),44100).modulation.length).toBe(88200);
});
it('negotiates the native formats, declares its capabilities and state, and refuses uncertain tables unless the output is quantized to u8/s16',()=>{
 for(const name of ['tremolo','vibrato','aphaser'])expect(audioFilterCapabilities(compileAudioFilterChain(name).steps[0]!)).toMatchObject({generatesOutput:false,reframes:true,stateless:false,rateConversion:false,changesRate:false});
 for(const input of ['u8','s16','s32','flt','dbl','s16p','fltp'] as const){
  expect(compileAudioFilterChain('tremolo',{outputSampleFormat:'s16'}).negotiatedSampleFormats(input)).toEqual(['dbl']);
  expect(compileAudioFilterChain('vibrato',{outputSampleFormat:'s16'}).negotiatedSampleFormats(input)).toEqual(['dblp']);
 }
 for(const input of ['s16','s16p','s32','s32p','flt','fltp','dbl','dblp'] as const)expect(compileAudioFilterChain('aphaser',{outputSampleFormat:'s16'}).negotiatedSampleFormats(input)).toEqual([input]);
 expect(compileAudioFilterChain('aphaser',{outputSampleFormat:'s16'}).negotiatedSampleFormats('u8')).toEqual(['s16']);
 const reserve=(text:string,format:AudioSampleFormat,output:AudioSampleFormat|undefined,channels=2)=>[...compileAudioFilterChain(text,output?{outputSampleFormat:output}:{}).reservations({sampleRate:44100,channels,sampleFormat:format})];
 expect(reserve('tremolo','s16','s16')[0]).toMatchObject({frames:1});
 expect(reserve('aphaser','s16','s16',3)[0]).toEqual({frames:1,buffers:[],stateBytes:132n*3n*8n+88200n*4n});
 expect(reserve('vibrato=d=0','s16','dbl')[0]).toEqual({frames:1,buffers:[],stateBytes:8820n*12n+221n*2n*8n});
 const uncertain=/^(tremolo|vibrato) at 44100 Hz depends on the rounding of the platform libm, which is not reproduced, unless its output is only converted to u8 or s16$/;
 for(const output of ['flt','dbl','s32','fltp'] as const)for(const name of ['tremolo','vibrato'])expect(()=>reserve(name,'s16',output)).toThrow(uncertain);
 // Direct API use (no encoder format), later arithmetic and a channel conversion after the chain leave the doubles unquantized.
 expect(()=>reserve('tremolo','s16',undefined)).toThrow(uncertain);expect(()=>reserve('tremolo,volume=0.5','s16','s16')).toThrow(uncertain);expect(()=>reserve('vibrato,aphaser','s16','s16')).toThrow(uncertain);
 expect(()=>[...compileAudioFilterChain('tremolo',{outputSampleFormat:'s16',outputConversion:true}).reservations({sampleRate:44100,channels:2,sampleFormat:'s16'})]).toThrow(uncertain);
 // Conversions and moves keep the path: aformat, asetnsamples, anull, apad.
 for(const chain of ['tremolo,aformat=sample_fmts=flt','vibrato,asetnsamples=n=7,anull,apad=pad_len=3','tremolo,aformat=sample_fmts=s32'])expect(()=>reserve(chain,'s16','s16')).not.toThrow();
 expect(()=>reserve('tremolo,aformat=sample_fmts=s16','s16','flt')).toThrow(uncertain);expect(()=>reserve('vibrato','u8','u8')).not.toThrow();
 expect(()=>refuseUncertain('tremolo',8000,['flt','s16'],3)).not.toThrow();expect(()=>refuseUncertain('tremolo',8000,['s16','flt'],3)).toThrow(/8000 Hz/);expect(()=>refuseUncertain('tremolo',8000,null,0)).not.toThrow();
 // Packed integer layouts native vectorises (8+ channels) are refused when the output can leave the int32 range.
 expect(()=>reserve('aphaser=out_gain=1e6','s16','s16',8)).toThrow("aphaser in packed s16 with 8 channels may exceed the int32 range, where native's vectorised conversion is not reproduced");
 expect(()=>reserve('aphaser=out_gain=1e6','s16','s16',7)).not.toThrow();expect(()=>reserve('aphaser=out_gain=1e6','s16p','s16',8)).not.toThrow();
 expect(()=>reserve('aphaser=in_gain=1:out_gain=0.6:decay=0.4','s32','s32',8)).toThrow(/packed s32 with 8 channels/);expect(()=>reserve('aphaser','s32','s32',8)).not.toThrow();
 expect(()=>reserve('aphaser=delay=0.01','s16','s16')).toThrow('aphaser delay is too small');
});
it('proves converted samples equal along the value path and fails where a libm alternative changes one',()=>{
 const guard=new LibmGuard('tremolo',['s16'],1<<16);
 guard.add(0.25,0.25+2**-54);guard.add(-0.5,-0.5-2**-53);guard.add(1000/32768,1000/32768+1e-15);guard.flush();
 guard.add(0.5/32768,0.5/32768+2**-60);expect(()=>guard.flush()).toThrow('tremolo output depends on the rounding of the platform libm, which is not reproduced');
 const chained=new LibmGuard('vibrato',['flt','s16'],1<<16);chained.add(0.1,0.1+2**-55);chained.flush();
 chained.add(2**-16,2**-16+2**-38);expect(()=>chained.flush()).toThrow(/vibrato output depends/);
 expect(()=>new LibmGuard('x',null,64)).toThrow('x guard requires a value path');
});
const frame=(format:AudioSampleFormat,channels:number,values:readonly number[],pts:bigint,rate=8000):AudioFrameData=>{
 const width=format.startsWith('dbl')?8:format.startsWith('s16')?2:4,samples=values.length/channels,data=new Uint8Array(values.length*width),view=new DataView(data.buffer),planar=format.endsWith('p');
 values.forEach((value,index)=>{const channel=index%channels,sample=Math.floor(index/channels),at=(planar?channel*samples+sample:index)*width;
  if(format.startsWith('dbl'))view.setFloat64(at,value,true);else if(format.startsWith('flt'))view.setFloat32(at,value,true);else if(format.startsWith('s32'))view.setInt32(at,value,true);else view.setInt16(at,value,true);});
 return {sampleRate:rate,channels,channelLayout:channels===1?'mono':channels===2?'stereo':`${channels} channels`,sampleFormat:format,samples,planes:planar?Array.from({length:channels},(_,c)=>data.subarray(c*samples*width,(c+1)*samples*width)):[data],pts:{value:pts,timeBase:{num:1n,den:BigInt(rate)}}};
};
/** Interleaved sample values of a frame in any format. */
const values=(output:AudioFrameData):number[]=>{
 const format=output.sampleFormat,width=format.startsWith('dbl')?8:format.startsWith('s16')?2:4,planar=format.endsWith('p'),result:number[]=[];
 for(let n=0;n<output.samples;n++)for(let c=0;c<output.channels;c++){const plane=output.planes[planar?c:0]!,view=new DataView(plane.buffer,plane.byteOffset,plane.byteLength),at=(planar?n:n*output.channels+c)*width;
  result.push(format.startsWith('dbl')?view.getFloat64(at,true):format.startsWith('flt')?view.getFloat32(at,true):format.startsWith('s32')?view.getInt32(at,true):view.getInt16(at,true));}
 return result;
};
async function run(chain:string,format:AudioSampleFormat,channels:number,input:readonly number[],splits:readonly number[],output:AudioSampleFormat='s16'):Promise<{out:number[];frames:AudioFrameData[]}>{
 const frames:AudioFrameData[]=[];let at=0,pts=0n;
 for(let k=0;at<input.length/channels;k++){const count=Math.min(splits[k%splits.length]!,input.length/channels-at);frames.push(frame(format,channels,input.slice(at*channels,(at+count)*channels),pts));at+=count;pts+=BigInt(count);}
 const result:AudioFrameData[]=[];
 for await(const out of compileAudioFilterChain(chain,{outputSampleFormat:output}).process((async function*(){yield* frames;})(),{maxFrameBytes:1<<24}))result.push(out);
 return {out:result.flatMap(values),frames:result};
}
it('runs tremolo and vibrato like a C-loop restatement across odd frame splits, keeping pts and frame sizes',async()=>{
 const channels=2,count=3000,input=Array.from({length:count*channels},()=>Math.round((random()*2-1)*32767));
 for(const text of ['tremolo','tremolo=f=37:d=0.9','tremolo=f=3200:d=1']){
  const s=step<AudioTremoloStep>(text),gains=tremoloGains(s,8000).values,expected:number[]=[];let index=0;
  for(let n=0;n<count;n++){for(let c=0;c<channels;c++)expected.push(input[n*channels+c]!/32768*gains[index]!);index++;if(index>=gains.length)index=0;}
  const {out,frames}=await run(text,'s16',channels,input,[1,333,1024,7]);
  expect(out).toEqual(expected);expect(frames.map(f=>f.samples).slice(0,4)).toEqual([1,333,1024,7]);expect(frames.every(f=>f.sampleFormat==='dbl')).toBe(true);expect(frames[2]!.pts).toEqual({value:334n,timeBase:{num:1n,den:8000n}});
 }
 for(const text of ['vibrato','vibrato=f=13:d=1','vibrato=f=2000:d=0.3']){
  const s=step<AudioVibratoStep>(text),plan=vibratoPlan(s,8000),size=plan.bufferSize,buffers=[new Float64Array(size),new Float64Array(size)],expected:number[]=[];let w=0,b=0;
  for(let n=0;n<count;n++){
   const integer=plan.offsets[w]!,decimal=plan.fractions[w]!;w++;if(w>=plan.offsets.length)w-=plan.offsets.length;
   let s1=b+integer;if(s1>=size)s1-=size;let s2=s1+1;if(s2>=size)s2-=size;
   for(let c=0;c<channels;c++){const buf=buffers[c]!,x=input[n*channels+c]!/32768;expected.push(fma(decimal,buf[s2]!-buf[s1]!,buf[s1]!));buf[b]=x;}
   b++;if(b>=size)b-=size;
  }
  const {out,frames}=await run(text,'s16',channels,input,[5,1000,2]);
  expect(out).toEqual(expected);expect(frames.every(f=>f.sampleFormat==='dblp')).toBe(true);
 }
});
/** PHASER / PHASER_PLANAR restated from af_aphaser.c with an exact fma and C conversions. */
function naivePhaser(s:AudioPhaserStep,plan:{delayLength:number;modulation:Int32Array},format:AudioSampleFormat,channels:number,input:readonly number[]):number[]{
 const len=plan.delayLength,modLen=plan.modulation.length,buffer=new Float64Array(len*channels),planar=format.endsWith('p'),count=input.length/channels,out=new Array<number>(input.length);
 const store=(v:number)=>{const x=v*s.outGain;if(format.startsWith('dbl'))return x;if(format.startsWith('flt'))return Math.fround(x);const i=Number.isNaN(x)?0:x>=2**31-1?2**31-1:x<=-(2**31)?-(2**31):Math.trunc(x);return format.startsWith('s32')?i:(i<<16)>>16;};
 const MOD=(a:number,b:number)=>a>=b?a-b:a;let delayPos=0,modulationPos=0;
 if(planar){
  let d=0,m=0;
  for(let c=0;c<channels;c++){d=delayPos;m=modulationPos;for(let i=0;i<count;i++){const v=fma(input[i*channels+c]!,s.inGain,buffer[c*len+MOD(d+plan.modulation[m]!,len)]!*s.decay);m=MOD(m+1,modLen);d=MOD(d+1,len);buffer[c*len+d]=v;out[i*channels+c]=store(v);}}
  delayPos=d;modulationPos=m;
 }else for(let i=0;i<count;i++){
  const pos=MOD(delayPos+plan.modulation[modulationPos]!,len)*channels;delayPos=MOD(delayPos+1,len);const npos=delayPos*channels;
  for(let c=0;c<channels;c++){const v=fma(input[i*channels+c]!,s.inGain,buffer[pos+c]!*s.decay);buffer[npos+c]=v;out[i*channels+c]=store(v);}
  modulationPos=MOD(modulationPos+1,modLen);
 }
 return out;
}
it('runs aphaser in every native sample format like the restated macros, including wrapping s16 and saturating s32 outputs',async()=>{
 const count=2500;
 for(const format of ['dbl','dblp','flt','fltp','s32','s32p','s16','s16p'] as const)for(const channels of [1,3])for(const text of ['aphaser','aphaser=type=s:speed=2:delay=0.5','aphaser=out_gain=300:decay=0.9:in_gain=1']){
  const scale=format.startsWith('s16')?32767:format.startsWith('s32')?2147483647:1,input=Array.from({length:count*channels},()=>{const v=(random()*2-1)*scale;return scale===1?Math.fround(v):Math.round(v);});
  const s=step<AudioPhaserStep>(text),plan=phaserPlan(s,8000);
  // Integer inputs arrive exactly; a float input converts to double exactly.
  const expected=naivePhaser(s,plan,format,channels,input),{out,frames}=await run(text,format,channels,input,[700,1,99]);
  expect(frames.every(f=>f.sampleFormat===format),`${format}/${text}`).toBe(true);expect(out,`${format}/${channels}/${text}`).toEqual(expected);
 }
});
it('refuses an unstable stream, oversized tables and cancels between frames',async()=>{
 const process=(chain:string,frames:AudioFrameData[],maxFrameBytes=1<<20,signal?:AbortSignal)=>(async()=>{for await(const output of compileAudioFilterChain(chain,{outputSampleFormat:'s16'}).process((async function*(){yield* frames;})(),{maxFrameBytes,...(signal?{signal}:{})}))expect(output.samples).toBeGreaterThan(0);})();
 const a=frame('s16',2,[1,2,3,4],0n),b=frame('s16',1,[1,2],2n),c=frame('s16',2,[1,2],2n,16000);
 for(const name of ['tremolo','vibrato','aphaser']){
  await expect(process(name,[a,b])).rejects.toThrow(`${name} requires a stable input format`);await expect(process(name,[a,c])).rejects.toThrow(/stable input format|requires a valid/);
 }
 await expect(process('tremolo=f=0.1',[a],1<<16)).rejects.toThrow('tremolo table exceeds allocation limit');
 await expect(process('vibrato=f=0.1',[a],1<<16)).rejects.toThrow('vibrato state exceeds allocation limit');
 await expect(process('aphaser=speed=0.1',[a],1<<16)).rejects.toThrow('aphaser state exceeds allocation limit');
 const controller=new AbortController();controller.abort();await expect(process('aphaser',[a],1<<20,controller.signal)).rejects.toThrow();
 // An empty input emits nothing.
 let emitted=0;for await(const output of compileAudioFilterChain('vibrato',{outputSampleFormat:'s16'}).process((async function*(){})(),{maxFrameBytes:1<<20,inputFormat:{sampleRate:8000,channels:2,channelLayout:'stereo',sampleFormat:'s16',pts:null}}))emitted+=output.samples;expect(emitted).toBe(0);
});
