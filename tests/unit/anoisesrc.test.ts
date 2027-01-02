import {expect,it} from 'vitest';
import {createHash} from 'node:crypto';
import {AudioFilterError,LaggedFibonacci,NoiseGenerator,anoisesrcFrames,anoisesrcTotalSamples,parseAnoisesrc} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {lavfiNoiseSource} from '../../packages/avformat/src/lavfi-noise-source.js';
async function collect(frames:AsyncIterable<AudioFrameData>){const result:AudioFrameData[]=[];for await(const value of frames)result.push(value);return result;}
const FMA=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53);
/** av_lfg_init + av_lfg_get restated with node:crypto MD5 (an independent digest implementation). */
function referenceLfg(seed:number):()=>number{
  const state=new Uint32Array(64);let index=0,tmp=Buffer.alloc(16);
  for(let i=8;i<64;i+=4){tmp.writeUInt32LE(seed>>>0,0);tmp[4]=i;tmp=createHash('md5').update(tmp).digest();for(let k=0;k<4;k++)state[i+k]=tmp.readUInt32LE(k*4);}
  return ()=>{const a=(state[(index-24)&63]!+state[(index-55)&63]!)>>>0;state[index&63]=a;index=(index+1)>>>0;return a;};
}
/** asrc_anoisesrc.c activate + colour filters restated from the C source, with the reference's contractions as exact multiply-adds. */
function reference(color:number,amplitude:number,density:number,seed:number,count:number):Float64Array{
  const lfg=referenceLfg(seed),buf=new Float64Array(7),dst=new Float64Array(count);
  if(color===5){buf[0]=amplitude*density;buf[1]=amplitude;}
  for(let i=0;i<count;i++){
    const white=amplitude*((2*(lfg()/0xffffffff))-1);
    switch(color){
      case 1:{buf[0]=FMA(0.99886,buf[0]!,white*0.0555179);buf[1]=FMA(0.99332,buf[1]!,white*0.0750759);buf[2]=FMA(0.96900,buf[2]!,white*0.1538520);buf[3]=FMA(0.86650,buf[3]!,white*0.3104856);buf[4]=FMA(0.55000,buf[4]!,white*0.5329522);buf[5]=FMA(-0.7616,buf[5]!,-(white*0.0168980));
        const pink=FMA(white,0.5362,buf[0]!+buf[1]!+buf[2]!+buf[3]!+buf[4]!+buf[5]!+buf[6]!);buf[6]=white*0.115926;dst[i]=pink*0.11;break;}
      case 3:{buf[0]=FMA(0.0555179,white,-(0.99886*buf[0]!));buf[1]=FMA(0.0750759,white,-(0.99332*buf[1]!));buf[2]=FMA(0.1538520,white,-(0.96900*buf[2]!));buf[3]=FMA(0.3104856,white,-(0.86650*buf[3]!));buf[4]=FMA(0.5329522,white,-(0.55000*buf[4]!));buf[5]=FMA(-0.016898,white,0.76160*buf[5]!);
        const blue=FMA(white,0.5362,buf[0]!+buf[1]!+buf[2]!+buf[3]!+buf[4]!+buf[5]!+buf[6]!);buf[6]=white*0.115926;dst[i]=blue*0.11;break;}
      case 2:{const brown=FMA(0.02,white,buf[0]!)/1.02;buf[0]=brown;dst[i]=brown*3.5;break;}
      // ((0.02 * white) - buf[0]) / 1.02: built with -fno-signed-zeros, clang negates numerator and denominator, which only differs
      // for a zero numerator (silence: amplitude 0), where the quotient is -0.
      case 4:{const violet=FMA(white,-0.02,buf[0]!)/-1.02;buf[0]=violet;dst[i]=violet*3.5;break;}
      case 5:dst[i]=((white>0?1:0)-(white<0?1:0))*buf[1]!*(Math.abs(white)<buf[0]!?1:0);break;
      default:dst[i]=white;
    }
  }
  return dst;
}
it('parses every option, alias, colour name and duration form with native defaults, and refuses invalid options',()=>{
  expect(parseAnoisesrc('anoisesrc')).toEqual({name:'anoisesrc',sampleRate:48000,amplitude:1,duration:0n,color:0,seed:-1,samples:1024,density:0.05});
  expect(parseAnoisesrc('anoisesrc=r=44100:a=0.5:d=1.5:c=pink:s=7:n=256:density=0.2')).toEqual({name:'anoisesrc',sampleRate:44100,amplitude:0.5,duration:1500000n,color:1,seed:7,samples:256,density:0.2});
  expect(parseAnoisesrc('anoisesrc=sample_rate=8000:amplitude=0.1:duration=250ms:colour=velvet:seed=4294967295:nb_samples=1')).toMatchObject({sampleRate:8000,duration:250000n,color:5,seed:4294967295,samples:1});
  expect(parseAnoisesrc('anoisesrc=8000:0.5:0.3:blue:10:100:0.5')).toEqual({name:'anoisesrc',sampleRate:8000,amplitude:0.5,duration:300000n,color:3,seed:10,samples:100,density:0.5});
  for(const [index,name]of ['white','pink','brown','blue','violet','velvet'].entries())expect(parseAnoisesrc(`anoisesrc=color=${name}`).color).toBe(index);
  expect(parseAnoisesrc('anoisesrc=d=00\\:01.5').duration).toBe(1500000n);expect(parseAnoisesrc('anoisesrc=d=123456us').duration).toBe(123456n);expect(parseAnoisesrc('anoisesrc=n=1024*2').samples).toBe(2048);
  const refused:[string,string][]=[
    ['anoisesrc=r=14','Value 14 for anoisesrc option r out of range [15 - 2147483647]'],['anoisesrc=a=-0.5','Value -0.5 for anoisesrc option a out of range [0 - 1]'],
    ['anoisesrc=c=6','Value 6 for anoisesrc option c out of range [0 - 5]'],['anoisesrc=s=-2','Value -2 for anoisesrc option s out of range [-1 - 4294967295]'],
    ['anoisesrc=d=-1','Value -1 for anoisesrc option d out of range [0 - 9223372036854775807]'],['anoisesrc=d=abc','Unable to parse anoisesrc option d value abc as a duration'],
    ['anoisesrc=density=2','Value 2 for anoisesrc option density out of range [0 - 1]'],['anoisesrc=q=1','Unsupported anoisesrc option: q'],['anoisesrc=enable=1','anoisesrc option enable is not implemented'],
    ['anoisesrc=1:1:1:1:1:1:1:1','No anoisesrc option name near 1'],['sine','Unsupported audio source: sine']];
  for(const [text,message]of refused){expect(()=>parseAnoisesrc(text),text).toThrow(AudioFilterError);expect(()=>parseAnoisesrc(text),text).toThrow(message);}
});
it('seeds the lagged Fibonacci generator through MD5 exactly as av_lfg_init does',()=>{
  for(const seed of [0,1,2,42,123456789,2147483648,4294967295]){const ours=new LaggedFibonacci(seed),theirs=referenceLfg(seed);for(let i=0;i<5000;i++)expect(ours.next(),`${seed} ${i}`).toBe(theirs());}
  expect(()=>new LaggedFibonacci(-1)).toThrow('Invalid lfg seed');expect(()=>new LaggedFibonacci(4294967296)).toThrow('Invalid lfg seed');
  // The first 7 outputs read the zeroed state[0..7] or only MD5 words: state[(0-24)&63] + state[(0-55)&63] = state[40] + state[9].
  const lfg=new LaggedFibonacci(1),check=referenceLfg(1);expect(lfg.next()).toBe(check());
});
it('generates every colour like the restated C source, frames of nb_samples with the duration rounded to the nearest sample',async()=>{
  let compared=0;
  for(let color=0;color<=5;color++)for(const [amplitude,density,seed]of [[1,0.05,1],[0.3,0.5,4294967295],[0,0.05,0],[0.77,1,99]] as const){
    const step=parseAnoisesrc(`anoisesrc=d=0.1:r=8000:c=${color}:a=${amplitude}:density=${density}:s=${seed}:n=300`),expected=reference(color,amplitude,density,seed,800);
    const output=await collect(anoisesrcFrames(step,{maxFrameBytes:1<<16}));
    expect(output.map(frame=>frame.samples)).toEqual([300,300,200]);expect(output.map(frame=>frame.pts?.value)).toEqual([0n,300n,600n]);
    expect(output.every(frame=>frame.sampleFormat==='dbl'&&frame.channels===1&&frame.channelLayout==='mono'&&frame.sampleRate===8000)).toBe(true);
    const actual=Float64Array.from(output.flatMap(frame=>Array.from(new Float64Array(frame.planes[0]!.slice().buffer))));
    expect(actual.every((value,index)=>Object.is(value,expected[index])),`${color} ${amplitude} ${seed}`).toBe(true);compared++;
  }
  expect(compared).toBe(24);
  // av_rescale(duration, rate, AV_TIME_BASE) rounds halves away from zero; 0 is infinite.
  expect(anoisesrcTotalSamples({duration:62500n,sampleRate:8})).toBe(1n);expect(anoisesrcTotalSamples({duration:62499n,sampleRate:8})).toBe(0n);expect(anoisesrcTotalSamples({duration:0n,sampleRate:8})).toBeNull();
  expect(await collect(anoisesrcFrames(parseAnoisesrc('anoisesrc=d=0.00001:s=1'),{maxFrameBytes:1<<16}))).toEqual([]);
  // Infinite sources run until the consumer stops; seed=-1 draws a random seed (or the one supplied).
  const infinite=anoisesrcFrames(parseAnoisesrc('anoisesrc=n=10'),{maxFrameBytes:1<<16,seed:5});let taken=0;
  for await(const frame of infinite){expect(frame.samples).toBe(10);if(++taken===50)break;}
  const generator=new NoiseGenerator(parseAnoisesrc('anoisesrc=s=5:n=10'),5),data=new Float64Array(10);generator.fill(data);expect(generator.nextSamples).toBe(10);
  await expect(collect(anoisesrcFrames(parseAnoisesrc('anoisesrc=n=4096:d=1'),{maxFrameBytes:32767}))).rejects.toThrow('anoisesrc frame exceeds allocation limit');
  const controller=new AbortController();controller.abort();
  await expect(collect(anoisesrcFrames(parseAnoisesrc('anoisesrc=d=1:s=1'),{maxFrameBytes:1<<16,signal:controller.signal}))).rejects.toThrow();
});
it('serves a lavfi anoisesrc input as a virtual raw f64le source with random-access reads, and refuses what it cannot bound',async()=>{
  const command=(input:string,options:{name:string;value:string|null}[]=[])=>({global:[],inputs:[{url:input,options:[...options,{name:'-f',value:'lavfi'}]}],outputs:[{url:'/out.raw',options:[]}]});
  const source=lavfiNoiseSource(command('anoisesrc=d=0.1:r=8000:s=3:c=pink:n=250'))!;
  expect(source.packetSpan).toBe(250n);expect(source.handle.size).toBe(800n*8n);
  expect(source.command.inputs[0]!.options).toEqual([{name:'-f',value:'f64le'},{name:'-ar',value:'8000'},{name:'-ac',value:'1'}]);
  const expected=new Uint8Array(reference(1,1,0.05,3,800).buffer);
  expect(await source.handle.readAt(0n,6400)).toEqual(expected);expect(await source.handle.readAt(13n,101)).toEqual(expected.slice(13,114));
  expect(await source.handle.readAt(3000n,5000)).toEqual(expected.slice(3000));expect(await source.handle.readAt(8n,8)).toEqual(expected.slice(8,16));expect(await source.handle.readAt(6400n,8)).toEqual(new Uint8Array(0));
  const bounded=lavfiNoiseSource(command('anoisesrc=s=1:r=1000:n=100',[{name:'-t',value:'0.25'}]))!;expect(bounded.handle.size).toBe((250n+100n)*8n);
  expect(lavfiNoiseSource({global:[],inputs:[{url:'/in.raw',options:[{name:'-f',value:'s16le'}]}],outputs:[]})).toBeNull();
  // Other lavfi graphs (the video sources, sine) are left to their own routes.
  expect(lavfiNoiseSource(command('sine'))).toBeNull();expect(lavfiNoiseSource(command('nullsrc=s=8x8'))).toBeNull();
  expect(()=>lavfiNoiseSource({global:[],inputs:[{url:'anoisesrc=d=1',options:[{name:'-f',value:'lavfi'}]},{url:'/in.raw',options:[]}],outputs:[]})).toThrow('lavfi anoisesrc is only implemented as the single input');
  for(const [request,message]of [[command('anoisesrc=s=1'),'anoisesrc without a duration requires an input -t'],
    [command('anoisesrc=d=1',[{name:'-ss',value:'0.1'}]),'Unsupported lavfi input option: -ss'],[command('anoisesrc=d=1:c=9'),'Value 9 for anoisesrc option c out of range [0 - 5]']] as const)
    expect(()=>lavfiNoiseSource(request),message).toThrow(message);
});
