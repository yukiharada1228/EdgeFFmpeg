import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {formatFixed,timestampString} from '@edge-ffmpeg/avutil';
import {compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import {VolumeStatistics,volumeLogDb,volumedetect} from '../../packages/avfilter/src/audio/volumedetect.js';
import {SilenceDetector,parseSilenceDetect,silenceThreshold,silencedetect,silencedetectFormats} from '../../packages/avfilter/src/audio/silencedetect.js';
// volumedetect and silencedetect (packages/avfilter/src/audio/volumedetect.ts, silencedetect.ts): the printed statistics against a literal
// restatement of print_stats over the full 0x10001-entry histogram, silence runs against a whole-input restatement, the host-libm facts
// the ports rely on (tests/fixtures/volumedetect-silencedetect), option parsing and the chain contract (log order, refusals).
const fixtures='tests/fixtures/volumedetect-silencedetect';
function lcg(seed:number){let s=seed>>>0;return ()=>{s=(s*1103515245+12345)>>>0;return s/4294967296;};}
function s16Frames(values:Int16Array,channels:number,planar:boolean,sizes:readonly number[],rate=44100):AudioFrameData[]{
  const frames:AudioFrameData[]=[],total=values.length/channels;let at=0,k=0;
  while(at<total){
    const n=Math.min(sizes[k++%sizes.length]!,total-at),slice=values.slice(at*channels,(at+n)*channels);
    const planes=planar?Array.from({length:channels},(_,c)=>{const p=new Int16Array(n);for(let i=0;i<n;i++)p[i]=slice[i*channels+c]!;return new Uint8Array(p.buffer);}):[new Uint8Array(slice.buffer)];
    frames.push({sampleRate:rate,channels,channelLayout:channels===1?'mono':channels===2?'stereo':`${channels} channels`,sampleFormat:planar?'s16p':'s16',samples:n,planes,pts:{value:BigInt(at),timeBase:{num:1n,den:BigInt(rate)}}});
    at+=n;
  }
  return frames;
}
async function* from(frames:readonly AudioFrameData[]){for(const frame of frames)yield frame;}
async function collect(iterable:AsyncIterable<AudioFrameData>){const frames:AudioFrameData[]=[];for await(const frame of iterable)frames.push(frame);return frames;}
/** print_stats restated literally over a full histogram of the samples, in uint64 (bigint), with its shift and the C loops. */
function naiveVolume(values:Int16Array):string[]{
  const histogram=new Array<bigint>(0x10001).fill(0n);for(const v of values)histogram[v+0x8000]!+=1n;
  const logdb=(v:bigint)=>{const d=Number(v)/(0x8000*0x8000);if(v===0n)return 91;return -Math.log10(d)*10;};
  const lines:string[]=[];let nb=0n;for(let i=0;i<0x10000;i++)nb+=histogram[i]!;
  lines.push(`n_samples: ${nb}`);if(!nb)return lines;
  const top=nb>>33n;let shift=0n;if(top>0n)shift=BigInt(top.toString(2).length-1);
  let nbShift=0n,power=0n;for(let i=0;i<0x10000;i++){nbShift+=histogram[i]!>>shift;power+=BigInt((i-0x8000)*(i-0x8000))*(histogram[i]!>>shift);}
  power=(power+nbShift/2n)/nbShift;
  const c1=(x:number)=>{const s=(Math.round(Math.abs(x)*10)/10).toFixed(1);return (x<0||Object.is(x,-0))?`-${s}`:s;};
  lines.push(`mean_volume: ${c1(-logdb(power))} dB`);
  let max=0x8000;while(max>0&&!histogram[0x8000+max]&&!histogram[0x8000-max])max--;
  lines.push(`max_volume: ${c1(-logdb(BigInt(max*max)))} dB`);
  const histdb=new Array<bigint>(92).fill(0n);for(let i=0;i<0x10000;i++)histdb[Math.trunc(logdb(BigInt((i-0x8000)*(i-0x8000))))]!+=histogram[i]!;
  let i=0,sum=0n;for(;i<=91&&!histdb[i];i++);
  for(;i<=91&&sum<nb/1000n;i++){lines.push(`histogram_${i}db: ${histdb[i]}`);sum+=histdb[i]!;}
  return lines;
}
describe('volumedetect',()=>{
  it('prints print_stats like a literal restatement over the full histogram, for s16 and s16p on any frame split',async()=>{
    const rnd=lcg(7);
    for(const [channels,length,amplitude]of [[1,30000,0.5],[2,20000,0.01],[6,5000,1],[2,1,1],[1,4410,0]] as const){
      const values=Int16Array.from({length:length*channels},(_,i)=>amplitude===1&&i%97===0?-32768:Math.round((rnd()*2-1)*32767*amplitude*(0.5+0.5*Math.sin(i/300))));
      const expected=naiveVolume(values);
      for(const planar of [false,true])for(const sizes of [[4096],[1,777,3000]]){
        const lines:string[]=[],chain=compileAudioFilterChain('volumedetect',{outputSampleFormat:planar?'s16p':'s16'});
        const frames=s16Frames(values,channels,planar,sizes),out=await collect(chain.process(from(frames),{maxFrameBytes:1<<22,log:(instance,message)=>lines.push(`[${instance}] ${message}`)}));
        expect(lines).toEqual(expected.map(line=>`[Parsed_volumedetect_0] ${line}`));
        // AVFILTER_FLAG_METADATA_ONLY: the very frames pass through.
        expect(out).toEqual(frames);
      }
    }
  });
  it('covers the edge values: empty input, full scale (mean -0.0 dB), silence (-91.0 dB) and the assert on power',()=>{
    expect(new VolumeStatistics().lines()).toEqual(['n_samples: 0']);
    const full=new VolumeStatistics();full.add(s16Frames(Int16Array.from({length:1000},(_,i)=>i%2?32767:-32768),1,false,[1000])[0]!);
    expect(full.lines()).toEqual(['n_samples: 1000','mean_volume: -0.0 dB','max_volume: 0.0 dB','histogram_0db: 1000']);
    const silent=new VolumeStatistics();silent.add(s16Frames(new Int16Array(50),1,false,[50])[0]!);
    // nb_samples/1000 is 0 below 1000 samples, so no histogram line prints.
    expect(silent.lines()).toEqual(['n_samples: 50','mean_volume: -91.0 dB','max_volume: -91.0 dB']);
    expect(()=>full.add({sampleRate:8000,channels:1,channelLayout:'mono',sampleFormat:'flt',samples:1,planes:[new Uint8Array(4)],pts:null})).toThrow('volumedetect cannot work in flt');
  });
  it('reproduces the reference host logdb: every histogram bucket and max_volume text, and the only %.1f-sensitive mean power',()=>{
    const fixture=JSON.parse(readFileSync(`${fixtures}/logdb.json`,'utf8')) as {histogramSha256:string;histogramLines:number;sensitivePowers:string[]};
    let text='';for(let x=0;x<=32768;x++)text+=`${x} ${Math.trunc(volumeLogDb(x*x))} ${formatFixed(-volumeLogDb(x*x),1)}\n`;
    expect(createHash('sha256').update(text).digest('hex')).toBe(fixture.histogramSha256);
    // Only power 2^30 changes text within 8 ulp of -logdb(power) over 0..2^30; it prints 0.0 (log10(1) is exact).
    expect(fixture.sensitivePowers).toEqual(['1073741824 0.0']);
    expect(formatFixed(-volumeLogDb(1073741824),1)).toBe('0.0');
  });
  it('prints fg_create\'s n_samples: 0 and frees instances in avfilter_graph_free order (0, then the last down to 1)',async()=>{
    const chain=compileAudioFilterChain('volumedetect,volumedetect,anull,volumedetect',{outputSampleFormat:'s16'});
    expect(chain.logging).toBe('volumedetect');
    expect(chain.parsedLog().map(entry=>entry.instance)).toEqual(['Parsed_volumedetect_0','Parsed_volumedetect_3','Parsed_volumedetect_1']);
    const lines:string[]=[];await collect(chain.process(from(s16Frames(Int16Array.of(1,2,3),1,false,[3])),{maxFrameBytes:1<<20,log:instance=>lines.push(instance)}));
    expect(lines).toEqual([...Array(3).fill('Parsed_volumedetect_0'),...Array(3).fill('Parsed_volumedetect_3'),...Array(3).fill('Parsed_volumedetect_1')]);
    expect(compileAudioFilterChain('anull',{outputSampleFormat:'s16'}).logging).toBe(null);
  });
  it('parses no options, refusing Native errors and unimplemented generic options',()=>{
    expect(volumedetect.parse('volumedetect')).toEqual({name:'volumedetect'});
    expect(()=>volumedetect.parse('volumedetect=1')).toThrow("No option name near '1'");
    expect(()=>volumedetect.parse('volumedetect=enable=1')).toThrow("Timeline ('enable' option) not supported with filter 'volumedetect'");
    expect(()=>volumedetect.parse('volumedetect=foo=1')).toThrow("Error applying option 'foo' to filter 'volumedetect': Option not found");
    expect(()=>volumedetect.parse('volumedetect=threads=2')).toThrow('volumedetect generic option threads is not implemented');
  });
});
/** Silence runs restated over the whole input: interleaved sample k is silent when |x| < threshold (as the C comparisons); a run of the
 * independent channel's consecutive silent samples reaching `notify` starts silence at sample k/channels + 1 - d; the first loud sample
 * ends it at k/channels; a run open at the end ends at the input's end. */
function naiveSilence(values:ArrayLike<number>,channels:number,rate:number,threshold:number,durationUs:bigint,mono:boolean):string[]{
  const d=(durationUs*BigInt(rate)+500000n)/1000000n,independent=mono?channels:1,notify=d*BigInt(mono?1:channels);
  const run=new Array<bigint>(independent).fill(0n),start=new Array<bigint|null>(independent).fill(null),lines:string[]=[];
  const tb={num:1n,den:BigInt(rate)},t=(v:bigint)=>timestampString(v,tb),prefix=(c:number)=>mono?`channel: ${c} | `:'';
  for(let k=0;k<values.length;k++){
    const c=k%independent,x=values[k]!,frame=BigInt(Math.trunc(k/channels));
    if(x<threshold&&x>-threshold){if(start[c]===null&&++run[c]!>=notify){start[c]=frame+1n-d;lines.push(`${prefix(c)}silence_start: ${t(start[c]!)}`);}}
    else{if(start[c]!==null)lines.push(`${prefix(c)}silence_end: ${t(frame)} | silence_duration: ${t(frame-start[c]!)}`);run[c]=0n;start[c]=null;}
  }
  const end=BigInt(values.length/channels);
  for(let c=0;c<independent;c++)if(start[c]!==null)lines.push(`${prefix(c)}silence_end: ${t(end)} | silence_duration: ${t(end-start[c]!)}`);
  return lines;
}
describe('silencedetect',()=>{
  it('logs silence_start/end like a whole-input restatement on every frame split, packed and planar, mono on and off',async()=>{
    const rnd=lcg(11);
    for(const channels of [1,2,3]){
      // Bursts of noise and gaps, with one channel going quiet on its own.
      const length=9000,values=Int16Array.from({length:length*channels},(_,k)=>{const i=Math.trunc(k/channels),c=k%channels,gap=(i>1500&&i<3200)||(i>5000&&i<5400&&c===0)||i>8000;return gap?Math.round((rnd()-0.5)*40):Math.round((rnd()-0.5)*20000);});
      for(const [options,mono]of [['n=0.001:d=0.02',false],['n=0.001:d=0.01:m=1',true],['noise=0.0005:duration=0',false],['n=0.002:d=0:mono=1',true]] as const){
        const step=parseSilenceDetect(`silencedetect=${options}`),expected=naiveSilence(values,channels,8000,silenceThreshold(step.noise,'s16'),step.duration,mono);
        expect(expected.length).toBeGreaterThan(0);
        for(const planar of [false,true])for(const sizes of [[1024],[1,333,4096,7]]){
          const lines:string[]=[],chain=compileAudioFilterChain(`silencedetect=${options}`,{outputSampleFormat:planar?'s16p':'s16'});
          await collect(chain.process(from(s16Frames(values,channels,planar,sizes,8000)),{maxFrameBytes:1<<22,log:(instance,message)=>{expect(instance).toBe('Parsed_silencedetect_0');lines.push(message);}}));
          expect(lines,`${channels} ${options} ${planar} ${sizes.join()}`).toEqual(expected);
        }
      }
    }
  });
  it('attaches lavfi.silence_* metadata to the frame that sets it, with av_dict_set replacement order, and keeps the samples',()=>{
    const lines:string[]=[],detector=new SilenceDetector(parseSilenceDetect('silencedetect=n=0.5:d=0'),message=>lines.push(message));
    // Silent, loud, silent in one frame: silence_start is set twice, so av_dict_set moves the last entry into its slot. With d=0 the start
    // is current_sample/channels + 1, one sample after the silent sample.
    const frame=s16Frames(Int16Array.of(0,30000,0),1,false,[3],1000)[0]!,out=detector.process({...frame,metadata:{'lavfi.other':'x'}});
    expect(Object.entries(out.metadata!)).toEqual([['lavfi.other','x'],['lavfi.silence_duration','0'],['lavfi.silence_end','0.001'],['lavfi.silence_start','0.003']]);
    expect(out.planes).toBe(frame.planes);
    expect(lines).toEqual(['silence_start: 0.001','silence_end: 0.001 | silence_duration: 0','silence_start: 0.003']);
    detector.finish();expect(lines.at(-1)).toBe('silence_end: 0.003 | silence_duration: 0');
    const monoLines:string[]=[],mono=new SilenceDetector(parseSilenceDetect('silencedetect=n=0.5:d=0:m=1'),message=>monoLines.push(message));
    expect(mono.process(s16Frames(Int16Array.of(0,30000),2,false,[1],1000)[0]!).metadata).toEqual({'lavfi.silence_start.1':'0.001'});
    expect(monoLines).toEqual(['channel: 0 | silence_start: 0.001']);
    expect(new SilenceDetector(parseSilenceDetect('silencedetect'),()=>{}).process(frame)).toBe(frame);
  });
  it('uses config_input thresholds: fcvtzs of noise*INT16_MAX/INT32_MAX (saturating, no int16 wrap), (float) noise, double noise',()=>{
    expect(silenceThreshold(0.001,'s16')).toBe(32);expect(silenceThreshold(0.001,'s16p')).toBe(32);expect(silenceThreshold(0.001,'s32')).toBe(2147483);
    expect(silenceThreshold(2,'s16')).toBe(65534);expect(silenceThreshold(1e300,'s32p')).toBe(2147483647);
    expect(silenceThreshold(0.1,'flt')).toBe(Math.fround(0.1));expect(silenceThreshold(0.1,'dblp')).toBe(0.1);
    expect(()=>silenceThreshold(0.1,'u8')).toThrow('silencedetect cannot work in u8');
    expect(silencedetectFormats).toEqual(['dbl','dblp','flt','fltp','s32','s32p','s16','s16p']);
  });
  it('parses n/noise, d/duration and mono/m like ff_filter_opt_parse and the AVOption setters',()=>{
    expect(parseSilenceDetect('silencedetect')).toEqual({name:'silencedetect',noise:0.001,noiseCandidates:null,duration:2000000n,mono:false});
    expect(parseSilenceDetect('silencedetect=0.02:0.25:1')).toMatchObject({noise:0.02,duration:250000n,mono:true});
    expect(parseSilenceDetect('silencedetect=noise=0.1:n=0.2:duration=1:d=3')).toMatchObject({noise:0.2,duration:3000000n});
    expect(parseSilenceDetect('silencedetect=n=1/8+default:d=1.5')).toMatchObject({noise:0.125+0.001,noiseCandidates:null,duration:1500000n});
    const db=parseSilenceDetect('silencedetect=n=-30dB');
    expect(db.noise).toBe(Math.pow(2,3.32192809488736234787*(-30/20)));expect(db.noiseCandidates?.length).toBe(3);
    expect(db.noiseCandidates![0]!<db.noise&&db.noise<db.noiseCandidates![2]!).toBe(true);
    for(const [text,mono]of [['true',true],['OFF',false],['',false],['+1',true],['01',true],['4294967297',true],['-99999999999999999999',false],['Enabled',true]] as const)expect(parseSilenceDetect(`silencedetect=m=${text}`).mono,text).toBe(mono);
    for(const [text,message]of [
      ['silencedetect=m=2','Unable to parse "m" option value "2" as boolean; Error applying option \'m\' to filter \'silencedetect\': Invalid argument'],
      ['silencedetect=mono=auto','Unable to parse "mono" option value "auto" as boolean'],['silencedetect=m=4294967298','as boolean'],
      ['silencedetect=n=-1',"Value -1.000000 for parameter 'n' out of range [0 - 1.79769e+308]; Error applying option 'n' to filter 'silencedetect': Result too large"],
      ['silencedetect=d=86401',"Value 86401.000000 for parameter 'd' out of range [0 - 86400]"],['silencedetect=d=x','Unable to parse "d" option value "x" as duration'],
      ['silencedetect=n=nan','Unable to parse "n" option value "nan"'],['silencedetect=foo=1',"Error applying option 'foo' to filter 'silencedetect': Option not found"],
      ['silencedetect=1:2:0:4',"No option name near '4'"],['silencedetect=enable=1',"Timeline ('enable' option) not supported with filter 'silencedetect'"],
      ['silencedetect=n=sqrt(2)','function calls are not implemented'],["silencedetect=n='1'",'Quoted or escaped silencedetect options are not implemented'],
      ['silencedetect=threads=1','silencedetect option threads is not implemented']
    ] as const)expect(()=>parseSilenceDetect(text),text).toThrow(message);
  });
  it('refuses a dB threshold within one ulp of a working-format boundary, at reservation and at the first frame, and dbl samples on it',async()=>{
    const step=parseSilenceDetect(`silencedetect=n=${20*Math.log10(13/32767)}dB`);
    expect(()=>silencedetect.reserve!(step,{sampleRate:8000,channels:1,sampleFormat:'s16',workingFormat:'s16'})).toThrow('within one ulp of a s16 threshold boundary');
    expect(silencedetect.reserve!(step,{sampleRate:8000,channels:2,sampleFormat:'dbl',workingFormat:'dbl'})).toEqual({frames:1,buffers:[],stateBytes:80n});
    await expect(collect(compileAudioFilterChain(`silencedetect=n=${20*Math.log10(13/32767)}dB`,{outputSampleFormat:'s16'}).process(from(s16Frames(Int16Array.of(1),1,false,[1])),{maxFrameBytes:1<<20}))).rejects.toThrow('threshold boundary');
    const exact=parseSilenceDetect('silencedetect=n=-20dB:d=0'),detector=new SilenceDetector(exact,()=>{});
    const samples=new Float64Array([0.5,exact.noise]);
    expect(()=>detector.process({sampleRate:8000,channels:1,channelLayout:'mono',sampleFormat:'dbl',samples:2,planes:[new Uint8Array(samples.buffer)],pts:{value:0n,timeBase:{num:1n,den:8000n}}})).toThrow('within one ulp of the dB noise threshold');
  });
  it('refuses two frame-logging instances, timestampless frames, and reports the chain contract',async()=>{
    expect(()=>compileAudioFilterChain('silencedetect,anull,silencedetect',{outputSampleFormat:'s16'})).toThrow('More than one frame-logging filter (silencedetect, silencedetect) in a chain is not implemented');
    const chain=compileAudioFilterChain('silencedetect=d=0,volumedetect',{outputSampleFormat:'s16'});
    expect(chain.logging).toBe('silencedetect');expect(chain.parsedLog()).toEqual([{instance:'Parsed_volumedetect_1',message:'n_samples: 0'}]);
    expect(chain.capabilities.map(entry=>[entry.flacInput,entry.rateConversion,entry.stateless])).toEqual([[false,false,false],[false,false,false]]);
    await expect(collect(chain.process(from([{...s16Frames(Int16Array.of(0),1,false,[1])[0]!,pts:null}]),{maxFrameBytes:1<<20}))).rejects.toThrow('silencedetect requires frame timestamps');
    // Without a log sink the chain still runs; a failure skips the uninit lines.
    const lines:string[]=[];
    await expect(collect(chain.process((async function*(){yield s16Frames(Int16Array.of(0),1,false,[1])[0]!;throw new Error('upstream');})(),{maxFrameBytes:1<<20,log:(_,message)=>lines.push(message)}))).rejects.toThrow('upstream');
    expect(lines).toEqual(['silence_start: 0.0000226757']);
  });
});
describe('av_ts2timestr and %.*f',()=>{
  it('matches the reference host for every recorded timestamp, including the half-even tie 48375/48000 and the 31-character limit',()=>{
    const fixture=JSON.parse(readFileSync(`${fixtures}/ts2timestr.json`,'utf8')) as {rows:[string,number,number,string][]};
    expect(fixture.rows.length).toBe(680);
    for(const [ts,num,den,text]of fixture.rows)expect(timestampString(BigInt(ts),{num:BigInt(num),den:BigInt(den)}),`${ts} ${num}/${den}`).toBe(text);
    expect(timestampString(48375n,{num:1n,den:48000n})).toBe('1.007812');expect(timestampString(null,{num:1n,den:1n})).toBe('NOPTS');
  });
  it('formats %.*f exactly with round-half-even on the binary value',()=>{
    expect(formatFixed(1.0078125,6)).toBe('1.007812');expect(formatFixed(1.0234375,6)).toBe('1.023438');expect(formatFixed(-0.04,1)).toBe('-0.0');
    expect(formatFixed(0.25,1)).toBe('0.2');expect(formatFixed(0.35,1)).toBe('0.3');expect(formatFixed(2.5,0)).toBe('2');expect(formatFixed(-0,1)).toBe('-0.0');
    expect(formatFixed(1e21,2)).toBe('1000000000000000000000.00');expect(formatFixed(5e-324,3)).toBe('0.000');expect(formatFixed(Infinity,1)).toBe('inf');
  });
});
