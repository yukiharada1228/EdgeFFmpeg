import {expect,it} from 'vitest';
import {AudioFilterError,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {deesser,deesserConstants} from '../../packages/avfilter/src/audio/deesser.js';
import type {AudioDeesserStep} from '../../packages/avfilter/src/audio/deesser.js';
import {referenceLibm} from '../../packages/avfilter/src/audio/reference-libm.js';
async function* input(...frames:AudioFrameData[]){yield*frames;}
async function collect(frames:AsyncIterable<AudioFrameData>|(()=>AsyncIterable<AudioFrameData>)){if(typeof frames==='function')frames=frames();const result:AudioFrameData[]=[];for await(const value of frames)result.push(value);return result;}
const step=(text:string)=>deesser.parse(text);
const FMA=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53);
/** Restatement of af_deesser.c config_input + filter_frame for one channel: pow/exp10 from the reference table, the contracted
 * expressions as single exact multiply-adds. */
function reference(s:AudioDeesserStep,rate:number,src:Float64Array):Float64Array{
  const overallscale=rate<44100?44100.0/rate:rate/44100.0;
  const intensity=referenceLibm('t','pow',s.intensity,5)[0]!*(8192/overallscale),maxdess=1.0/referenceLibm('t','exp10',((s.max-1.0)*48.0)/20)[0]!,iirAmount=s.frequency*s.frequency/overallscale;
  let s1=0,s2=0,s3=0,m1=0,m2=0,ratioA=1.0,ratioB=1.0,iirSampleA=0,iirSampleB=0,flip=0;
  const dst=new Float64Array(src.length);
  for(let i=0;i<src.length;i++){
    let sample=src[i]!;
    s3=s2;s2=s1;s1=sample;
    m1=(s1-s2)*((s1-s2)/1.3);m2=(s2-s3)*((s1-s2)/1.3);
    let sense=(m1-m2)*((m1-m2)/1.3);
    const attackspeed=FMA(sense,1024,7.0);
    sense=FMA(intensity*intensity,sense,1.0);
    sense=Math.min(sense,intensity);
    const recovery=1.0+(0.01/sense),offset=1.0-Math.abs(sample);
    if(flip){
      iirSampleA=FMA(iirSampleA,FMA(-offset,iirAmount,1.0),sample*(offset*iirAmount));
      ratioA=ratioA<sense?FMA(ratioA,attackspeed,sense)/(attackspeed+1.0):1.0+((ratioA-1.0)/recovery);
      ratioA=Math.min(ratioA,maxdess);sample=iirSampleA+((sample-iirSampleA)/ratioA);
    }else{
      iirSampleB=FMA(iirSampleB,FMA(-offset,iirAmount,1.0),sample*(offset*iirAmount));
      ratioB=ratioB<sense?FMA(ratioB,attackspeed,sense)/(attackspeed+1.0):1.0+((ratioB-1.0)/recovery);
      ratioB=Math.min(ratioB,maxdess);sample=iirSampleB+((sample-iirSampleB)/ratioB);
    }
    flip=flip?0:1;
    dst[i]=s.mode===0?src[i]!:s.mode===1?sample:src[i]!-sample;
  }
  return dst;
}
const plane=(frame:AudioFrameData,channel:number)=>new Float64Array(frame.planes[channel]!.slice().buffer);
function frames(channels:readonly Float64Array[],sizes:readonly number[],rate:number):AudioFrameData[]{
  const result:AudioFrameData[]=[];let offset=0;
  for(const size of sizes){result.push({sampleRate:rate,channels:channels.length,channelLayout:channels.length===1?'mono':channels.length===2?'stereo':'unspecified',sampleFormat:'dblp',samples:size,planes:channels.map(data=>new Uint8Array(data.slice(offset,offset+size).buffer)),pts:{value:BigInt(offset),timeBase:{num:1n,den:BigInt(rate)}}});offset+=size;}
  return result;
}
it('parses options with native defaults, the s constants and expressions, and refuses untabulated libm arguments and invalid options',()=>{
  expect(step('deesser')).toEqual({name:'deesser',intensity:0,max:0.5,frequency:0.5,mode:1});
  expect(step('deesser=s=i').mode).toBe(0);expect(step('deesser=s=o').mode).toBe(1);expect(step('deesser=s=e').mode).toBe(2);expect(step('deesser=s=1.5').mode).toBe(2);
  expect(step('deesser=0.4:0.6:0.8:e')).toEqual({name:'deesser',intensity:0.4,max:0.6,frequency:0.8,mode:2});
  expect(step('deesser=f=0.123456789')).toMatchObject({frequency:0.123456789});expect(step('deesser=i=0.15*2').intensity).toBe(0.3);expect(step('deesser=i=max').intensity).toBe(1);
  // i and m are accepted on the tabulated 0.01 grid; f needs no libm (pow(f, 2) compiles to f * f).
  for(let k=0;k<=100;k++)expect(()=>step(`deesser=i=${k/100}:m=${k/100}`)).not.toThrow();
  const refused:[string,string][]=[
    ['deesser=i=0.001','deesser requires libm pow(3f50624dd2f1a9fc,4014000000000000), which is not tabulated from the reference platform'],
    ['deesser=m=0.125','deesser requires libm exp10(c000cccccccccccd), which is not tabulated from the reference platform'],
    ['deesser=i=-0.1','Value -0.1 for deesser option i out of range [0 - 1]'],['deesser=m=2','Value 2 for deesser option m out of range [0 - 1]'],['deesser=s=-1','Value -1 for deesser option s out of range [0 - 2]'],
    ['deesser=s=q','Unable to parse deesser option s value q: Unsupported expression token or function'],['deesser=x=1','Unsupported deesser option: x'],
    ['deesser=enable=1','deesser option enable is not implemented'],['deesser=1:1:1:1:1','No deesser option name near 1'],['deesserx','Unsupported audio filter: deesserx']];
  for(const [text,message]of refused){expect(()=>step(text),text).toThrow(AudioFilterError);expect(()=>step(text),text).toThrow(message);}
});
it('derives overallscale, intensity, maxdess and the IIR amount from the rate and tabulated libm results',()=>{
  expect(deesserConstants({intensity:0,max:1,frequency:0.5},44100)).toEqual({intensity:0,maxdess:1,iirAmount:0.25});
  expect(deesserConstants({intensity:1,max:1,frequency:1},22050)).toEqual({intensity:4096,maxdess:1,iirAmount:0.5});
  expect(deesserConstants({intensity:1,max:1,frequency:1},88200)).toEqual({intensity:4096,maxdess:1,iirAmount:0.5});
  const half=deesserConstants({intensity:0.5,max:0.5,frequency:0.5},48000);
  expect(half.intensity).toBe(0.03125*(8192/(48000/44100)));expect(Math.abs(half.maxdess-10**1.2)).toBeLessThan(1e-12);
  for(const rate of [0,-1,0.5,2147483648])expect(()=>deesserConstants({intensity:0,max:0.5,frequency:0.5},rate)).toThrow('Invalid deesser sample rate');
});
it('negotiates dblp for every input format, accepts any layout and matches the restatement on every channel, independent of frame splits',async()=>{
  const chain=compileAudioFilterChain('deesser=i=0.5');
  for(const format of ['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp'] as AudioSampleFormat[])expect(chain.negotiatedSampleFormats(format),format).toEqual(['dblp']);
  for(const format of [{sampleRate:8000,channels:1,channelLayout:'mono'},{sampleRate:96000,channels:6,channelLayout:'5.1'}])expect(chain.validateInputFormat(format)).toBeUndefined();
  expect(chain.capabilities[0]).toMatchObject({reframes:true,allocatesFrames:true,rateConversion:false,flacInput:false,stateless:false});
  expect([...chain.reservations({sampleRate:44100,channels:3,sampleFormat:'s16'})]).toEqual([{frames:1,buffers:[],stateBytes:240n}]);
  const total=2000,channels=[0,1,2].map(c=>Float64Array.from({length:total},(_,i)=>i===0&&c===0?-0:Math.sin(i*(0.3+c*0.41))*((i%23)/22)*(1+c*0.2)+(i%37===0?0.5:0)));
  const tokens=['deesser','deesser=i=1','deesser=i=0.7:m=0.1:f=0.9','deesser=i=0.33:m=0.77:f=0.05:s=e','deesser=i=0.5:s=i','deesser=i=0.99:m=0:f=1',...deesser.examples];
  let compared=0;
  for(const rate of [8000,44100,96000])for(const token of tokens)for(const count of [1,3]){
    const used=channels.slice(0,count),expected=used.map(data=>reference(step(token),rate,data)),chain=compileAudioFilterChain(token);
    for(const sizes of [[total],[1,2,997,1000],Array(20).fill(100)]){
      const inputs=frames(used,sizes,rate),output=await collect(chain.process(input(...inputs),{maxFrameBytes:1<<16}));
      expect(output.map(frame=>frame.samples)).toEqual(sizes);
      for(let c=0;c<count;c++){const actual=Float64Array.from(output.flatMap(frame=>Array.from(plane(frame,c))));expect(actual.every((value,index)=>Object.is(value,expected[c]![index])),`${token} ${rate} ${c}`).toBe(true);}
      compared++;
    }
  }
  expect(compared).toBe(3*8*2*3);
  await expect(collect(()=>chain.process(input(...frames([channels[0]!],[10],8000),...frames(channels.slice(0,2),[10],8000)),{maxFrameBytes:1<<16}))).rejects.toThrow('deesser input format changed between frames');
  const controller=new AbortController();controller.abort();
  await expect(collect(()=>chain.process(input(...frames([channels[0]!],[10],8000)),{maxFrameBytes:1<<16,signal:controller.signal}))).rejects.toThrow();
});
