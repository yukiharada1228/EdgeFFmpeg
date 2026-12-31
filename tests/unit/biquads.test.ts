import {expect,it} from 'vitest';
import {AudioFilterError,audioFilterCapabilities,compileAudioFilterChain} from '@edge-ffmpeg/avfilter';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {BiquadsEngine,biquadsCoefficients,biquadsKernel,biquadsPrecision,biquadsSelectedChannels} from '../../packages/avfilter/src/audio/biquads.js';
import type {BiquadsKernel,BiquadsStep} from '../../packages/avfilter/src/audio/biquads.js';
import {everyLibmOutcome,fusedMultiplyAddDouble,fusedMultiplyAddFloat,libmCandidates,libmErrorBound,libmReference} from '../../packages/avfilter/src/audio/biquads-math.js';
import type {LibmCalls} from '../../packages/avfilter/src/audio/biquads-math.js';
const step=(text:string)=>compileAudioFilterChain(text).steps[0] as unknown as BiquadsStep;
const refuse=(text:string,message:string|RegExp)=>{expect(()=>compileAudioFilterChain(text),text).toThrow(AudioFilterError);expect(()=>compileAudioFilterChain(text),text).toThrow(message);};
let seed=0x2545f491;const random=()=>{seed=(Math.imul(seed,1103515245)+12345)>>>0;return seed/2**32;};
it('parses defaults, positional shorthand, aliases, constants and AV_OPT_TYPE_DOUBLE expressions',()=>{
 expect(step('highpass')).toMatchObject({name:'highpass',frequency:3000,widthType:3,width:0.707,poles:2,mix:1,channels:'all',normalize:false});
 expect(step('lowpass')).toMatchObject({frequency:500,width:0.707,poles:2});
 expect(step('equalizer')).toMatchObject({frequency:0,width:1,gain:0,widthType:3});
 expect(step('bass')).toMatchObject({frequency:100,width:0.5,poles:2});expect(step('treble')).toMatchObject({frequency:3000,width:0.5});
 expect(step('allpass')).toMatchObject({frequency:3000,width:0.707,order:2});expect(step('bandpass')).toMatchObject({frequency:3000,width:0.5,csg:false});
 expect(step('biquad')).toMatchObject({oa:[1,0,0],ob:[0,0,0],widthType:0});
 // Shorthand follows AVOption order without aliases or constants: equalizer is frequency, width_type, width, gain, mix, ...
 expect(step('equalizer=1000:o:2:-6:0.5')).toMatchObject({frequency:1000,widthType:2,width:2,gain:-6,mix:0.5});
 expect(step('allpass=500:h:30:0.8:FL:1:1')).toMatchObject({frequency:500,widthType:1,width:30,mix:0.8,channels:'FL',normalize:true,order:1});
 expect(step('biquad=1:-0.5:0.2:0.3:0.2:0.1')).toMatchObject({oa:[1,-0.5,0.2],ob:[0.3,0.2,0.1]});
 expect(step('lowpass=f=1k:w=default:t=k:p=1:m=max/4:n=yes:c=stereo:a=di:r=auto:b=0')).toMatchObject({frequency:1000,width:0.707,widthType:5,poles:1,mix:0.25,normalize:true,channels:'stereo'});
 expect(step('highpass=frequency=2*500:width_type=s:width=0.5:poles=2:mix=1:channels=FL+FC:normalize=off:transform=di:precision=auto:blocksize=0')).toMatchObject({frequency:1000,widthType:4,width:0.5,channels:'FL+FC',normalize:false});
 expect(step('tiltshelf=g=max')).toMatchObject({gain:900});expect(step('bandpass=csg=1:n=')).toMatchObject({csg:true,normalize:false});
 // A later key wins; the empty option list keeps the defaults.
 expect(step('lowpass=f=100:f=200')).toMatchObject({frequency:200});expect(step('lowpass=')).toMatchObject({frequency:500});
 expect(Object.isFrozen(step('biquad'))&&Object.isFrozen(step('biquad').oa)).toBe(true);
});
it('refuses unimplemented options and native range errors before output',()=>{
 for(const value of ['dii','tdi','tdii','latt','svf','zdf','1'])refuse(`highpass=transform=${value}`,'highpass transform types other than di are not implemented');
 refuse('lowpass=a=zdf','lowpass transform types other than di are not implemented');
 for(const value of ['s16','s32','f32','f64','0'])refuse(`equalizer=precision=${value}`,'equalizer precision other than auto is not implemented');
 refuse('bass=b=64','bass blocksize is not implemented');refuse('biquad=blocksize=1','biquad blocksize is not implemented');
 refuse('allpass=blocksize=0','Unsupported allpass option: blocksize');
 refuse('highpass=enable=gt(t\\,1)',/Quoted or escaped highpass options are not implemented/);refuse('highpass=enable=1','highpass timeline enable is not implemented');
 refuse('lowpass=threads=2','lowpass option threads is not implemented');refuse('lowpass=foo=1','Unsupported lowpass option: foo');refuse('lowpass=h=1','Unsupported lowpass option: h');
 refuse('highpass=1:q:0.7:2:1:all:0:di:auto:0:7',/No option name near '7' in highpass/);
 refuse('highpass=f=-1','Value -1 for highpass frequency is out of range [0 - 999999]');refuse('highpass=w=100000','Value 100000 for highpass width is out of range [0 - 99999]');
 refuse('equalizer=g=901','Value 901 for equalizer gain is out of range [-900 - 900]');refuse('lowpass=m=1.5','Value 1.5 for lowpass mix is out of range [0 - 1]');
 refuse('lowpass=p=3','Value 3 for lowpass poles is out of range [1 - 2]');refuse('lowpass=t=0','Value 0 for lowpass width_type is out of range [1 - 5]');
 refuse('allpass=o=0','Value 0 for allpass order is out of range [1 - 2]');refuse('biquad=a1=3000000000','Value 3000000000 for biquad a1 is out of range [-2147483648 - 2147483647]');
 refuse('lowpass=p=1+1',"Only constants and decimal integers are implemented for lowpass poles: '1+1'");refuse('lowpass=t=x',"Only constants and decimal integers are implemented for lowpass width_type: 'x'");
 refuse('lowpass=f=abc',/^Invalid lowpass frequency value 'abc'/);refuse('lowpass=f=0/0',"Invalid lowpass frequency value '0/0': nan result");
 refuse('lowpass=n=2',"Invalid lowpass normalize value '2'");refuse('lowpass=n=auto',"Invalid lowpass normalize value 'auto'");
 refuse("lowpass=f='100'",'Quoted or escaped lowpass options are not implemented');
 for(const value of ['FL|FR','3c','0x3','FL@x','AMBI0','USR3','FL+','2 channels (FL+FR)'])refuse(`highpass=c=${value}`,`Unsupported biquad channels value '${value}': only all, a standard layout name or a '+' list of standard channel names is implemented`);
});
it('negotiates the native picks, declares its capabilities and state, and refuses rate conversion and stateless use',()=>{
 const chain=compileAudioFilterChain('highpass=f=200',{outputSampleFormat:'s16'});
 expect((['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp'] as const).map(format=>chain.negotiatedSampleFormats(format)[0])).toEqual(['s16p','s16p','s32p','fltp','dblp','s16p','s16p','s32p','fltp','dblp']);
 expect(compileAudioFilterChain('highpass,volume=0.5',{outputSampleFormat:'s16'}).negotiatedSampleFormats('s16')).toEqual(['fltp','flt']);
 expect(compileAudioFilterChain('aformat=sample_fmts=fltp,lowpass',{outputSampleFormat:'s16'}).negotiatedSampleFormats('s16')).toEqual(['fltp','fltp']);
 expect([chain.nativeFormatLists,chain.reframes,chain.has('generatesOutput'),chain.capabilities[0]!.stateless,chain.capabilities[0]!.rateConversion,audioFilterCapabilities(chain.steps[0]!).flacInput]).toEqual([true,true,false,false,false,false]);
 expect(()=>chain.rateBoundary('s16',8000,16000)).toThrow(/^highpass with sample rate conversion is not implemented$/);
 expect(()=>chain.apply({sampleRate:8000,channels:1,channelLayout:'mono',sampleFormat:'s16',samples:1,planes:[new Uint8Array(2)],pts:null},{maxFrameBytes:64})).toThrow('highpass requires stream processing');
 expect([...chain.reservations({sampleRate:44100,channels:6,sampleFormat:'s16'})]).toEqual([{frames:1,buffers:[],stateBytes:192n}]);
 expect(chain.outputSamples(1000n,8000)).toBe(1000n);
 // The working format reaches reserve(): float coefficients exist here, binary64 ones depend on libm rounding.
 const ambiguous=compileAudioFilterChain('highpass',{outputSampleFormat:'s32'});
 expect([...ambiguous.reservations({sampleRate:44100,channels:2,sampleFormat:'s16'})]).toHaveLength(1);
 expect(()=>[...ambiguous.reservations({sampleRate:44100,channels:2,sampleFormat:'s32'})]).toThrow('highpass coefficients at 44100 Hz in double precision depend on the rounding of the platform libm, which is not reproduced');
 expect([...compileAudioFilterChain('biquad=b0=0.5:a1=-0.25').reservations({sampleRate:44100,channels:2,sampleFormat:'dbl'})]).toEqual([{frames:1,buffers:[],stateBytes:64n}]);
 // Constraints: a native layout is required, and the selection is resolved against it.
 expect(()=>chain.validateInputFormat({sampleRate:8000,channels:2,channelLayout:'2 channels'})).toThrow("highpass requires a native channel layout, got '2 channels'");
 expect(()=>chain.validateInputFormat({sampleRate:8000,channels:9,channelLayout:'unspecified'})).toThrow("highpass requires a native channel layout, got 'unspecified'");
 expect(()=>chain.validateInputFormat({sampleRate:8000,channels:2,channelLayout:'stereo'})).not.toThrow();
});
it('selects channels by their ids in the input layout',()=>{
 expect(biquadsSelectedChannels(step('highpass=c=FL'),2,'stereo')).toEqual([true,false]);
 expect(biquadsSelectedChannels(step('highpass=c=FC+LFE'),6,'unspecified')).toEqual([false,false,true,true,false,false]);
 expect(biquadsSelectedChannels(step('highpass=c=stereo'),6,'unspecified')).toEqual([true,true,false,false,false,false]);
 expect(biquadsSelectedChannels(step('highpass=c=FC'),1,'mono')).toEqual([true]);expect(biquadsSelectedChannels(step('highpass=c=FL'),1,'mono')).toEqual([false]);
 expect(biquadsSelectedChannels(step('highpass=c=BC'),3,'3.0(back)')).toEqual([false,false,true]);
 expect(biquadsSelectedChannels(step('highpass=c=FC'),2,'2 channels (FL+FC)')).toEqual([false,true]);
 expect(biquadsSelectedChannels(step('highpass'),6,'5.1(side)')).toEqual(new Array(6).fill(true));
 expect(()=>biquadsSelectedChannels(step('highpass'),3,'5.1')).toThrow("highpass channel layout '5.1' does not have 3 channels");expect(()=>biquadsSelectedChannels(step('highpass'),3,'stereo')).toThrow("highpass requires a native channel layout, got 'stereo'");
});
/** Independent restatement of config_filter for one libm: the fused sites spelled with the exact BigInt fusedMultiplyAdd. */
function restated(s:BiquadsStep,rate:number,libm:LibmCalls):{bypass:boolean;a:number[];b:number[]}{
 const fma=(x:number,y:number,z:number)=>fusedMultiplyAdd(x,y,z,53),M_PI=3.141592653589793,M_PI_4=0.7853981633974483,M_LOG2_10=3.32192809488736234787;
 const gain=s.gain*((s.name==='tiltshelf'?1:0)+1),A=libm.exp2(M_LOG2_10*(gain/40)),w0=2*M_PI*s.frequency/rate;
 if(s.name!=='biquad'&&(w0>M_PI||w0<=0||s.width<=0))return {bypass:true,a:[1,0,0],b:[1,0,0]};
 const alpha=[()=>0,()=>libm.sin(w0)/(2*s.frequency/s.width),()=>libm.sin(w0)*libm.sinh(Math.log(2)/2*s.width*w0/libm.sin(w0)),()=>libm.sin(w0)/(2*s.width),()=>libm.sin(w0)/2*Math.sqrt(fma(A+1/A,1/s.width-1,2)),()=>libm.sin(w0)/(2*s.frequency/(s.width*1000))][s.widthType]!();
 let beta=2*Math.sqrt(A),a:number[]=[],b:number[]=[];const c=libm.cos(w0);
 const shelf1=(high:boolean)=>{const A1=libm.exp2(M_LOG2_10*(gain/20)),ro=(high?1:-1)*libm.sin(w0/2-M_PI_4)/(high?libm.sin(w0/2+M_PI_4):-libm.sin(-M_PI_4-w0/2)),n=(A1+1)/(A1-1),alpha1=A1===1?0:n-(n>0?1:-1)*Math.sqrt(fma(n,n,-1)),beta0=fma(1-A1,alpha1,1+A1)*0.5,beta1=fma(1+A1,alpha1,1-A1)*0.5;
  a=[fma(ro,alpha1,1),high?ro+alpha1:-ro-alpha1,0];b=[fma(ro,beta1,beta0),high?fma(ro,beta0,beta1):-fma(ro,beta0,beta1),0];};
 switch(s.name){
  case 'biquad':a=[...s.oa];b=[...s.ob];break;
  case 'equalizer':a=[1+alpha/A,-2*c,1-alpha/A];b=[fma(alpha,A,1),-2*c,fma(-alpha,A,1)];break;
  case 'bass':case 'lowshelf':case 'tiltshelf':
   if(s.name==='bass')beta=Math.sqrt(fma(-(A-1),A-1,fma(A,A,1)));
   if(s.poles===1)shelf1(false);
   else{a=[fma(beta,alpha,fma(A-1,c,A+1)),-2*fma(A+1,c,A-1),fma(-beta,alpha,fma(A-1,c,A+1))];b=[A*fma(beta,alpha,fma(-(A-1),c,A+1)),2*A*fma(-(A+1),c,A-1),A*fma(-beta,alpha,fma(-(A-1),c,A+1))];}
   break;
  case 'treble':case 'highshelf':
   if(s.name==='treble')beta=Math.sqrt(fma(-(A-1),A-1,fma(A,A,1)));
   if(s.poles===1)shelf1(true);
   else{a=[fma(beta,alpha,fma(-(A-1),c,A+1)),2*fma(-(A+1),c,A-1),fma(-beta,alpha,fma(-(A-1),c,A+1))];b=[A*fma(beta,alpha,fma(A-1,c,A+1)),-2*A*fma(A+1,c,A-1),A*fma(-beta,alpha,fma(A-1,c,A+1))];}
   break;
  case 'bandpass':a=[1+alpha,-2*c,1-alpha];b=s.csg?[libm.sin(w0)/2,0,-libm.sin(w0)/2]:[alpha,0,-alpha];break;
  case 'bandreject':a=[1+alpha,-2*c,1-alpha];b=[1,-2*c,1];break;
  case 'lowpass':if(s.poles===1){const e=libm.exp(-w0);a=[1,-e,0];b=[1-e,0,0];}else{a=[1+alpha,-2*c,1-alpha];b=[(1-c)/2,1-c,(1-c)/2];}break;
  case 'highpass':if(s.poles===1){const e=libm.exp(-w0);a=[1,-e,0];b=[(1+e)/2,-(1+e)/2,0];}else{a=[1+alpha,-2*c,1-alpha];b=[(1+c)/2,-(1+c),(1+c)/2];}break;
  case 'allpass':if(s.order===1){const K=libm.tan(w0/2);a=[1,-(1-K)/(1+K),0];b=[a[1]!,1,0];}else{a=[1+alpha,-2*c,1-alpha];b=[1-alpha,-2*c,1+alpha];}break;
 }
 const a0=a[0]!;a=a.map(v=>v/a0);b=b.map(v=>v/a0);
 if(s.normalize&&Math.abs(b[0]!+b[1]!+b[2]!)>1e-6){const factor=(a[0]!+a[1]!+a[2]!)/(b[0]!+b[1]!+b[2]!);b=b.map(v=>v*factor);}
 if(s.name==='tiltshelf')b=b.map(v=>v/A);
 return {bypass:false,a,b};
}
const mathLibm:LibmCalls={sin:Math.sin,cos:Math.cos,tan:Math.tan,exp:Math.exp,exp2:x=>2**x,sinh:Math.sinh};
it('derives every filter type as the restated config_filter does, including bypass and coefficient edge cases',()=>{
 const texts=['highpass','highpass=p=1','lowpass=f=1000:t=s:w=0.8','lowpass=p=1:f=50','bandpass=t=h:w=100','bandpass=csg=1:t=o:w=1.5','bandreject=t=k:w=0.3','allpass=o=1','allpass=f=700:w=2',
  'equalizer=f=1000:g=6','equalizer=f=900:t=o:w=3:g=-9','equalizer=f=500:t=s:w=1:g=12','bass=g=8','bass=p=1:g=-6','bass=p=1:g=0','treble=g=-5:t=s:w=0.4','treble=p=1:g=7','lowshelf=g=4','lowshelf=p=1:g=3',
  'highshelf=g=-4','highshelf=p=1:g=-3','tiltshelf=g=6','tiltshelf=p=1:g=-2','highpass=f=200:n=1','bandpass=n=1','biquad=1:-1.2:0.5:0.2:0.3:0.2','biquad=a0=2:b0=1:b1=1:n=1',
  'lowpass=w=0.001:f=300','lowpass=w=99999:f=300','bandpass=t=q:w=0.01','highpass=f=1000:t=o:w=4'];
 for(const text of texts)for(const rate of [8000,44100,48000]){
  const s=step(text),actual=biquadsCoefficients(s,rate,mathLibm),expected=restated(s,rate,mathLibm);
  expect(actual.bypass,`${text}@${rate}`).toBe(expected.bypass);
  for(let i=0;i<3;i++){expect(Object.is(actual.a[i],expected.a[i])||actual.a[i]===expected.a[i],`${text}@${rate} a${i}`).toBe(true);expect(Object.is(actual.b[i],expected.b[i])||actual.b[i]===expected.b[i],`${text}@${rate} b${i}`).toBe(true);}
 }
 // Bypass: f above Nyquist, f = 0 (equalizer's default) and width 0; exactly Nyquist (w0 = M_PI) still filters, and biquad never bypasses.
 expect(biquadsCoefficients(step('lowpass=f=4000.0001'),8000,mathLibm).bypass).toBe(true);expect(biquadsCoefficients(step('lowpass=f=4000'),8000,mathLibm).bypass).toBe(false);
 expect(biquadsCoefficients(step('equalizer'),8000,mathLibm).bypass).toBe(true);expect(biquadsCoefficients(step('lowpass=w=0'),8000,mathLibm).bypass).toBe(true);
 expect(biquadsCoefficients(step('biquad=b0=1'),8000,mathLibm)).toEqual({bypass:false,a:[1,0,0],b:[1,0,0]});
 // Near Nyquist in float precision: cos(M_PI) is -1 in every admissible libm result, so (1 + cos) / 2 vanishes.
 const nyquist=biquadsKernel(step('highpass=f=4000'),8000,'float');expect([nyquist.b0,nyquist.b1,nyquist.b2]).toEqual([0,-0,0]);
 // A gain of 0 dB makes the 1-pole shelf an identity: alpha1 = 0, beta0 = 1, beta1 = 0.
 const identity=biquadsKernel(step('lowshelf=p=1:g=0'),44100,'float');expect([identity.b0,identity.b1,identity.b2,identity.a2]).toEqual([1,-identity.a1,0,-0]);
 // q extremes keep finite coefficients; a0 = 0 is refused.
 for(const text of ['lowpass=w=0.001:f=300','lowpass=w=99999:f=300'])expect(Number.isFinite(biquadsKernel(step(text),48000,'float').b0)).toBe(true);
 expect(()=>biquadsKernel(step('biquad=a0=0:b0=1'),8000,'double')).toThrow('biquad coefficients are not finite (a0 = 0 or overflow), which is not implemented');
 expect(()=>biquadsKernel(step('highpass'),0,'float')).toThrow('highpass requires a valid sample rate');
 expect(biquadsPrecision('s16p')).toBe('float');expect(biquadsPrecision('fltp')).toBe('float');expect(biquadsPrecision('s32p')).toBe('double');expect(biquadsPrecision('dblp')).toBe('double');
 expect(()=>biquadsPrecision('s16')).toThrow('biquad filters cannot run in s16');
});
it('evaluates every admissible libm result and refuses only where the working precision sees a difference',()=>{
 // Float coefficients absorb the libm uncertainty; binary64 coefficients usually do not, except for explicit biquad coefficients.
 for(const text of ['highpass=f=200','lowpass=f=3000:p=1','equalizer=f=1000:g=6','allpass=o=1:f=900','tiltshelf=g=4','bass=t=o:w=2:g=3'])expect(()=>biquadsKernel(step(text),44100,'float'),text).not.toThrow();
 expect(()=>biquadsKernel(step('highpass'),44100,'double')).toThrow(/depend on the rounding of the platform libm/);
 expect(biquadsKernel(step('biquad=b0=0.2:b1=0.3:b2=0.2:a1=-0.5:a2=0.2:m=0.5'),44100,'double')).toEqual({bypass:false,a1:0.5,a2:-0.2,b0:0.2,b1:0.3,b2:0.2,wet:0.5,dry:0.5});
 const outcomes=everyLibmOutcome(libm=>[libm.sin(1),libm.sin(1),libm.cos(1)]);
 expect(outcomes.length).toBe(libmCandidates('sin',1).length*libmCandidates('cos',1).length);
 expect(outcomes.every(([first,second])=>first===second)).toBe(true);
 expect(everyLibmOutcome(libm=>libm.exp2(3)+libm.cos(0)+libm.sin(0))).toEqual([9]);
 expect(()=>everyLibmOutcome(libm=>libm.sin(1)+libm.sin(2)+libm.sin(3)+libm.sin(4)+libm.tan(1)+libm.tan(2)+libm.tan(3),16)).toThrow('Too many libm outcomes');
});
it('computes libm reference values far below one ulp and admits the observed darwin-arm64 libm results',()=>{
 // [function, argument, MPFR value as a double-double] from 300-bit mpmath.
 const references:[Parameters<typeof libmReference>[0],number,number,number][]=[['sin',0.1424734,0.14199188555025502,-8.432341573455245e-18],['sin',3.141592653589793,1.2246467991473532e-16,-2.99476980971834e-33],
  ['cos',2.5,-0.8011436155469337,-1.8674742705085553e-17],['cos',1.5707963267948966,6.123233995736766e-17,-1.4973849048591698e-33],['tan',0.7,0.8422883804630794,-3.9128846706146343e-17],
  ['exp',-2.9,0.05502322005640723,3.1789409867553756e-18],['exp2',-37.37,5.630008649104248e-12,-3.3742393732870303e-28],['exp2',74.7,3.0686027937465957e+22,-594555.1323184208],['sinh',0.3,0.3045202934471426,9.177343117072388e-18],['sinh',35.5,1307447057222848.2,0.05369208282221499]];
 for(const [name,x,hi,lo]of references){const [h,l]=libmReference(name,x);expect(h,`${name}(${x})`).toBe(hi);expect(Math.abs(l-lo),`${name}(${x})`).toBeLessThan(Math.abs(hi)*2**-100);}
 // Results of the pinned macOS libsystem_m (Python's math module on the reference host), including the largest-error arguments found by the probe.
 const observed:[Parameters<typeof libmCandidates>[0],number,number][]=[['sin',0.1424734,0.14199188555025502],['sin',3.141592653589793,1.2246467991473532e-16],['cos',2.5,-0.8011436155469337],['cos',3.141592653589793,-1],['tan',0.7,0.8422883804630793],
  ['exp',-2.9,0.05502322005640723],['exp2',-37.37,5.630008649104248e-12],['sinh',0.3,0.3045202934471426],['sinh',35.5,1307447057222848.2],['sin',-0.7912245552114836,-0.7112146370516644],['cos',2.352935284622017,-0.7047984233169502],['tan',1.044560751133677,1.7215515339196914]];
 for(const [name,x,value]of observed)expect(libmCandidates(name,x),`${name}(${x})`).toContain(value);
 expect(libmCandidates('cos',Math.PI)).toEqual([-1]);expect(libmCandidates('exp2',-5)).toEqual([2**-5]);expect(libmCandidates('sin',0)).toEqual([0]);expect(libmCandidates('cos',0)).toEqual([1]);
 expect(libmCandidates('tan',0.7).length).toBeGreaterThan(4);expect(libmErrorBound).toEqual({sin:0.95,cos:0.95,tan:3.5,exp:0.75,exp2:0.75,sinh:0.75});
 expect(()=>libmCandidates('exp2',2000)).toThrow(RangeError);expect(()=>libmCandidates('sinh',800)).toThrow(RangeError);
});
it('emulates single-rounding fused multiply-add exactly in float32 and binary64',()=>{
 let mismatches=0;
 for(let i=0;i<40000;i++){
  const scale=()=>(random()*2-1)*2**Math.floor(random()*60-30);
  const a=scale(),b=scale(),c=i%3===0?-(a*b)*(1+(random()-0.5)*2**-40):i%5===0?-(a*b):scale();
  if(!Object.is(fusedMultiplyAddDouble(a,b,c),fusedMultiplyAdd(a,b,c,53)))mismatches++;
  const fa=Math.fround(a),fb=Math.fround(b),fc=Math.fround(i%7===0?-(fa*fb):i%11===0?fa*fb*2**-25:c);
  if(!Object.is(fusedMultiplyAddFloat(fa,fb,fc),fusedMultiplyAdd(fa,fb,fc,24)))mismatches++;
 }
 // Integer products straddling double midpoints, and float products on a float32 midpoint with a nudge either way.
 for(let i=0;i<20000;i++){
  const a=2**27+Math.floor(random()*2**26),b=2**26+Math.floor(random()*2**26),c=(random()<0.5?-1:1)*Math.floor(random()*8);
  if(!Object.is(fusedMultiplyAddDouble(a,b,c),fusedMultiplyAdd(a,b,c,53)))mismatches++;
  const fa=Math.fround(1+Math.floor(random()*2**23)*2**-23),fb=Math.fround(1+Math.floor(random()*2**12)*2**-23);
  for(const fc of [2**-60,-(2**-60),0,2**-30])if(!Object.is(fusedMultiplyAddFloat(fa,fb,fc),fusedMultiplyAdd(fa,fb,fc,24)))mismatches++;
 }
 expect(mismatches).toBe(0);
 expect(fusedMultiplyAddDouble(1e300,1e10,1)).toBe(Infinity);expect(Number.isNaN(fusedMultiplyAddDouble(Infinity,0,1))).toBe(true);
 expect(fusedMultiplyAddDouble(2**-1000,2**-60,0)).toBe(2**-1060);expect(fusedMultiplyAddDouble(2**-600,2**-600,2**-1074)).toBe(2**-1074);
 expect(Object.is(fusedMultiplyAddFloat(-0,1,0),0)).toBe(true);expect(Object.is(fusedMultiplyAddFloat(-0,1,-0),-0)).toBe(true);
});
type Format='s16p'|'s32p'|'fltp'|'dblp';
const widthOf:Record<Format,number>={s16p:2,s32p:4,fltp:4,dblp:8};
/** Naive restatement of BIQUAD_FILTER(name, type, ftype, min, max, need_clipping) for one channel and frame. */
function naive(k:BiquadsKernel,format:Format,input:number[],cache:number[]):number[]{
 const float=format==='s16p'||format==='fltp',p=float?24:53,r=(x:number)=>float?Math.fround(x):x,fma=(x:number,y:number,z:number)=>fusedMultiplyAdd(x,y,z,p);
 const [min,max]=format==='s16p'?[-32768,32767]:format==='s32p'?[-2147483648,2147483647]:[-Infinity,Infinity];
 const store=(out:number)=>format==='fltp'||format==='dblp'?out:out<min?min:out>max?max:Math.trunc(out);
 let [i1,i2,o1,o2]=cache as [number,number,number,number];const out:number[]=[];let i=0;
 for(;i+1<input.length;i++){
  o2=fma(o1,k.a1,fma(o2,k.a2,fma(input[i]!,k.b0,fma(i2,k.b2,r(i1*k.b1)))));i2=input[i]!;out.push(store(fma(o2,k.wet,r(i2*k.dry))));i++;
  o1=fma(o2,k.a1,fma(o1,k.a2,fma(input[i]!,k.b0,fma(i1,k.b2,r(i2*k.b1)))));i1=input[i]!;out.push(store(fma(o1,k.wet,r(i1*k.dry))));
 }
 if(i<input.length){const o0=fma(o2,k.a2,fma(o1,k.a1,fma(i2,k.b2,fma(input[i]!,k.b0,r(i1*k.b1)))));i2=i1;i1=input[i]!;o2=o1;o1=o0;out.push(store(fma(o0,k.wet,r(i1*k.dry))));}
 cache.splice(0,4,i1,i2,o1,o2);return out;
}
const encode=(format:Format,values:number[])=>{const data=new Uint8Array(values.length*widthOf[format]),view=new DataView(data.buffer);values.forEach((v,i)=>format==='s16p'?view.setInt16(i*2,v,true):format==='s32p'?view.setInt32(i*4,v,true):format==='fltp'?view.setFloat32(i*4,v,true):view.setFloat64(i*8,v,true));return data;};
const decode=(format:Format,data:Uint8Array)=>{const view=new DataView(data.buffer,data.byteOffset,data.byteLength);return Array.from({length:data.length/widthOf[format]},(_,i)=>format==='s16p'?view.getInt16(i*2,true):format==='s32p'?view.getInt32(i*4,true):format==='fltp'?view.getFloat32(i*4,true):view.getFloat64(i*8,true));};
it('filters every working format like the restated kernel across frames, clips integers and checkpoints its state',()=>{
 const kernels=['highpass=f=300','lowpass=f=1500:m=0.7','equalizer=f=900:g=12:t=q:w=4','bass=g=20','biquad=b0=0.9:b1=0.8:b2=0.7:a1=-0.2:a2=0.1'];
 for(const format of ['s16p','s32p','fltp','dblp'] as const)for(const text of kernels){
  // Coefficients from one fixed libm (the kernel does not depend on which), rounded to the working precision.
  const precision=biquadsPrecision(format),r=precision==='float'?Math.fround:(x:number)=>x,{a,b}=biquadsCoefficients(step(text),8000,mathLibm),wet=r(step(text).mix);
  const kernel:BiquadsKernel={bypass:false,a1:-r(a[1]),a2:-r(a[2]),b0:r(b[0]),b1:r(b[1]),b2:r(b[2]),wet,dry:r(1-wet)};
  const sample=(i:number)=>{const v=Math.sin(i*0.31)*0.5+Math.sin(i*1.9)*0.45;return format==='s16p'?Math.round(v*32767):format==='s32p'?Math.round(v*2147483647):format==='fltp'?Math.fround(v):v;};
  const engine=new BiquadsEngine(kernel,format,[true,false]),cache=[0,0,0,0];let at=0;
  for(const length of [1,7,64,2,333,1,128]){
   const values=Array.from({length},(_,i)=>sample(at+i)),other=Array.from({length},(_,i)=>sample(at+i+5));at+=length;
   const planes=[encode(format,values),encode(format,other)];engine.process(planes,length);
   expect(decode(format,planes[0]!),`${format} ${text} ${length}`).toEqual(naive(kernel,format,values,cache));
   expect(decode(format,planes[1]!)).toEqual(other);
  }
  // Clipping reached on the integer formats with a 20 dB bass boost.
  if(text==='bass=g=20'&&format!=='fltp'&&format!=='dblp'){const all=decode(format,(()=>{const p=encode(format,Array.from({length:400},(_,i)=>sample(i)));new BiquadsEngine(kernel,format,[true]).process([p],400);return p;})());expect(all).toContain(format==='s16p'?32767:2147483647);}
  // Checkpoint: processing 300 samples, snapshotting into a fresh engine and continuing equals one uninterrupted run.
  const values=Array.from({length:601},(_,i)=>sample(i)),whole=encode(format,values),first=encode(format,values.slice(0,300)),second=encode(format,values.slice(300));
  new BiquadsEngine(kernel,format,[true]).process([whole],601);
  const before=new BiquadsEngine(kernel,format,[true]);before.process([first],300);
  const after=new BiquadsEngine(kernel,format,[true]);after.restore(before.snapshot());after.process([second],301);
  expect([...decode(format,first),...decode(format,second)]).toEqual(decode(format,whole));
 }
 const engine=new BiquadsEngine({bypass:false,a1:0,a2:0,b0:1,b1:0,b2:0,wet:1,dry:0},'s16p',[true]);
 expect(()=>engine.restore([1,2,3])).toThrow('Invalid biquad filter state');expect(()=>engine.process([],1)).toThrow('Invalid biquad filter planes');
 const bypass=new BiquadsEngine({bypass:true,a1:0,a2:0,b0:1,b1:0,b2:0,wet:1,dry:0},'s16p',[true]),plane=encode('s16p',[5,-7]);bypass.process([plane],2);expect(decode('s16p',plane)).toEqual([5,-7]);
});
async function* frames(list:AudioFrameData[]){yield*list;}
async function collect(stream:AsyncIterable<AudioFrameData>){const out:AudioFrameData[]=[];for await(const frame of stream)out.push(frame);return out;}
it('streams through the chain with state carried across frames and refuses an unstable format',async()=>{
 const make=(start:number,count:number,rate=8000):AudioFrameData=>{const data=new Uint8Array(count*4),view=new DataView(data.buffer);for(let i=0;i<count*2;i++)view.setInt16(i*2,Math.round(Math.sin((start*2+i)*0.4)*20000),true);return {sampleRate:rate,channels:2,channelLayout:'stereo',sampleFormat:'s16',samples:count,planes:[data],pts:null};};
 const chain=compileAudioFilterChain('lowpass=f=700,highpass=f=100:c=FR',{outputSampleFormat:'s16'});
 const joined=(list:AudioFrameData[])=>Buffer.concat(list.flatMap(frame=>frame.planes.map(plane=>Buffer.from(plane))));
 const whole=await collect(chain.process(frames([make(0,500)]),{maxFrameBytes:1<<16}));
 const split=await collect(chain.process(frames([make(0,1),make(1,250),make(251,249)]),{maxFrameBytes:1<<16}));
 const planar=(list:AudioFrameData[],channel:number)=>Buffer.concat(list.map(frame=>Buffer.from(frame.planes[channel]!)));
 expect(whole[0]!.sampleFormat).toBe('s16p');expect(planar(split,0).equals(planar(whole,0))&&planar(split,1).equals(planar(whole,1))).toBe(true);expect(joined(whole).length).toBe(2000);
 await expect(collect(chain.process(frames([make(0,10),make(10,10,16000)]),{maxFrameBytes:1<<16}))).rejects.toThrow(/stable input format|constraint|sample rate/);
 const aborted=new AbortController();aborted.abort();
 await expect(collect(chain.process(frames([make(0,10)]),{maxFrameBytes:1<<16,signal:aborted.signal}))).rejects.toThrow();
 await expect(collect(compileAudioFilterChain('highpass=f=200').process(frames([{...make(0,4),sampleFormat:'s32',planes:[new Uint8Array(32)]}]),{maxFrameBytes:1<<16}))).rejects.toThrow('highpass coefficients at 8000 Hz in double precision depend on the rounding of the platform libm, which is not reproduced');
});
