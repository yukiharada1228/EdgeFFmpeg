import {expect,it} from 'vitest';
import {compileExpression,defaultChannelLayout} from '@edge-ffmpeg/avutil';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {darwinSin} from '@edge-ffmpeg/swresample';
import {compileAudioFilterChain,parseAudioSource} from '@edge-ffmpeg/avfilter';
import {aeval,parseAeval} from '../../packages/avfilter/src/audio/aeval.js';
import {AEVAL_UNSET,aevalSampleRate,channelExpressions,parseAevalsrc,splitChannelExpressions} from '../../packages/avfilter/src/audio-source/aevalsrc.js';
import {AudioSourceError} from '../../packages/avfilter/src/audio-source/options.js';
import {expressionIdentifiers,expressionLibm,unportedLibmCall} from '../../packages/avfilter/src/expression-libm.js';
const planar=(frame:AudioFrameData)=>frame.planes.map(plane=>Array.from(new Float64Array(plane.buffer,plane.byteOffset,frame.samples)));
function run(definition:ReturnType<typeof parseAevalsrc>){
 const instance=definition.create(),frames:{samples:number;pts:bigint;values:number[][]}[]=[];
 for(let size=instance.next();size!==null;size=instance.next()){const outputs=Array.from({length:definition.channels},()=>new Float64Array(size!.samples));instance.renderPlanar!(size.samples,size.pts,outputs);frames.push({samples:size.samples,pts:size.pts,values:outputs.map(output=>Array.from(output))});if(frames.length>1000)throw new Error('endless');}
 return frames;
}
it('splits and repeats channel expressions like parse_channel_expressions',()=>{
 expect(splitChannelExpressions('a||b|')).toEqual(['a','b']);expect(splitChannelExpressions('|')).toEqual([]);
 expect(channelExpressions('aevalsrc','1|2',-1,false)).toEqual(['1','2']);
 expect(channelExpressions('aevalsrc','1|2',4,false)).toEqual(['1','2','2','2']);
 expect(()=>channelExpressions('aevalsrc','1|2|3',2,false)).toThrow("Mismatch between the specified number of channel expressions '3' and the number of expected output channels '2'");
 expect(()=>channelExpressions('aevalsrc','',-1,false)).toThrow('Channels expressions list is empty');
 expect(()=>channelExpressions('aevalsrc',AEVAL_UNSET,-1,false)).toThrow(/ENOMEM/);
 expect(()=>channelExpressions('aevalsrc','|',2,false)).toThrow(/NULL expression/);
 expect(()=>channelExpressions('aevalsrc','val(0)',-1,false)).toThrow(/Invalid aevalsrc expression/);
 expect(channelExpressions('aeval','val(0)',-1,true)).toEqual(['val(0)']);
 expect(()=>channelExpressions('aeval','time(0)',-1,true)).toThrow(/time/);
 expect(()=>channelExpressions('aevalsrc','ti me(0)',-1,false)).toThrow(/'time'/);expect(()=>channelExpressions('aevalsrc','0|sin h(n/1000)',-1,false)).toThrow(/'sinh'/);
 expect(()=>channelExpressions('aeval','asin(t)',-1,true)).toThrow(/asin/);
 expect(aevalSampleRate('8000')).toBe(8000);expect(aevalSampleRate('8e3')).toBe(8000);
 for(const text of ['0','44100.5','-1','x','2147483648'])expect(()=>aevalSampleRate(text),text).toThrow(`Invalid sample rate '${text}'`);
 expect(()=>aevalSampleRate('8k')).toThrow(/not implemented/);
});
it('generates aevalsrc frames like a per-sample restatement of activate',()=>{
 // d=0.05 at 8000 Hz is 400 samples: frames of 128, the last clipped; t = n / sample_rate; each channel keeps its own state.
 const definition=parseAevalsrc('exprs=sin(440*2*PI*t)|st(0\\,ld(0)+1)|n+s+nb_out_channels+ch|isnan(nb_in_channels):n=128:s=8000:d=0.05'.replaceAll('\\,',','),'darwin-arm64');
 expect(definition).toMatchObject({name:'aevalsrc',sampleRate:8000,channels:4,channelMask:0x107n,sampleFormat:'dblp',durationSamples:400n});
 const frames=run(definition);expect(frames.map(frame=>[frame.samples,frame.pts])).toEqual([[128,0n],[128,128n],[128,256n],[16,384n]]);
 for(const frame of frames)for(let i=0;i<frame.samples;i++){
  const n=Number(frame.pts)+i,t=n/8000;
  expect(frame.values[0]![i]).toBe(darwinSin(440*2*Math.PI*t));expect(frame.values[1]![i]).toBe(n+1);expect(frame.values[2]![i]).toBe(n+8000+4+0);expect(frame.values[3]![i]).toBe(1);
 }
 // No layout: av_channel_layout_default of the expression count; an endless source has no duration.
 expect(parseAevalsrc('0|0|0','darwin-arm64')).toMatchObject({channels:3,channelMask:defaultChannelLayout(3)!.mask,durationSamples:null});expect(defaultChannelLayout(3)!.mask).toBe(0xbn);
 expect(parseAevalsrc('0:c=5.1','darwin-arm64')).toMatchObject({channels:6,channelMask:0x3fn});
 expect(run(parseAevalsrc('1:d=0.0000001','darwin-arm64'))).toEqual([]);
 expect(()=>parseAevalsrc('0:n=0','darwin-arm64')).toThrow(/nb_samples=0/);
 expect(()=>parseAevalsrc('0:c=bogus','darwin-arm64')).toThrow("Invalid channel layout 'bogus'");
 expect(()=>parseAevalsrc('0:enable=1','darwin-arm64')).toThrow(AudioSourceError);
 expect(parseAudioSource('aevalsrc','0.5:d=0.01','darwin-arm64').name).toBe('aevalsrc');
});
it('parses aeval options with both av_get_token levels, same and explicit layouts, and refusals',()=>{
 expect(parseAeval('aeval=val(0)*0.5')).toEqual({name:'aeval',exprs:'val(0)*0.5',same:false,expressions:['val(0)*0.5']});
 expect(parseAeval('aeval=st(0\\,ld(0)+val(0))').expressions).toEqual(['st(0,ld(0)+val(0))']);
 expect(parseAeval("aeval='val(0)|val(1)':c=stereo").expressions).toEqual(['val(0)','val(1)']);
 expect(parseAeval('aeval=val(0):c=quad').expressions).toEqual(['val(0)','val(0)','val(0)','val(0)']);
 expect(parseAeval('aeval=exprs=val(ch):channel_layout=same')).toEqual({name:'aeval',exprs:'val(ch)',same:true,expressions:null});
 expect(()=>parseAeval('aeval')).toThrow(/ENOMEM/);
 expect(()=>parseAeval('aeval=1|2|3:c=stereo')).toThrow(/Mismatch/);
 expect(()=>parseAeval('aeval=1:foo=2')).toThrow(/Option not found/);
 expect(()=>parseAeval('aeval=1:enable=1')).toThrow(/timeline/);
 expect(()=>parseAeval('aeval=foo(')).toThrow(/Invalid aeval expression/);
 expect(aeval.outputLayout!(parseAeval('aeval=val(0):c=stereo'))).toEqual({channels:2,channelLayout:'2 channels',mask:null});
 expect(aeval.outputLayout!(parseAeval('aeval=val(ch):c=same'))).toBeUndefined();
 expect(()=>aeval.constraint!(parseAeval('aeval=1|2|3:c=same'))!({sampleRate:8000,channels:2,channelLayout:'stereo'})).toThrow(/Mismatch/);
});
it('evaluates aeval per sample with val(), ch, n and t restarting from each frame pts',async()=>{
 const step=parseAeval('aeval=val(1)*ch+n|t|val(7)-val(0)'),input=(pts:bigint,samples:number):AudioFrameData=>{
  const planes=[0,1].map(channel=>new Uint8Array(Float64Array.from({length:samples},(_,i)=>channel*100+Number(pts)+i).buffer));
  return {sampleRate:8000,channels:2,channelLayout:'stereo',sampleFormat:'dblp',samples,planes,pts:{value:pts,timeBase:{num:1n,den:8000n}}};
 };
 async function* frames(){yield input(0n,5);yield input(5n,3);}
 const outputs:AudioFrameData[]=[];
 for await(const frame of aeval.stream!(step,frames(),{maxFrameBytes:1<<16},undefined,()=>'dblp'))outputs.push(frame);
 expect(outputs.map(frame=>[frame.channels,frame.channelLayout,frame.samples])).toEqual([[3,'3 channels',5],[3,'3 channels',3]]);
 let n=0;
 for(const [index,frame]of outputs.entries()){const values=planar(frame),pts=index===0?0:5;for(let i=0;i<frame.samples;i++,n++){const t0=pts*(1/8000);expect(values[0]![i]).toBe(0*(100+pts+i)+n);expect(values[1]![i]).toBe(t0+i*1/8000);expect(values[2]![i]).toBe(100);}}
 async function* negative(){yield input(0n,2);}
 await expect((async()=>{for await(const _ of aeval.stream!(parseAeval('aeval=val(-1)'),negative(),{maxFrameBytes:1<<16},undefined,()=>'dblp'))void _;})()).rejects.toThrow(/negative channel/);
 const chain=compileAudioFilterChain('aeval=val(0)*0.5');expect(chain.steps.map(s=>s.name)).toEqual(['aeval']);
});
it('extends the evaluator with func2 tables and the libsystem_m ports',()=>{
 const calls:string[]=[];
 const compiled=compileExpression('f(1,2)*-g(X,f(3,4))+h(5)',{numericProfile:'darwin-arm64',constants:['X'],functions1:{h:x=>x*10},functions2:{f:(a,b)=>{calls.push(`f${a}${b}`);return a+b;},g:(a,b)=>a*b}});
 expect(compiled([2])).toBe(3*-(2*7)+50);expect(calls).toEqual(['f12','f34']);
 expect(()=>compileExpression('f(1)',{numericProfile:'darwin-arm64',functions2:{f:(a,b)=>a+b}})).toThrow();
 expect(()=>compileExpression('f(1,2,3)',{numericProfile:'darwin-arm64',functions2:{f:(a,b)=>a+b}})).toThrow();
 // Built-in names win over caller tables.
 expect(compileExpression('max(1,2)',{numericProfile:'darwin-arm64',functions2:{max:()=>99}})()).toBe(2);
 const libm=expressionLibm('darwin-arm64')!;expect(expressionLibm('linux-x64')).toBeUndefined();
 expect(compileExpression('sin(1e5)+gauss(0.3)',{numericProfile:'darwin-arm64',libm:{sin:()=>1,exp:()=>2}})()).toBe(1+2/Math.sqrt(2*Math.PI));
 expect(compileExpression('sin(0.7)',{numericProfile:'darwin-arm64',libm})()).toBe(darwinSin(0.7));
 expect(Number.isNaN(compileExpression('sin(1/0)',{numericProfile:'darwin-arm64',libm})())).toBe(true);
 expect(()=>compileExpression('sin(1e30)',{numericProfile:'darwin-arm64',libm})()).toThrow(/beyond the reproduced/);
 expect(unportedLibmCall('1+asin(t)')).toBe('asin');expect(unportedLibmCall('sin h(n/1000)')).toBe('sinh');expect(unportedLibmCall('1+a\tsin (t)')).toBe('asin');expect(unportedLibmCall('sin (t)')).toBeUndefined();
 expect(expressionIdentifiers('ran dom(1)+ ti\nme(0)')).toEqual(['random','time']);expect(unportedLibmCall('sinhx+1')).toBeUndefined();expect(unportedLibmCall('sin(t)')).toBeUndefined();
});
