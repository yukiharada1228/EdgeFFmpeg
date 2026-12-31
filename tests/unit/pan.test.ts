import {describe,expect,it} from 'vitest';
import {AudioFilterError,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {customRematrixInternalFormat,fusedMultiplyAdd,mapAudioChannels,rematrixAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import {panConfiguration} from '../../packages/avfilter/src/audio/pan.js';
import type {AudioPanStep} from '../../packages/avfilter/src/audio/pan.js';
const formats:readonly AudioSampleFormat[]=['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp'];
const widthOf=(format:string)=>({u8:1,s16:2,s32:4,flt:4,dbl:8} as Record<string,number>)[format.replace(/p$/,'')]!;
const layoutOf=(channels:number)=>channels===1?'mono':channels===2?'stereo':'unspecified';
const step=(text:string)=>compileAudioFilterChain(text).steps[0] as unknown as AudioPanStep;
const refuse=(text:string,message:string)=>{let error:unknown;try{compileAudioFilterChain(text);}catch(caught){error=caught;}expect(error,text).toBeInstanceOf(AudioFilterError);expect((error as Error).message,text).toBe(message);};
/** Deterministic samples: integer formats sweep bytes and full-scale extremes, floating formats stay finite (including -0 and values beyond 1). */
function frame(format:AudioSampleFormat,channels:number,samples:number,seed=0,channelLayout=layoutOf(channels)):AudioFrameData {
  const width=widthOf(format),planar=format.endsWith('p'),base=format.replace(/p$/,''),data=new Uint8Array(samples*channels*width),view=new DataView(data.buffer);
  for(let sample=0;sample<samples;sample++)for(let channel=0;channel<channels;channel++){
    const at=(planar?channel*samples+sample:sample*channels+channel)*width,i=sample*channels+channel+seed;
    if(base==='flt')view.setFloat32(at,i===1?-0:Math.sin(i*0.37)*1.3,true);
    else if(base==='dbl')view.setFloat64(at,i===1?-0:Math.cos(i*0.29)*1.3,true);
    else if(i%23===0)for(let b=0;b<width;b++)view.setUint8(at+b,base==='u8'?0xff:b===width-1?0x7f:0xff);
    else if(i%19===0)for(let b=0;b<width;b++)view.setUint8(at+b,base==='u8'?0:b===width-1?0x80:0);
    else for(let b=0;b<width;b++)view.setUint8(at+b,(i*97+b*31+channel*53)&255);
  }
  const planes=planar?Array.from({length:channels},(_,channel)=>data.subarray(channel*samples*width,(channel+1)*samples*width)):[data];
  return {sampleRate:8000,channels,channelLayout,sampleFormat:format,samples,planes,pts:{value:BigInt(seed),timeBase:{num:1n,den:8000n}}};
}
/** Sample values per channel, as stored. */
function decode(input:AudioFrameData):number[][] {
  const width=widthOf(input.sampleFormat),planar=input.sampleFormat.endsWith('p'),base=input.sampleFormat.replace(/p$/,'');
  return Array.from({length:input.channels},(_,channel)=>Array.from({length:input.samples},(_,sample)=>{
    const plane=input.planes[planar?channel:0]!,view=new DataView(plane.buffer,plane.byteOffset,plane.byteLength),at=(planar?sample:sample*input.channels+channel)*width;
    return base==='u8'?view.getUint8(at):base==='s16'?view.getInt16(at,true):base==='s32'?view.getInt32(at,true):base==='flt'?view.getFloat32(at,true):view.getFloat64(at,true);
  }));
}
/**
 * An independent restatement of af_pan's filter_frame through swresample with a custom matrix: swr_init picks s16p for 8/16-bit
 * formats, fltp up to 32 bits and dblp otherwise; swri_rematrix_init builds error-diffused Q15 coefficients (native_matrix, used by
 * copy/sum2/mix6to2/mix8to2) and plain lrintf coefficients (matrix32, used by the generic loop); swri_rematrix dispatches per output
 * on the number of nonzero coefficients. Integer arithmetic wraps at 32 bits (BigInt.asIntN here); 'fused' contracts each a*b+c.
 */
function restated(input:AudioFrameData,matrix:number[][],inMask:bigint|null,outMask:bigint|null,profile:'fused'|'separate'):number[][] {
  const base=input.sampleFormat.replace(/p$/,''),nout=matrix.length,values=decode(input),n=input.samples;
  const kind=base==='u8'||base==='s16'?'s16':base==='dbl'?'dbl':'flt';
  const toInternal=(value:number)=>base==='u8'?(value-128)*256:base==='s32'?Math.fround(value)*2**-31:value;
  const internal=values.map(channel=>channel.map(toInternal));
  const lrintf=(value:number)=>{const f=Math.fround(value),r=Math.round(f);return Math.abs(f-Math.trunc(f))===0.5?2*Math.round(f/2):r;};
  const m=(o:number,i:number)=>matrix[o]?.[i]??0;
  const shared=m(0,2)===m(1,2)&&m(0,3)===m(1,3)&&m(0,1)===0&&m(0,5)===0&&m(1,0)===0&&m(1,4)===0;
  const kernel=outMask===3n&&shared?((inMask===0x60fn||inMask===0x3fn)?6:inMask===0x63fn&&m(0,7)===0&&m(1,6)===0?8:0):0;
  const out:number[][]=Array.from({length:nout},()=>new Array<number>(n).fill(0));
  if(kind==='s16'){
    const diffused:number[][]=[],plain=matrix.map(row=>row.map(gain=>lrintf(gain*32768)));let maxsum=0;
    for(const row of matrix){let rem=0,sum=0;const q:number[]=[];for(const gain of row){const target=gain*32768+rem,v=lrintf(target);q.push(v);rem+=target-v;sum+=Math.abs(v);}diffused.push(q);maxsum=Math.max(maxsum,sum);}
    const R=(x:bigint)=>{const shifted=BigInt.asIntN(32,BigInt.asIntN(32,x)+16384n)>>15n;return maxsum>32768?Number(shifted<-32768n?-32768n:shifted>32767n?32767n:shifted):Number(BigInt.asIntN(16,shifted));};
    const term=(o:number,i:number,s:number,q=diffused)=>BigInt(q[o]![i]!)*BigInt(internal[i]![s]!);
    for(let s=0;s<n;s++){
      if(kernel){
        const t=term(0,2,s)+term(0,3,s),left=kernel===6?[0,4]:[0,4,6],right=kernel===6?[1,5]:[1,5,7];
        out[0]![s]=R(left.reduce((sum,i)=>sum+term(0,i,s),t));out[1]![s]=R(right.reduce((sum,i)=>sum+term(1,i,s),t));
        continue;
      }
      for(let o=0;o<nout;o++){
        const used=matrix[o]!.flatMap((gain,i)=>gain!==0?[i]:[]);
        if(used.length===0)out[o]![s]=0;
        else if(used.length===1&&matrix[o]![used[0]!]===1)out[o]![s]=internal[used[0]!]![s]!;
        else if(used.length<=2)out[o]![s]=R(used.reduce((sum,i)=>sum+term(o,i,s),0n));
        else out[o]![s]=Number(BigInt.asIntN(16,BigInt.asIntN(32,used.reduce((sum,i)=>sum+term(o,i,s,plain),0n)+16384n)>>15n));
      }
    }
  }else{
    const r=kind==='flt'?Math.fround:(x:number)=>x,c=(o:number,i:number)=>r(m(o,i));
    const madd=(a:number,b:number,acc:number)=>profile==='fused'?fusedMultiplyAdd(a,b,acc,kind==='flt'?24:53):r(r(a*b)+acc);
    for(let s=0;s<n;s++){
      const x=(i:number)=>internal[i]![s]!;
      if(kernel){
        const t=madd(x(2),c(0,2),r(x(3)*c(0,3))),left=kernel===6?[0,4]:[0,4,6],right=kernel===6?[1,5]:[1,5,7];
        out[0]![s]=left.reduce((acc,i)=>madd(x(i),c(0,i),acc),t);out[1]![s]=right.reduce((acc,i)=>madd(x(i),c(1,i),acc),t);
        continue;
      }
      for(let o=0;o<nout;o++){
        const used=matrix[o]!.flatMap((gain,i)=>gain!==0?[i]:[]);
        if(used.length===0)out[o]![s]=0;
        else if(used.length===1)out[o]![s]=matrix[o]![used[0]!]===1?x(used[0]!):r(c(o,used[0]!)*x(used[0]!));
        else if(used.length===2)out[o]![s]=madd(c(o,used[0]!),x(used[0]!),r(c(o,used[1]!)*x(used[1]!)));
        else out[o]![s]=used.reduce((acc,i)=>madd(x(i),c(o,i),acc),0);
      }
    }
  }
  const fromInternal=(value:number)=>{
    if(base==='u8')return (value>>8)+128;
    if(base==='s32'){const scaled=Math.fround(value*2**31),floor=Math.floor(scaled),rounded=scaled-floor===0.5?(floor%2===0?floor:floor+1):Math.round(scaled);return Math.max(-2147483648,Math.min(2147483647,rounded));}
    return value;
  };
  return out.map(channel=>channel.map(fromInternal));
}
/** The pure-gains path: each output copies one input channel or the format's silence. */
function restatedMap(input:AudioFrameData,map:number[]):number[][] {
  const values=decode(input),silence=input.sampleFormat.startsWith('u8')?128:0;
  return map.map(index=>index<0?new Array<number>(input.samples).fill(silence):values[index]!);
}
const same=(actual:number[][],expected:number[][])=>actual.length===expected.length&&actual.every((channel,c)=>channel.every((value,s)=>Object.is(value,expected[c]![s])));
describe('pan parser',()=>{
  it('reads the output layout as ff_parse_channel_layout does: names, counts, masks and channel lists',()=>{
    const layout=(text:string)=>step(`pan=${text}|c0=c0`).layout;
    expect(layout('stereo')).toEqual({channels:2,mask:3n});
    expect(layout('5.1(side)')).toEqual({channels:6,mask:0x60fn});
    expect(layout('2c')).toEqual({channels:2,mask:3n});
    expect(layout('6c')).toEqual({channels:6,mask:0x3fn});
    expect(layout('2C')).toEqual({channels:2,mask:null});
    expect(layout('3 channels')).toEqual({channels:3,mask:null});
    expect(layout('3')).toEqual({channels:2,mask:3n});
    expect(layout('2')).toEqual({channels:1,mask:2n});
    expect(layout('0x7')).toEqual({channels:3,mask:7n});
    expect(layout('07')).toEqual({channels:3,mask:7n});
    expect(layout('FL+FC')).toEqual({channels:2,mask:5n});
    expect(layout('FL + FR+')).toEqual({channels:2,mask:3n});
    expect(layout('2 channels (FL+FC)')).toEqual({channels:2,mask:5n});
  });
  it('parses definitions like init: gains, implicit factors, signs, spaces, renormalization and named or numbered channels',()=>{
    const s=step('pan=stereo| c0 < 0.25 * c0 + 0.75c1 |c1=c0-0.5*c1|');
    expect(s.gains[0]!.slice(0,3)).toEqual([0.25,0.75,0]);expect(s.gains[1]!.slice(0,3)).toEqual([1,-0.5,0]);
    expect(s.renormalize).toEqual([true,false]);expect(s.needRenumber).toBe(false);expect(s.pureGains).toBe(false);
    expect(step('pan=args=stereo|c0=c1|c1=c0')).toEqual(step('pan=stereo||c0=c1||c1=c0|'));
    expect(step('pan=stereo|c0=c 1|c1=c+0')).toEqual(step('pan=stereo|c0=c1|c1=c0'));
    const named=step('pan=stereo|FR=SL|FL=-0.5*FC+1.5e0*BL');
    expect(named.gains[1]![9]).toBe(1);expect(named.gains[0]![2]).toBe(-0.5);expect(named.gains[0]![4]).toBe(1.5);expect(named.needRenumber).toBe(true);
    expect(step('pan=stereo|c0=c1|c1=c1').pureGains).toBe(true);expect(step('pan=stereo|c0=c1').pureGains).toBe(true);expect(step('pan=stereo').pureGains).toBe(true);
    expect(step('pan=mono|c0=USR').gains[0]![0]).toBe(1);
    expect(Object.isFrozen(s)&&Object.isFrozen(s.gains)&&Object.isFrozen(s.gains[0])).toBe(true);
  });
  it('fails with native messages for invalid specs and refuses unimplemented forms explicitly',()=>{
    for(const [text,message]of [
      ['pan','pan filter needs a channel layout and a set of channel definitions as parameter'],['pan=','pan filter needs a channel layout and a set of channel definitions as parameter'],
      ['pan=|','Channel layout not specified'],['pan=args=','Channel layout not specified'],['pan=foo|c0=c0',"Invalid channel layout 'foo'"],['pan=9c|c0=c0',"Invalid channel layout '9c'"],
      ['pan=0|c0=c0',"Invalid channel layout '0'"],['pan=FL++FR|c0=c0',"Invalid channel layout 'FL++FR'"],['pan=3 channels (FL+FR)|c0=c0',"Invalid channel layout '3 channels (FL+FR)'"],
      ['pan=65C|c0=c0','af_pan supports a maximum of 64 channels. Feel free to ask for a higher limit.'],['pan=FL+FL|c0=c0',"Output channel layout '2 channels (FL+FL)' is not supported"],
      ['pan=stereo|XX=c0','Expected out channel name, got "XX=c0"'],['pan=stereo| LFEFOOBARX=c0','Expected out channel name, got "LFEFOOBA"'],['pan=stereo|c0=c0+FL','Can not mix named and numbered channels'],
      ['pan=stereo|c2=c0','Invalid out channel name "c2=c0"'],['pan=stereo|FC=c0','Channel "FC=c0" does not exist in the chosen layout'],['pan=2C|FL=c0','Channel "FL=c0" does not exist in the chosen layout'],
      ['pan=stereo|c0=c0|c0=c1','Can not reference out channel 0 twice'],['pan=stereo|c0=c0+c0','Can not reference in channel 0 twice'],['pan=stereo|c0=c0*c1','Syntax error near "*c1"'],
      ['pan=stereo|c0=c64','Expected in channel name, got "c64"'],['pan=stereo|c0=','Expected in channel name, got ""'],['pan=stereo|c0 c0','Syntax error after channel name in "c0 c0"'],
      ['pan=mono|c0=-c0','Expected in channel name, got "-c0"'],['pan=stereo|c0=AMBI','Input channel id 1024 is not supported'],['pan=stereo|c0=UNK','Input channel id 768 is not supported'],
      ['pan=stereo|c0=UNSD','Input channel id 512 is not supported'],['pan=stereo|c0=USR5','Syntax error near "5"'],['pan=stereo|c0:c0',"No option name near 'c0'"],
      ['pan=stereo|c0=c0+c1+c2*c3+c4','Syntax error near "*c3+c4"'],
      ['pan=mono|c0=nan*c0','Non-finite pan gains are not implemented'],['pan=mono|c0=1e999*c0','Non-finite pan gains are not implemented'],['pan=mono|c0=0x1p1*c0','Unsupported pan gain syntax: 0x1p1*c0'],
      ['pan=mono|c0=1e+c0','Unsupported pan gain syntax: 1e+c0'],['pan=mono|c0=-32769*c0','pan gains above 32768 in magnitude are not implemented'],['pan=FR+FL|c0=c0','Unsupported pan output layout: FR+FL'],
      ['pan=USR3+FL|c0=c0','Unsupported pan output layout: USR3+FL'],['pan=ambisonic 0|c0=c0','Unsupported pan output layout: ambisonic 0'],['pan=2channels(FL+FR)|c0=c0','Unsupported pan output layout: 2channels(FL+FR)'],
      ['pan=7.2.3|c0=c0','pan output layouts with channels above bit 31 are not implemented: 7.2.3'],["pan='mono|c0=c0'",'Quoted or escaped pan options are not implemented'],
      ['pan=layout=mono|c0=c0','Unsupported pan option: layout'],['pan=mono|c0=c0:args=mono','Unsupported pan option: args=mono'],['pan=mono|c0=c1234567890','Unsupported pan channel index: c1234567890']
    ] as const)refuse(text,message);
  });
});
describe('pan configuration',()=>{
  it('renumbers named inputs against the input mask and leaves unspecified orders at their channel ids',()=>{
    expect(panConfiguration(step('pan=mono|c0=SL'),6,'5.1(side)')).toEqual({map:[4]});
    expect(panConfiguration(step('pan=mono|c0=0.5*SR+0.25*FL'),6,'5.1(side)')).toEqual({matrix:[[0.25,0,0,0,0,0.5]],inputMask:0x60fn,outputMask:4n});
    expect(panConfiguration(step('pan=mono|c0=0.5*BC+0.25*FL'),3,'3.0(back)')).toEqual({matrix:[[0.25,0,0.5]],inputMask:0x103n,outputMask:4n});
    expect(panConfiguration(step('pan=mono|c0=0.5*FC+0.5*FR'),2,'2 channels (FL+FC)')).toEqual({matrix:[[0,0.5]],inputMask:5n,outputMask:4n});
    // An unspecified order (-guess_layout_max 0): FL, FR, FC keep columns 0-2, SL stays at 9 beyond the inputs; the kernels see the default layout.
    expect(panConfiguration(step('pan=2C|c0=0.5*FC+0.5*SL|c1=0.25*FR'),6,'6 channels')).toEqual({matrix:[[0,0,0.5,0,0,0],[0,0.25,0,0,0,0]],inputMask:0x3fn,outputMask:3n});
    expect(panConfiguration(step('pan=stereo|c0=FC|c1=FR'),2,'stereo')).toEqual({map:[-1,1]});
  });
  it('renormalizes marked outputs over the input columns, except sums within 1e-5 of zero, and ignores the mark for pure gains',()=>{
    expect(panConfiguration(step('pan=stereo|c0<c0+3*c1|c1=0.5*c0+0.5*c1'),2,'stereo')).toEqual({matrix:[[0.25,0.75],[0.5,0.5]],inputMask:3n,outputMask:3n});
    expect(panConfiguration(step('pan=mono|c0<-2*c0+c5'),2,'stereo')).toEqual({matrix:[[-1,0]],inputMask:3n,outputMask:4n});
    expect(panConfiguration(step('pan=mono|c0<1e-6*c0'),2,'stereo')).toEqual({matrix:[[1e-6,0]],inputMask:3n,outputMask:4n});
    expect(panConfiguration(step('pan=stereo|c0<c1|c1<c0'),2,'stereo')).toEqual({map:[1,0]});
  });
  it('refuses inputs beyond 64 channels, unknown input layout names and pure maps that swresample would remix',()=>{
    const fails=(run:()=>unknown,message:string)=>{expect(run).toThrow(AudioFilterError);expect(run).toThrow(message);};
    fails(()=>panConfiguration(step('pan=mono|c0=c0'),65,'65 channels'),'af_pan supports a maximum of 64 channels. Feel free to ask for a higher limit.');
    fails(()=>panConfiguration(step('pan=mono|c0=0.5*c0'),2,'weird'),'pan input layout weird is not implemented');
    fails(()=>panConfiguration(step('pan=3.0|c0=c0|c1=c1|c2=c2'),3,'unspecified'),"pan channel mapping from unspecified to 3.0 adds swresample's automatic matrix, which is not implemented");
    fails(()=>panConfiguration(step('pan=stereo|c0=c1|c1=c0'),2,'2 channels (FL+FC)'),"pan channel mapping from 2 channels (FL+FC) to stereo adds swresample's automatic matrix, which is not implemented");
    expect(panConfiguration(step('pan=3C|c0=c2|c1=c1|c2=c0'),3,'unspecified')).toEqual({map:[2,1,0]});
    expect(panConfiguration(step('pan=stereo|c0=c1|c1=c0'),2,'2 channels')).toEqual({map:[1,0]});
  });
});
describe('pan in the chain',()=>{
  it('declares its output layout, the widest channel count and keeps every sample format (pan negotiates nothing itself)',()=>{
    const chain=compileAudioFilterChain('pan=5.1|c0=c0,pan=mono|c0=0.5*c0+0.5*c1');
    expect(chain.outputLayout).toEqual({channels:1,channelLayout:'mono',mask:4n});expect(chain.maxChannels(2)).toBe(6);expect(chain.maxChannels(8)).toBe(8);
    expect(compileAudioFilterChain('pan=FL+FC|c0=c0').outputLayout).toEqual({channels:2,channelLayout:'2 channels (FL+FC)',mask:5n});
    expect(compileAudioFilterChain('pan=3C|c0=c0').outputLayout).toEqual({channels:3,channelLayout:'3 channels',mask:null});
    expect(compileAudioFilterChain('pan=5.1|c0=c0').outputLayout?.channelLayout).toBe('unspecified');
    expect(compileAudioFilterChain('volume=0.5').outputLayout).toBeNull();
    for(const format of formats){expect(chain.negotiatedSampleFormats(format)).toEqual([format,format]);expect(chain.requiresScalarRounding(format)).toBe(compileAudioFilterChain('anull').requiresScalarRounding(format));}
    expect(chain.capabilities[0]).toMatchObject({allocatesFrames:true,reframes:false,stateless:true,rateConversion:false,flacInput:false,timeSelection:false});
    expect(()=>chain.rateBoundary('s16',8000,16000)).toThrow('pan with sample rate conversion is not implemented');
  });
  it('passes its layout to later constraints, counts, reservations and configured formats',async()=>{
    expect(()=>compileAudioFilterChain('pan=mono|c0=c0,haas').validateInputFormat({sampleRate:8000,channels:2,channelLayout:'stereo'})).toThrow('haas requires a stereo layout');
    expect(()=>compileAudioFilterChain('pan=stereo|c0=c0|c1=c0,haas').validateInputFormat({sampleRate:8000,channels:1,channelLayout:'mono'})).not.toThrow();
    expect(()=>compileAudioFilterChain('pan=FL+FC|c0=0.5*c0,haas').validateInputFormat({sampleRate:8000,channels:2,channelLayout:'stereo'})).toThrow('haas requires a stereo layout');
    const chain=compileAudioFilterChain('pan=5.1|c0=c0,aintegral');
    expect([...chain.reservations({sampleRate:8000,channels:2,sampleFormat:'dbl'})].map(entry=>entry.stateBytes)).toEqual([0n,48n]);
    expect(chain.plannedReservations({sampleRate:8000,channels:2,sampleFormat:'dbl'},{samples:100n,configuredInput:true,channels:2}).map(entry=>entry.reservation.stateBytes)).toEqual([0n,48n]);
    expect(chain.planSamples(100n,8000,{channels:2}).samples).toBe(100n);
    expect(chain.packetSections(100n,40n,8000)).toEqual([{samples:100n,span:40n}]);
    // A configured empty input reaches haas as pan's mono output and fails up front.
    const empty=(async function*():AsyncIterable<AudioFrameData>{})();
    expect(()=>compileAudioFilterChain('pan=mono|c0=c0,haas').process(empty,{maxFrameBytes:4096,inputFormat:{sampleRate:8000,channels:2,channelLayout:'stereo',sampleFormat:'flt',pts:null}})).toThrow('haas requires a stereo layout');
  });
  const specs:readonly (readonly [number,string,string?])[]=[
    [2,'pan=mono|c0=0.5*c0+0.5*c1'],[2,'pan=mono|c0=1.5*c0+1.5*c1'],[2,'pan=1c|c0=2*c0'],[2,'pan=stereo|c0=0.7*c0-0.3*c1|c1=c1'],[2,'pan=stereo|c0=c1|c1=c0'],[2,'pan=3C|c0=c0|c2=c1'],
    [2,'pan=5.1|FL=FL|FR=FR|FC<FL+FR|LFE=0.1*FL+0.1*FR|BL=0.5*FL|BR=0.5*FR'],[1,'pan=stereo|c0=c0|c1=-0.5*c0'],
    [6,'pan=stereo|FL<FL+0.5*FC+0.6*BL|FR<FR+0.5*FC+0.6*BR'],[6,'pan=stereo|c0=c0+0.707*c2+0.707*c4|c1=c1+0.707*c2+0.707*c5'],[6,'pan=mono|c0=c0+c1+c2+c3+c4+c5'],
    [6,'pan=stereo|FL<FL+0.5*FC+0.6*SL|FR<FR+0.5*FC+0.6*SR','5.1(side)'],[6,'pan=stereo|c0=0.5*c0+0.2*c2+0.3*c4|c1=0.5*c1+0.1*c2+0.3*c5'],
    [8,'pan=stereo|c0=0.3*c0+0.2*c2+0.1*c3+0.2*c4+0.2*c6|c1=0.3*c1+0.2*c2+0.1*c3+0.2*c5+0.2*c7'],[8,'pan=stereo|c0=3*c0+2*c2+c3+2*c4+2*c6|c1=3*c1+2*c2+c3+2*c5+2*c7'],[3,'pan=mono|c0=c0+c1+c2']
  ];
  it('matches a restatement of filter_frame through swresample for every format, kernel and arithmetic profile, frame by frame',async()=>{
    let compared=0;
    for(const [channels,spec,layout]of specs)for(const format of formats)for(const arithmetic of ['separate','fused'] as const){
      const chain=compileAudioFilterChain(spec),input=frame(format,channels,173,channels,layout),output=chain.apply(input,{maxFrameBytes:1<<16,arithmetic});
      const configuration=panConfiguration(chain.steps[0] as unknown as AudioPanStep,channels,input.channelLayout);
      const expected='map' in configuration?restatedMap(input,[...configuration.map]):restated(input,configuration.matrix.map(row=>[...row]),configuration.inputMask,configuration.outputMask,arithmetic);
      expect(output.sampleFormat).toBe(format);expect(output.channels).toBe(chain.outputLayout!.channels);expect(output.channelLayout).toBe(chain.outputLayout!.channelLayout);expect(output.samples).toBe(173);
      expect(same(decode(output),expected),`${spec} ${format} ${arithmetic}`).toBe(true);
      // Frame splits do not change samples: the matrix is per sample.
      const parts=[0,61,173].slice(1).map((end,index,ends)=>{const start=index?ends[index-1]!:0,width=widthOf(format),planar=format.endsWith('p');return {...input,samples:end-start,planes:input.planes.map(plane=>plane.slice(start*width*(planar?1:channels),end*width*(planar?1:channels)))};});
      const streamed:AudioFrameData[]=[];for await(const item of chain.process((async function*(){yield* parts;})(),{maxFrameBytes:1<<16,arithmetic}))streamed.push(item);
      expect(streamed.map(item=>decode(item)).reduce((all,item)=>all.map((channel,c)=>[...channel,...item[c]!])),`${spec} ${format} split`).toEqual(decode(output));
      compared++;
    }
    expect(compared).toBe(specs.length*formats.length*2);
  });
  it('returns owned planes, leaves the input untouched and honours allocation limits and cancellation',()=>{
    for(const spec of ['pan=stereo|c0=c1|c1=c1','pan=stereo|c0=0.5*c0+0.5*c1|c1=c1']){
      const input=frame('s16p',2,64),copy=input.planes.map(plane=>plane.slice()),output=compileAudioFilterChain(spec).apply(input,{maxFrameBytes:4096});
      expect(input.planes).toEqual(copy);
      for(const plane of output.planes){expect(input.planes.some(source=>source.buffer===plane.buffer)).toBe(false);}
      expect(new Set(output.planes.map(plane=>plane.byteOffset)).size).toBe(2);
      expect(()=>compileAudioFilterChain(spec).apply(input,{maxFrameBytes:255})).toThrow(/allocation limit/);
      const controller=new AbortController();controller.abort(new Error('stopped'));
      expect(()=>compileAudioFilterChain(spec).apply(input,{maxFrameBytes:4096,signal:controller.signal})).toThrow('stopped');
    }
    expect(()=>compileAudioFilterChain('pan=mono|c0=0.5*c0+0.5*c1').apply({...frame('flt',2,4),planes:[Uint8Array.from(new Uint8Array(new Float32Array([NaN,0,1,1,0,0,0,0]).buffer))]},{maxFrameBytes:4096})).toThrow('Non-finite rematrix input is not implemented');
  });
});
describe('swresample custom-matrix entry points',()=>{
  it('picks the swr_init internal format and validates maps, coefficients and dimensions',()=>{
    expect(formats.map(customRematrixInternalFormat)).toEqual(['s16p','s16p','fltp','fltp','dblp','s16p','s16p','fltp','fltp','dblp']);
    const input=frame('s16',2,8),rematrix={matrix:[[0.5,0.5]],inputMask:3n,outputMask:4n};
    expect(()=>mapAudioChannels(input,[2],{maxFrameBytes:4096,channelLayout:'mono'})).toThrow('Invalid channel map');
    expect(()=>mapAudioChannels(input,[],{maxFrameBytes:4096,channelLayout:'mono'})).toThrow('Invalid rematrix output channel count');
    expect(()=>rematrixAudioFrame(input,{...rematrix,matrix:[[0.5]]},{maxFrameBytes:4096,channelLayout:'mono'})).toThrow('Invalid rematrix coefficients');
    expect(()=>rematrixAudioFrame(input,{...rematrix,matrix:[[Infinity,0]]},{maxFrameBytes:4096,channelLayout:'mono'})).toThrow('Invalid rematrix coefficients');
    expect(()=>rematrixAudioFrame({...input,planes:[input.planes[0]!.subarray(1)]},rematrix,{maxFrameBytes:4096,channelLayout:'mono'})).toThrow('Invalid audio plane dimensions');
    expect(()=>rematrixAudioFrame(input,rematrix,{maxFrameBytes:4096,channelLayout:'mono',arithmetic:'x' as never})).toThrow('Unsupported remix arithmetic profile');
    // A u8 map writes 0x80 silence into packed and planar output alike.
    for(const format of ['u8','u8p'] as const)expect(decode(mapAudioChannels(frame(format,1,4),[-1,0],{maxFrameBytes:4096,channelLayout:'stereo'}))[0]).toEqual([128,128,128,128]);
  });
});
