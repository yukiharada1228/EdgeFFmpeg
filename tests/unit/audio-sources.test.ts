import {expect,it} from 'vitest';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {AudioSourceError,audioSourceChannelMask,parseAudioSource,sineSampling,sineTable} from '@edge-ffmpeg/avfilter';
import type {AudioSourceDefinition} from '@edge-ffmpeg/avfilter';
import {formatG,roundHalfEven} from '../../packages/avfilter/src/audio-source/options.js';

const parse=(name:string,options:string|null=null)=>parseAudioSource(name,options,'darwin-arm64');
const step=(definition:AudioSourceDefinition)=>(definition as unknown as {step:Record<string,unknown>}).step;
function refuse(name:string,options:string,failure:string,status:number|null,message?:string|RegExp):void {
 let error:unknown;
 try{parse(name,options);}catch(caught){error=caught;}
 expect(error,`${name}=${options}`).toBeInstanceOf(AudioSourceError);
 expect([(error as AudioSourceError).failure,(error as AudioSourceError).status],`${name}=${options}`).toEqual([failure,status]);
 if(message!==undefined)expect((error as Error).message).toMatch(message);
}
/** Every frame size of a fresh instance, up to `limit` frames. */
function sizes(definition:AudioSourceDefinition,limit=100000,onWarning?:(message:string)=>void):number[] {
 const instance=definition.create(onWarning),result:number[]=[];let pts=0n;
 for(let frame=instance.next();frame&&result.length<limit;frame=instance.next()){expect(frame.pts).toBe(pts);pts+=BigInt(frame.samples);result.push(frame.samples);}
 return result;
}

it('builds the fixed-point sine table like an independent restatement of make_sin_table, within one step of the exact sine',()=>{
 // Restatement with plain doubles for the integer steps that stay below 2^53, and an exact BigInt for unit2 / (k * n2).
 const halfPi=8192,ampls=4095*8,reference=new Array<number>(32768).fill(0);
 reference[halfPi]=ampls;
 for(let step=halfPi;step>1;step/=2){
  let k=65536;
  for(let i=0;i<halfPi/2;i+=step){
   const s=reference[i]!+reference[i+step]!,c=reference[halfPi-i]!+reference[halfPi-i-step]!,n2=s*s+c*c;
   for(;;){const next=Math.floor((k+Number((BigInt(ampls*ampls)*2n**32n)/(BigInt(k)*BigInt(n2)))+1)/2);if(next===k)break;k=next;}
   reference[i+step/2]=Math.floor((k*s+32767)/65536);reference[halfPi-i-step/2]=Math.floor((k*c+32768)/65536);
  }
 }
 for(let i=0;i<=halfPi;i++)reference[i]=Math.floor((reference[i]!+4)/8);
 for(let i=0;i<halfPi;i++)reference[2*halfPi-i]=reference[i]!;
 for(let i=0;i<2*halfPi;i++)reference[i+2*halfPi]=-reference[i]!|0;
 const table=sineTable();
 expect(table.length).toBe(32768);expect(Array.from(table)).toEqual(reference);
 expect([table[0],table[8192],table[16384],table[24576]]).toEqual([0,4095,0,-4095]);
 for(let i=0;i<32768;i++)expect(Math.abs(table[i]!-4095*Math.sin(2*Math.PI*i/32768)),String(i)).toBeLessThanOrEqual(1);
 expect(sineTable()).toBe(table);
});
it('advances the phase like the closed form n*dphi + floor((phi_rem0 + n*dphi_rem) / dphi_den) + 1',()=>{
 for(const [frequency,rate]of [[440,44100],[1000,48000],[220.5,48000],[0.37,44100],[12345.678,22050],[43999.9,44100],[88200.25,44100],[1e9+0.3,96000],[2.5,10],[100.000001,1000000],[440,2147483647]] as const){
  const c=sineSampling(frequency,rate),phi0=c.phiRem;
  // Initial state: phi_rem = (-den - 1) / 2 truncated toward zero, and the increment split into whole and remainder parts.
  expect(c.phi).toBe(0);expect(c.phiRem).toBe(Math.trunc((-c.dphiDen-1)/2));expect(c.dphiRem).toBeGreaterThanOrEqual(0);expect(c.dphiRem).toBeLessThan(c.dphiDen);
  expect(Math.abs((c.dphi+c.dphiRem/c.dphiDen)-(frequency%rate)*2**32/rate)).toBeLessThan(1e-3*Math.max(1,c.dphi/1e6));
  // Run the sine source and compare its samples with the closed-form phase indexed into the table.
  const source=parse('sine',`f=${frequency}:r=${rate}:d=${Math.max(0.001,2000/rate)}`).create(),table=sineTable();
  const frame=source.next()!,samples=new Int16Array(frame.samples);source.render(frame.samples,samples);
  for(let n=0;n<frame.samples;n++){
   const phi=Number(BigInt.asUintN(32,BigInt(n)*BigInt(c.dphi)+(n===0?0n:BigInt(Math.floor((phi0+n*c.dphiRem)/c.dphiDen)+1))));
   expect(samples[n],`${frequency}/${rate}/${n}`).toBe(table[phi>>>17]);
  }
 }
});
it('adds the beep for one twenty-fifth of every second at twice the table amplitude',()=>{
 const rate=8000,frequency=50,factor=7,source=parse('sine',`f=${frequency}:b=${factor}:r=${rate}:d=2.5:samples_per_frame=777`).create(),table=sineTable();
 const signal=sineSampling(frequency,rate),beep=sineSampling(frequency*factor,rate),step=(c:typeof signal)=>{c.phi=(c.phi+c.dphi)>>>0;c.phiRem+=c.dphiRem;if(c.phiRem>=0){c.phiRem-=c.dphiDen;c.phi=(c.phi+1)>>>0;}};
 let index=0,checked=0;
 for(let frame=source.next();frame;frame=source.next()){
  const samples=new Int16Array(frame.samples);source.render(frame.samples,samples);
  for(const sample of samples){
   let expected=table[signal.phi>>>17]!;step(signal);
   if(index%rate<rate/25){expected+=2*table[beep.phi>>>17]!;step(beep);}
   expect(sample).toBe(expected);index++;checked++;
  }
 }
 expect(checked).toBe(20000);
});
it('parses defaults, positional shorthand, aliases, expressions and native ranges for both sources',()=>{
 const sine=parse('sine');
 expect(step(sine)).toEqual({frequency:440,beepFactor:0,sampleRate:44100,duration:0n,samplesPerFrame:'1024'});
 expect([sine.channels,sine.channelMask,sine.sampleFormat,sine.durationSamples,sine.sampleRate]).toEqual([1,4n,'s16',null,44100]);
 // Shorthand: frequency, beep_factor, sample_rate, duration, samples_per_frame (aliases skipped).
 expect(step(parse('sine','880:2:8000:0.5:100+n'))).toEqual({frequency:880,beepFactor:2,sampleRate:8000,duration:500000n,samplesPerFrame:'100+n'});
 expect(step(parse('sine','f=1k:b=max/1e308:r=44.1k*2:d=1ms'))).toMatchObject({frequency:1000,sampleRate:88200,duration:1000n});
 expect(step(parse('sine','frequency=default*2:sample_rate=8000.5'))).toMatchObject({frequency:880,sampleRate:8000});
 expect(step(parse('sine','r=8001.5'))).toMatchObject({sampleRate:8002});
 // config_props: av_rescale(duration, rate, 1e6) to the nearest sample; a zero result is endless.
 expect(parse('sine','d=0.5').durationSamples).toBe(22050n);expect(parse('sine','d=0.000012').durationSamples).toBe(1n);expect(parse('sine','d=0.000011').durationSamples).toBe(null);expect(parse('sine','d=0.0000119').durationSamples).toBe(null);
 const nul=parse('anullsrc');
 expect(step(nul)).toEqual({channelLayout:'stereo',sampleRate:44100,nbSamples:1024,duration:-1n});
 expect([nul.channels,nul.channelMask,nul.sampleFormat,nul.durationSamples]).toEqual([2,3n,null,null]);
 expect(step(parse('anullsrc','mono:8000:100:0.02'))).toEqual({channelLayout:'mono',sampleRate:8000,nbSamples:100,duration:20000n});
 expect(parse('anullsrc','cl=5.1:r=48000:n=65535:d=0').durationSamples).toBe(0n);
 expect(parse('anullsrc','d=-0.000001').durationSamples).toBe(null);
 expect(parse('anullsrc','channel_layout=downmix').channels).toBe(2);
 refuse('sine','r=-1','range',222,"Value -1.000000 for parameter 'r' out of range [1 - 2.14748e+09]; Error applying option 'r' to filter 'sine': Result too large");
 refuse('sine','f=-1','range',222,/out of range \[0 - 1\.79769e\+308\]/);
 refuse('sine','d=-1','range',222,"Value -1.000000 for parameter 'd' out of range [0 - 9.22337e+12]; Error applying option 'd' to filter 'sine': Result too large");
 refuse('anullsrc','n=0','range',222);refuse('anullsrc','n=65536','range',222);refuse('anullsrc','d=-2','range',222,/out of range \[-1e-06 - 9\.22337e\+12\]/);
 refuse('sine','d=x','invalid',234,/as duration/);refuse('sine','f=foo(','invalid',234);refuse('sine','f=0/0','invalid',234);refuse('sine','samples_per_frame=foo(','invalid',234);
 refuse('sine','foo=1','option-not-found',8,"Error applying option 'foo' to filter 'sine': Option not found");refuse('sine','enable=1','not-implemented-in-ffmpeg',176);
 refuse('sine','1:2:3:4:5:6','invalid',234,/No option name near '6'/);refuse('sine','f=1:2','invalid',234);
 refuse('sine','threads=2','unsupported',null);refuse('sine',"f='440'",'unsupported',null);refuse('sine','samples_per_frame=st(0,5)','unsupported',null);
 refuse('sine','samples_per_frame=random(0)*9','unsupported',null);refuse('anullsrc','cl=foo','invalid',234);
});
it('reads the channel layout forms av_channel_layout_from_string accepts and refuses the unported ones',()=>{
 expect(audioSourceChannelMask('stereo')).toBe(3n);expect(audioSourceChannelMask('5.1(side)')).toBe(0x60fn);expect(audioSourceChannelMask('22.2')).toBe(0x1F80003FFFFn);
 expect(audioSourceChannelMask('FL+FR+LFE')).toBe(11n);expect(audioSourceChannelMask('FC')).toBe(4n);expect(audioSourceChannelMask('BIL+BIR')).toBe(3n<<61n);
 expect(audioSourceChannelMask('0x7')).toBe(7n);expect(audioSourceChannelMask('2')).toBe(2n);expect(audioSourceChannelMask('017')).toBe(15n);expect(audioSourceChannelMask('0xFFFFFFFFFFFFFFFF')).toBe((1n<<64n)-1n);
 for(const text of ['3c','3C','2 channels','2 channels (FL+FR)','FR+FL','FL+FL','FL@a+FR','ambisonic 1','USR3','0x10000000000000000','0','00','+3','FL+'])expect(()=>audioSourceChannelMask(text),text).toThrow(AudioSourceError);
 for(const text of ['foo','fl','0x','-3','3.5'])expect((()=>{try{audioSourceChannelMask(text);}catch(error){return (error as AudioSourceError).failure;}return 'accepted';})(),text).toBe('invalid');
 expect((()=>{try{audioSourceChannelMask('3c');}catch(error){return (error as AudioSourceError).failure;}return 'accepted';})()).toBe('unsupported');
});
it('sizes frames like activate(): nb_samples, the expression variables, lrint, the 1024 fallback and the duration cut',()=>{
 expect(sizes(parse('anullsrc','n=333:d=0.05'))).toEqual([333,333,333,333,333,333,207]);
 expect(sizes(parse('anullsrc','d=0'))).toEqual([]);
 expect(sizes(parse('anullsrc','n=7'),5)).toEqual([7,7,7,7,7]);
 expect(sizes(parse('sine','d=0.1'))).toEqual([1024,1024,1024,1024,314]);
 expect(sizes(parse('sine','d=0.05:samples_per_frame=1000+n*7'))).toEqual([1000,1007,198]);
 // pts and t: pts/10+1 stays below 1.5 for the first frames; t = pts * (1 / rate) switches the size at 0.1 s.
 expect(sizes(parse('sine','r=1000:d=0.06:samples_per_frame=pts/10+1'),4)).toEqual([1,1,1,1]);
 expect(sizes(parse('sine','r=1000:d=0.5:samples_per_frame=if(lt(t,0.1),64,100)'))).toEqual([64,64,100,100,100,72]);
 // lrint rounds half to even: TB*1000*2.5 is 2.5 -> 2, then 3.5 -> 4 for the 3.5 constant.
 expect(sizes(parse('sine','r=1000:d=0.01:samples_per_frame=TB*1000*2.5'))).toEqual([2,2,2,2,2]);
 expect(sizes(parse('sine','r=1000:d=0.01:samples_per_frame=3.5'))).toEqual([4,4,2]);
 const warnings:string[]=[];
 expect(sizes(parse('sine','d=0.05:samples_per_frame=0'),10,message=>warnings.push(message))).toEqual([1024,1024,157]);
 // The activation that ends the stream evaluates the expression too: Native prints the warning four times ("Last message repeated 3 times").
 expect(warnings).toEqual(Array(4).fill('nb samples expression evaluated to 0, defaulting to 1024'));
 // The int assignment keeps the low 32 bits of lrint: 2^32 + 64 is 64; values beyond int64 saturate on darwin-arm64 to -1.
 expect(sizes(parse('sine','d=0.01:samples_per_frame=4294967296+64'))).toEqual([64,64,64,64,64,64,57]);
 const saturated:string[]=[];sizes(parse('sine','d=0.01:samples_per_frame=1e30'),1,message=>saturated.push(message));expect(saturated[0]).toBe('nb samples expression evaluated to -1, defaulting to 1024');
 const linux:string[]=[];sizes(parseAudioSource('sine','d=0.01:samples_per_frame=1e30','linux-x64'),1,message=>linux.push(message));expect(linux[0]).toBe('nb samples expression evaluated to 0, defaulting to 1024');
});
it('formats %g like C printf and rounds llrint values half to even',()=>{
 expect([formatG(2147483647),formatG(9223372036854.775807),formatG(1.7976931348623157e308),formatG(1),formatG(-1),formatG(65535),formatG(0.000001),formatG(-0.000001),formatG(0),formatG(123456),formatG(1234567),formatG(0.0001),formatG(0.00001234)])
  .toEqual(['2.14748e+09','9.22337e+12','1.79769e+308','1','-1','65535','1e-06','-1e-06','0','123456','1.23457e+06','0.0001','1.234e-05']);
 expect([0.5,1.5,2.5,-0.5,-1.5,2.4999,2.5001,-2.5].map(roundHalfEven)).toEqual([0,2,2,0,-2,2,3,-2]);
});
it('writes native-shaped WAV bytes from the backend and refuses unbounded, conversion and graph forms before opening output',async()=>{
 const files=new Map<string,Uint8Array>();let opens=0;
 const filesystem={async openRead():Promise<never>{throw new Error('no input');},async openWrite(path:string){opens++;const chunks:Uint8Array[]=[];return {async write(chunk:Uint8Array){chunks.push(chunk.slice());},async commit(){files.set(path,Buffer.concat(chunks));},async abort(){}};}};
 const ffmpeg=new FFmpeg({backend:createMediaBackend(),budget:{maxResidentBytes:1<<22,maxBufferBytes:1<<16,maxPendingPackets:2,maxCpuTimeMs:10000},filesystem:filesystem as never});
 const result=await ffmpeg.exec(['-filter_complex','sine=f=1000:r=8000:d=0.25','-bitexact','/out.wav']);
 expect(result.exitCode,JSON.stringify(result.diagnostics)).toBe(0);expect(result.outputs).toEqual(['/out.wav']);
 const wav=Buffer.from(files.get('/out.wav')!);
 expect(wav.length).toBe(44+2000*2);expect(wav.toString('latin1',0,4)).toBe('RIFF');expect(wav.readUInt16LE(22)).toBe(1);expect(wav.readUInt32LE(24)).toBe(8000);expect(wav.readUInt32LE(40)).toBe(4000);
 // 1000 Hz at 8000 Hz is exactly 2^29 per sample: an eight-sample period through table entries 0, 4096, 8192, ...
 const table=sineTable();for(let n=0;n<2000;n++)expect(wav.readInt16LE(44+2*n)).toBe(table[(n*4096)%32768]);
 const silent=await ffmpeg.exec(['-filter_complex','anullsrc=cl=mono:r=8000','-t','0.01','-c:a','pcm_u8','-bitexact','/silent.wav']);
 expect(silent.exitCode).toBe(0);expect(Array.from(files.get('/silent.wav')!.subarray(44))).toEqual(Array(80).fill(0x80));
 opens=0;
 for(const [args,code]of [[['-filter_complex','sine'],'unsupported-command'],[['-filter_complex','sine=d=1','-ar','8000'],'unsupported-command'],[['-filter_complex','sine=d=1','-ac','2'],'unsupported-command'],
  [['-filter_complex','sine=d=1,volume=2'],'unsupported-filter'],[['-filter_complex','sine=d=1;sine=d=1'],'unsupported-command'],[['-filter_complex','sine@s=d=1'],'unsupported-command'],[['-filter_complex','sine=d=1','-map','[a]','-map','[b]'],'unsupported-command'],
  [['-filter_complex','sine=d=1','-af','volume=2'],'unsupported-command'],[['-filter_complex','sine=d=1','-c:a','aac'],'unsupported-command'],[['-filter_complex','sine=d=1','-loglevel','error'],'unsupported-command'],
  [['-filter_complex','sine=d=1','-an'],'unsupported-command'],[['-filter_complex','sine=d=1','/second.wav'],'unsupported-command'],[['-filter_complex','sine=d=1','-filter_complex','anullsrc'],'unsupported-command']] as const){
  const refused=await ffmpeg.exec([...args,'/refused.wav']);
  expect([refused.exitCode,refused.diagnostics.at(-1)?.code],args.join(' ')).toEqual([1,code]);
 }
 expect(opens).toBe(0);
 // Cancellation stops before publication.
 const controller=new AbortController();controller.abort();
 const cancelled=await ffmpeg.exec(['-filter_complex','sine=d=1','/cancelled.wav'],{signal:controller.signal});expect(cancelled.exitCode).toBe(1);expect(files.has('/cancelled.wav')).toBe(false);
});
