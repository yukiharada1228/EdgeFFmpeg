import {describe,expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {AudioFilterError,AudioTimestampRefusal,compileAudioFilterChain,parseAudioSetPts,setAudioPts,splitAudioFilterChain} from '@edge-ffmpeg/avfilter';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {evaluateExpression} from '@edge-ffmpeg/avutil';
import type {AudioFrameData,MediaPacket} from '@edge-ffmpeg/avutil';
import {nativeToken} from '../../packages/avfilter/src/audio/asetpts.js';
import {checkRetimedFrames,limitAudioFrames,refuseConvertedTimestampOverflow,retimedOutputMode,retimedPackets} from '../../packages/avformat/src/retimed-output.js';
import {reachesRecordingTime} from '../../packages/avformat/src/clocked-output.js';

function frame(samples:number,pts:bigint|null,rate=8000):AudioFrameData {
 return {sampleRate:rate,channels:1,channelLayout:'mono',sampleFormat:'s16',samples,planes:[new Uint8Array(samples*2)],pts:pts===null?null:{value:pts,timeBase:{num:1n,den:BigInt(rate)}}};
}
async function* frames(...items:AudioFrameData[]){yield* items;}
async function timestamps(stream:AsyncIterable<AudioFrameData>){const result:(bigint|null)[]=[];for await(const item of stream)result.push(item.pts?.value??null);return result;}
const retime=(expression:string,...items:AudioFrameData[])=>timestamps(setAudioPts(parseAudioSetPts(`asetpts=${expression}`),frames(...items)));

describe('asetpts syntax',()=>{
 it('tokenizes like av_get_token: escapes, quotes and unquoted trailing whitespace',()=>{
  expect(nativeToken("  a\\,b 'c,d' e  ",0,',')).toEqual({token:'a,b c,d e',end:16});
  expect(nativeToken("x ' '  ,y",0,',')).toEqual({token:'x  ',end:7});
  expect(nativeToken("'open",0,',')).toEqual({token:'open',end:5});
  expect(splitAudioFilterChain("volume=0.5,asetpts='if(gt(N,0),PTS,0)',asetpts=max(PTS\\,0)")).toEqual(['volume=0.5',"asetpts='if(gt(N,0),PTS,0)'",'asetpts=max(PTS\\,0)']);
 });
 it('parses the expr shorthand, explicit keys, last-wins overrides and both quoting levels',()=>{
  const cases:[string,string][]=[['asetpts','PTS'],['asetpts=','PTS'],['asetpts=PTS-STARTPTS','PTS-STARTPTS'],['asetpts=expr=N/SR/TB','N/SR/TB'],['asetpts= expr = N ','N'],
   ['asetpts=PTS:expr=N','N'],['asetpts=expr=N:expr=PTS+1','PTS+1'],["asetpts='if(gt(N,0),PTS,0)'",'if(gt(N,0),PTS,0)'],['asetpts=max(PTS\\,0)','max(PTS,0)'],["asetpts=expr=\\'min(PTS\\,1)\\'","min(PTS,1)"],['asetpts=PTS:','PTS']];
  for(const [text,expression]of cases)expect(parseAudioSetPts(text),text).toEqual({name:'asetpts',expression});
  expect(Object.isFrozen(parseAudioSetPts('asetpts=N'))).toBe(true);
  expect(compileAudioFilterChain("atrim=end=1,asetpts='max(PTS-5,0)',volume=0.5").steps.map(step=>step.name)).toEqual(['atrim','asetpts','volume']);
 });
 it('accepts the generic AVFilterContext options in plain form and refuses their expression forms',()=>{
  for(const text of ['asetpts=PTS*2:threads=1','asetpts=PTS*2:thread_type=slice','asetpts=PTS*2:extra_hw_frames=1','asetpts=threads=auto:expr=N','asetpts=PTS*2:extra_hw_frames=-1:threads=0:thread_type=0'])
   expect(parseAudioSetPts(text).expression,text).toBe(text.includes('expr=N')?'N':'PTS*2');
  expect(()=>parseAudioSetPts('asetpts=PTS:threads=1+1')).toThrow(AudioTimestampRefusal);
  expect(()=>parseAudioSetPts('asetpts=PTS:thread_type=+slice')).toThrow("asetpts generic option thread_type value '+slice' is not implemented");
  for(const [text,message]of [['asetpts=PTS:enable=1',"Timeline ('enable' option) is not supported with filter asetpts"],['asetpts=PTS:threads=-1','Value -1 for asetpts option threads out of range [0 - 2147483647]'],['asetpts=PTS:extra_hw_frames=-2','Value -2 for asetpts option extra_hw_frames out of range [-1 - 2147483647]']] as const){
   expect(()=>parseAudioSetPts(text),text).toThrow(new AudioFilterError(message));
  }
 });
 it('fails invalid syntax and refuses unimplemented expressions with explicit messages',()=>{
  const invalid:[string,string][]=[['asetpts=PTS:N',"No asetpts option name near 'N'"],['asetpts=foo=1','Unsupported asetpts option: foo'],['asetpts=FOO',"Undefined constant or unknown function 'FOO' in asetpts expression 'FOO'"],['asetpts=PTS+',"Invalid asetpts expression 'PTS+'"],['asetpts=(PTS',"Invalid asetpts expression '(PTS'"],['asetptsx','Unsupported audio filter: asetptsx']];
  for(const [text,message]of invalid){expect(()=>parseAudioSetPts(text),text).toThrow(new AudioFilterError(message));let refusal=false;try{parseAudioSetPts(text);}catch(error){refusal=error instanceof AudioTimestampRefusal;}expect(refusal,text).toBe(false);}
  const refused:[string,string][]=[['asetpts=RTCTIME','The nondeterministic asetpts variable RTCTIME is not implemented'],['asetpts=RTCSTART','The nondeterministic asetpts variable RTCSTART is not implemented'],['asetpts=NAN','Non-finite asetpts expression literals are not implemented'],['asetpts=inf','Non-finite asetpts expression literals are not implemented'],
   ['asetpts=PTS^2','The asetpts expression operator ^ is not implemented'],['asetpts=0x10','Hexadecimal asetpts expression numbers are not implemented'],['asetpts=-3dB','dB asetpts expression numbers are not implemented'],
   ...['sin','exp','log','pow','mod','st','ld','random','time','print','while','lerp','gcd','bitand','hypot','atan2','taylor','root'].map(name=>[`asetpts=${name}(PTS)`,`The asetpts expression function ${name}() is not implemented`] as [string,string]),
   ['asetpts=PTS[x]',"asetpts with filter graph syntax near '[x]' is not implemented"],[`asetpts=${'PTS+'.repeat(70)}1`,'asetpts expressions longer than 256 characters are not implemented'],[`asetpts=${'1+'.repeat(80)}1`,"exceeds the implemented expression size bound"]];
  for(const [text,message]of refused){expect(()=>parseAudioSetPts(text),text).toThrow(AudioTimestampRefusal);expect(()=>parseAudioSetPts(text),text).toThrow(message);}
 });
});
describe('asetpts timestamps',()=>{
 it('evaluates the audio setpts variables per frame on the 1/sample_rate link time base',async()=>{
  const input=()=>[frame(4,10n),frame(6,14n),frame(3,40n)];
  expect(await retime('PTS-STARTPTS',...input())).toEqual([0n,4n,30n]);
  expect(await retime('N',...input())).toEqual([0n,4n,10n]);
  expect(await retime('NB_CONSUMED_SAMPLES+1000*S',...input())).toEqual([4000n,6004n,3010n]);
  expect(await retime('NB_SAMPLES+SR+SAMPLE_RATE+INTERLACED',...input())).toEqual([16004n,16006n,16003n]);
  expect(await retime("'if(isnan(PREV_INPTS),-1,PREV_INPTS*100+PREV_OUTPTS)'",...input())).toEqual([-1n,999n,2399n]);
  expect(await retime("'if(isnan(FR)*isnan(FRAME_RATE),STARTT/TB+T_CHANGE*0,1)'",...input())).toEqual([10n,10n,10n]);
  // T is PTS times the double 1/SR (TS2T), so T*SR need not be PTS; D2TS truncates toward zero.
  expect(await retime('T*SR',frame(1,43n))).toEqual([BigInt(Math.trunc(43*(1/8000)*8000))]);
  expect(await retime('N/SR/TB',frame(43,0n),frame(1,43n))).toEqual([0n,42n]);
  expect(await retime('-PTS/3',frame(1,5n))).toEqual([-1n]);
  expect(await retime("'round(PTS/2)+trunc(-2.5)+ceil(0.1)+floor(-0.1)+abs(-1)+sqrt(4)+sgn(-3)+not(0)+eq(1,1)'",frame(1,5n))).toEqual([3n-2n+1n-1n+1n+2n-1n+1n+1n]);
  // A missing input timestamp leaves STARTPTS unset until a timestamped frame arrives.
  expect(await retime("'if(isnan(PTS),7,STARTPTS)'",frame(2,null),frame(2,9n))).toEqual([7n,9n]);
  // Timestamps on other time bases are converted to whole samples first.
  expect(await timestamps(setAudioPts(parseAudioSetPts('asetpts=PTS'),frames({...frame(2,0n),pts:{value:3n,timeBase:{num:1n,den:1000n}}})))).toEqual([24n]);
 });
 it('keeps samples, planes and boundaries and only replaces the timestamp',async()=>{
  const source=frame(5,3n),[output]=await (async()=>{const list:AudioFrameData[]=[];for await(const item of setAudioPts(parseAudioSetPts('asetpts=PTS+1'),frames(source)))list.push(item);return list;})();
  expect(output!.planes[0]).toBe(source.planes[0]);expect([output!.samples,output!.pts]).toEqual([5,{value:4n,timeBase:{num:1n,den:8000n}}]);
 });
 it('refuses timestamp results Native would turn into AV_NOPTS_VALUE or saturate',async()=>{
  await expect(retime('PTS/0*0',frame(1,0n))).rejects.toThrow(new AudioTimestampRefusal('asetpts results without a timestamp (NaN) are not implemented'));
  await expect(retime('PREV_OUTPTS',frame(1,0n))).rejects.toThrow(AudioTimestampRefusal);
  await expect(retime('PTS+1e19',frame(1,0n))).rejects.toThrow('asetpts results beyond the signed 64-bit timestamp range are not implemented');
  await expect(retime('-9223372036854775808',frame(1,0n))).rejects.toThrow('beyond the signed 64-bit');
  await expect(timestamps(setAudioPts(parseAudioSetPts('asetpts=PTS'),frames({...frame(2,0n),pts:{value:1n,timeBase:{num:1n,den:16000n}}})))).rejects.toThrow('asetpts on timestamps that are not whole samples is not implemented');
  await expect(retime('PTS',frame(1,0n),frame(1,1n,16000))).rejects.toThrow('Changing asetpts input sample rate');
 });
 it('rounds like C round() in the shared expression engine',()=>{
  const value=(text:string)=>evaluateExpression(text,{numericProfile:'darwin-arm64'});
  expect([value('round(0.49999999999999994)'),value('round(2.5)'),value('round(-2.5)'),value('round(4503599627370497)'),value('round(-0.4)')]).toEqual([0,3,-3,4503599627370497,-0]);
 });
});
describe('asetpts chains',()=>{
 it('is a clocked, retiming, metadata-only step beside stateless rate-preserving filters only',()=>{
  const chain=compileAudioFilterChain('atrim=start=0.1,asetpts=PTS-STARTPTS,volume=0.5');
  expect([chain.clocked,chain.retimes,compileAudioFilterChain('atrim=start=0.1').retimes]).toEqual([true,true,false]);
  expect(chain.planSamples(3001n,8000,{origin:0n,configuredInput:true,channels:2}).samples).toBe(2201n);
  expect(compileAudioFilterChain('asetpts=PTS*2').negotiatedSampleFormats('dblp')).toEqual(['dblp']);
  for(const other of ['asetnsamples=4','apad=pad_len=1','adelay=1S','asetrate=16000'])for(const description of [`${other},asetpts`,`asetpts,${other}`])
   expect(()=>compileAudioFilterChain(description),description).toThrow(new AudioFilterError(`asetpts with the ${other.split('=')[0]} filter is not implemented`));
  expect(()=>compileAudioFilterChain('asetpts').rateBoundary('s16',8000,16000)).toThrow('asetpts with sample rate conversion is not implemented');
  expect([...compileAudioFilterChain('asetpts').reservations({sampleRate:8000,channels:2,sampleFormat:'s16'})]).toEqual([{frames:0,buffers:[],stateBytes:256n}]);
 });
});
describe('retimed output',()=>{
 it('classifies how each output format uses packet timestamps',()=>{
  expect([retimedOutputMode('framecrc','pcm_s16le'),retimedOutputMode('s16le','pcm_s16le'),retimedOutputMode('f32le','pcm_f32le'),retimedOutputMode('wav','pcm_s16le'),retimedOutputMode('wav','pcm_u8'),retimedOutputMode('wav','pcm_f32le'),retimedOutputMode('wav','pcm_mulaw'),retimedOutputMode('aiff','pcm_s16be'),retimedOutputMode('au','pcm_s16be'),...['md5','crc','hash','streamhash'].map(format=>retimedOutputMode(format,'pcm_s16le'))])
   .toEqual(['framecrc','samples','samples','samples','samples','contiguous','contiguous','contiguous','contiguous','samples','samples','samples','samples']);
 });
 it('applies the AVFMT_TS_NONSTRICT DTS fix-up for framecrc and restamps sample-position muxers from zero',async()=>{
  const packet=(pts:bigint,duration:bigint):MediaPacket=>({streamIndex:0,data:new Uint8Array(Number(duration)*2),pts,dts:pts,duration,timeBase:{num:1n,den:8000n},flags:1});
  async function* packets(){yield packet(100n,4n);yield packet(50n,4n);yield packet(100n,4n);yield packet(300n,2n);yield packet(-7n,2n);}
  const collect=async(mode:'framecrc'|'samples')=>{const result:[bigint|null,bigint|null][]=[];for await(const item of retimedPackets(packets(),mode))result.push([item.pts,item.dts]);return result;};
  expect(await collect('framecrc')).toEqual([[100n,100n],[100n,100n],[100n,100n],[300n,300n],[300n,300n]]);
  expect(await collect('samples')).toEqual([[0n,0n],[4n,4n],[8n,8n],[12n,12n],[14n,14n]]);
 });
 it('keeps frames whose recording-time rescale overflows int64, as av_compare_ts does',()=>{
  // floor(pts*1e6/rate) > INT64_MAX makes av_rescale_rnd return INT64_MIN, which compares before every end.
  const limit=(1n<<63n)-1n,edge=limit*8000n/1000000n;
  expect([reachesRecordingTime(1600n,8000n,200000n),reachesRecordingTime(1599n,8000n,200000n),reachesRecordingTime(-5n,8000n,0n)]).toEqual([true,false,false]);
  expect([reachesRecordingTime(edge,8000n,200000n),reachesRecordingTime(edge+1n,8000n,200000n),reachesRecordingTime(800000000000000000n,44100n,500000n)]).toEqual([true,false,false]);
 });
 it('refuses timestamps whose aresample rescale overflows only before an automatic conversion',async()=>{
  const big=((1n<<63n)-1n)/8000n;
  expect(await timestamps(refuseConvertedTimestampOverflow(frames(frame(4,big),frame(4,-big)),true))).toEqual([big,-big]);
  expect(await timestamps(refuseConvertedTimestampOverflow(frames(frame(4,big+1n)),false))).toEqual([big+1n]);
  await expect(timestamps(refuseConvertedTimestampOverflow(frames(frame(4,0n),frame(4,-big-1n)),true))).rejects.toMatchObject({code:'unsupported-filter'});
 });
 it('refuses gaps, overlaps and reordering only where the container writes timestamps',async()=>{
  const gapped=()=>frames(frame(4,10n),frame(4,20n));
  await expect(timestamps(checkRetimedFrames(gapped(),'contiguous','wav'))).rejects.toThrow('asetpts timestamps with gaps, overlaps or reordering are not implemented for wav output');
  expect(await timestamps(checkRetimedFrames(gapped(),'samples','wav'))).toEqual([10n,20n]);
  expect(await timestamps(checkRetimedFrames(frames(frame(4,10n),frame(4,14n)),'contiguous','aiff'))).toEqual([10n,14n]);
  const refusal=async function*(){yield frame(1,0n);throw new AudioTimestampRefusal('refused');};
  await expect(timestamps(checkRetimedFrames(refusal(),'framecrc','framecrc'))).rejects.toMatchObject({code:'unsupported-filter',message:'refused'});
  expect(await timestamps(limitAudioFrames(frames(frame(1,0n),frame(1,1n),frame(1,2n)),2n))).toEqual([0n,1n]);
  expect(await timestamps(limitAudioFrames(frames(frame(1,0n)),0n))).toEqual([]);
 });
 it('refuses PCM Native frames beyond the buffer budget before opening output',async()=>{
  const input=new Uint8Array(4000*4);let opens=0;
  const ffmpeg=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:1<<20,maxBufferBytes:1024,maxPendingPackets:2,maxCpuTimeMs:10000},filesystem:{async openRead(){return {size:BigInt(input.length),async readAt(offset,length){return input.subarray(Number(offset),Number(offset)+length);}};},async openWrite(){opens++;throw new Error('must not open');}}});
  const result=await ffmpeg.exec(['-f','s16le','-ar','8000','-ac','2','-i','/in.raw','-af','asetpts=PTS-STARTPTS','-f','s16le','/out.raw']);
  expect([result.exitCode!==0,result.diagnostics[0]?.code,opens]).toEqual([true,'resource-budget',0]);
  expect(result.diagnostics[0]?.message).toBe('asetpts requires Native input frames within the PCM memory plan');
 });
});
