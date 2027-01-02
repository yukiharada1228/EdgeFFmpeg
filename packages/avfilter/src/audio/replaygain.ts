// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/af_replaygain.c. See ../../NOTICE-REPLAYGAIN.
import {convertAudioFrame} from '@edge-ffmpeg/swresample';
import type {AudioSampleFormat} from '@edge-ffmpeg/swresample';
import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {reframeAudio} from '../reframe.js';
import {AudioFilterError,defineAudioFilter} from './descriptor.js';
import {fma,fmaf} from './native-arithmetic.js';
export interface AudioReplaygainStep {readonly name:'replaygain'}
interface FreqInfo {readonly bYule:readonly number[];readonly aYule:readonly number[];readonly bButter:readonly number[];readonly aButter:readonly number[]}
/** freqinfos[]: the Yule-Walker and Butterworth coefficients per supported sample rate, verbatim. */
const freqinfos:ReadonlyMap<number,FreqInfo>=new Map<number,FreqInfo>([
  [192000,{bYule:[0.01184742123123,-0.04631092400086,0.06584226961238,-0.02165588522478,-0.05656260778952,0.08607493592760,-0.03375544339786,-0.04216579932754,0.06416711490648,-0.03444708260844,0.00697275872241],aYule:[1.00000000000000,-5.24727318348167,10.60821585192244,-8.74127665810413,-1.33906071371683,8.07972882096606,-5.46179918950847,0.54318070652536,0.87450969224280,-0.34656083539754,0.03034796843589],bButter:[0.99653501465135,-1.99307002930271,0.99653501465135],aButter:[1.00000000000000,-1.99305802314321,0.99308203546221]}],
  [176400,{bYule:[0.00268568524529,-0.00852379426080,0.00852704191347,0.00146116310295,-0.00950855828762,0.00625449515499,0.00116183868722,-0.00362461417136,0.00203961000134,-0.00050664587933,0.00004327455427],aYule:[1.00000000000000,-5.57512782763045,12.44291056065794,-12.87462799681221,3.08554846961576,6.62493459880692,-7.07662766313248,2.51175542736441,0.06731510802735,-0.24567753819213,0.03961404162376],bButter:[0.99622916581118,-1.99245833162236,0.99622916581118],aButter:[1.00000000000000,-1.99244411238133,0.99247255086339]}],
  [144000,{bYule:[0.00639682359450,-0.02556437970955,0.04230854400938,-0.03722462201267,0.01718514827295,0.00610592243009,-0.03065965747365,0.04345745003539,-0.03298592681309,0.01320937236809,-0.00220304127757],aYule:[1.00000000000000,-6.14814623523425,15.80002457141566,-20.78487587686937,11.98848552310315,3.36462015062606,-10.22419868359470,6.65599702146473,-1.67141861110485,-0.05417956536718,0.07374767867406],bButter:[0.99538268958706,-1.99076537917413,0.99538268958706],aButter:[1.00000000000000,-1.99074405950505,0.99078669884321]}],
  [128000,{bYule:[0.00553120584305,-0.02112620545016,0.03549076243117,-0.03362498312306,0.01425867248183,0.01344686928787,-0.03392770787836,0.03464136459530,-0.02039116051549,0.00667420794705,-0.00093763762995],aYule:[1.00000000000000,-6.14581710839925,16.04785903675838,-22.19089131407749,15.24756471580286,-0.52001440400238,-8.00488641699940,6.60916094768855,-2.37856022810923,0.33106947986101,0.00459820832036],bButter:[0.99480702681278,-1.98961405362557,0.99480702681278],aButter:[1.00000000000000,-1.98958708647324,0.98964102077790]}],
  [112000,{bYule:[0.00528778718259,-0.01893240907245,0.03185982561867,-0.02926260297838,0.00715743034072,0.01985743355827,-0.03222614850941,0.02565681978192,-0.01210662313473,0.00325436284541,-0.00044173593001],aYule:[1.00000000000000,-6.24932108456288,17.42344320538476,-27.86819709054896,26.79087344681326,-13.43711081485123,-0.66023612948173,6.03658091814935,-4.24926577030310,1.40829268709186,-0.19480852628112],bButter:[0.99406737810867,-1.98813475621734,0.99406737810867],aButter:[1.00000000000000,-1.98809955990514,0.98816995252954]}],
  [96000,{bYule:[0.00588138296683,-0.01613559730421,0.02184798954216,-0.01742490405317,0.00464635643780,0.01117772513205,-0.02123865824368,0.01959354413350,-0.01079720643523,0.00352183686289,-0.00063124341421],aYule:[1.00000000000000,-5.97808823642008,16.21362507964068,-25.72923730652599,25.40470663139513,-14.66166287771134,2.81597484359752,2.51447125969733,-2.23575306985286,0.75788151036791,-0.10078025199029],bButter:[0.99308203517541,-1.98616407035082,0.99308203517541],aButter:[1.00000000000000,-1.98611621154089,0.98621192916075]}],
  [88200,{bYule:[0.02667482047416,-0.11377479336097,0.23063167910965,-0.30726477945593,0.33188520686529,-0.33862680249063,0.31807161531340,-0.23730796929880,0.12273894790371,-0.03840017967282,0.00549673387936],aYule:[1.00000000000000,-6.31836451657302,18.31351310801799,-31.88210014815921,36.53792146976740,-28.23393036467559,14.24725258227189,-4.04670980012854,0.18865757280515,0.25420333563908,-0.06012333531065],bButter:[0.99247255046129,-1.98494510092259,0.99247255046129],aButter:[1.00000000000000,-1.98488843762335,0.98500176422183]}],
  [64000,{bYule:[0.02613056568174,-0.08128786488109,0.14937282347325,-0.21695711675126,0.25010286673402,-0.23162283619278,0.17424041833052,-0.10299599216680,0.04258696481981,-0.00977952936493,0.00105325558889],aYule:[1.00000000000000,-5.73625477092119,16.15249794355035,-29.68654912464508,39.55706155674083,-39.82524556246253,30.50605345013009,-17.43051772821245,7.05154573908017,-1.80783839720514,0.22127840210813],bButter:[0.98964101933472,-1.97928203866944,0.98964101933472],aButter:[1.00000000000000,-1.97917472731009,0.97938935002880]}],
  [56000,{bYule:[0.03144914734085,-0.06151729206963,0.08066788708145,-0.09737939921516,0.08943210803999,-0.06989984672010,0.04926972841044,-0.03161257848451,0.01456837493506,-0.00316015108496,0.00132807215875],aYule:[1.00000000000000,-4.87377313090032,12.03922160140209,-20.10151118381395,25.10388534415171,-24.29065560815903,18.27158469090663,-10.45249552560593,4.30319491872003,-1.13716992070185,0.14510733527035],bButter:[0.98816995007392,-1.97633990014784,0.98816995007392],aButter:[1.00000000000000,-1.97619994516973,0.97647985512594]}],
  [48000,{bYule:[0.03857599435200,-0.02160367184185,-0.00123395316851,-0.00009291677959,-0.01655260341619,0.02161526843274,-0.02074045215285,0.00594298065125,0.00306428023191,0.00012025322027,0.00288463683916],aYule:[1.00000000000000,-3.84664617118067,7.81501653005538,-11.34170355132042,13.05504219327545,-12.28759895145294,9.48293806319790,-5.87257861775999,2.75465861874613,-0.86984376593551,0.13919314567432],bButter:[0.98621192462708,-1.97242384925416,0.98621192462708],aButter:[1.00000000000000,-1.97223372919527,0.97261396931306]}],
  [44100,{bYule:[0.05418656406430,-0.02911007808948,-0.00848709379851,-0.00851165645469,-0.00834990904936,0.02245293253339,-0.02596338512915,0.01624864962975,-0.00240879051584,0.00674613682247,-0.00187763777362],aYule:[1.00000000000000,-3.47845948550071,6.36317777566148,-8.54751527471874,9.47693607801280,-8.81498681370155,6.85401540936998,-4.39470996079559,2.19611684890774,-0.75104302451432,0.13149317958808],bButter:[0.98500175787242,-1.97000351574484,0.98500175787242],aButter:[1.00000000000000,-1.96977855582618,0.97022847566350]}],
  [37800,{bYule:[0.08717879977844,-0.01000374016172,-0.06265852122368,-0.01119328800950,-0.00114279372960,0.02081333954769,-0.01603261863207,0.01936763028546,0.00760044736442,-0.00303979112271,-0.00075088605788],aYule:[1.00000000000000,-2.62816311472146,3.53734535817992,-3.81003448678921,3.91291636730132,-3.53518605896288,2.71356866157873,-1.86723311846592,1.12075382367659,-0.48574086886890,0.11330544663849],bButter:[0.98252400815195,-1.96504801630391,0.98252400815195],aButter:[1.00000000000000,-1.96474258269041,0.96535344991740]}],
  [32000,{bYule:[0.15457299681924,-0.09331049056315,-0.06247880153653,0.02163541888798,-0.05588393329856,0.04781476674921,0.00222312597743,0.03174092540049,-0.01390589421898,0.00651420667831,-0.00881362733839],aYule:[1.00000000000000,-2.37898834973084,2.84868151156327,-2.64577170229825,2.23697657451713,-1.67148153367602,1.00595954808547,-0.45953458054983,0.16378164858596,-0.05032077717131,0.02347897407020],bButter:[0.97938932735214,-1.95877865470428,0.97938932735214],aButter:[1.00000000000000,-1.95835380975398,0.95920349965459]}],
  [24000,{bYule:[0.30296907319327,-0.22613988682123,-0.08587323730772,0.03282930172664,-0.00915702933434,-0.02364141202522,-0.00584456039913,0.06276101321749,-0.00000828086748,0.00205861885564,-0.02950134983287],aYule:[1.00000000000000,-1.61273165137247,1.07977492259970,-0.25656257754070,-0.16276719120440,-0.22638893773906,0.39120800788284,-0.22138138954925,0.04500235387352,0.02005851806501,0.00302439095741],bButter:[0.97531843204928,-1.95063686409857,0.97531843204928],aButter:[1.00000000000000,-1.95002759149878,0.95124613669835]}],
  [22050,{bYule:[0.33642304856132,-0.25572241425570,-0.11828570177555,0.11921148675203,-0.07834489609479,-0.00469977914380,-0.00589500224440,0.05724228140351,0.00832043980773,-0.01635381384540,-0.01760176568150],aYule:[1.00000000000000,-1.49858979367799,0.87350271418188,0.12205022308084,-0.80774944671438,0.47854794562326,-0.12453458140019,-0.04067510197014,0.08333755284107,-0.04237348025746,0.02977207319925],bButter:[0.97316523498161,-1.94633046996323,0.97316523498161],aButter:[1.00000000000000,-1.94561023566527,0.94705070426118]}],
  [18900,{bYule:[0.38524531015142,-0.27682212062067,-0.09980181488805,0.09951486755646,-0.08934020156622,-0.00322369330199,-0.00110329090689,0.03784509844682,0.01683906213303,-0.01147039862572,-0.01941767987192],aYule:[1.00000000000000,-1.29708918404534,0.90399339674203,-0.29613799017877,-0.42326645916207,0.37934887402200,-0.37919795944938,0.23410283284785,-0.03892971758879,0.00403009552351,0.03640166626278],bButter:[0.96535326815829,-1.93070653631658,0.96535326815829],aButter:[1.00000000000000,-1.92950577983524,0.93190729279793]}],
  [16000,{bYule:[0.44915256608450,-0.14351757464547,-0.22784394429749,-0.01419140100551,0.04078262797139,-0.12398163381748,0.04097565135648,0.10478503600251,-0.01863887810927,-0.03193428438915,0.00541907748707],aYule:[1.00000000000000,-0.62820619233671,0.29661783706366,-0.37256372942400,0.00213767857124,-0.42029820170918,0.22199650564824,0.00613424350682,0.06747620744683,0.05784820375801,0.03222754072173],bButter:[0.96454515552826,-1.92909031105652,0.96454515552826],aButter:[1.00000000000000,-1.92783286977036,0.93034775234268]}],
  [12000,{bYule:[0.56619470757641,-0.75464456939302,0.16242137742230,0.16744243493672,-0.18901604199609,0.30931782841830,-0.27562961986224,0.00647310677246,0.08647503780351,-0.03788984554840,-0.00588215443421],aYule:[1.00000000000000,-1.04800335126349,0.29156311971249,-0.26806001042947,0.00819999645858,0.45054734505008,-0.33032403314006,0.06739368333110,-0.04784254229033,0.01639907836189,0.01807364323573],bButter:[0.96009142950541,-1.92018285901082,0.96009142950541],aButter:[1.00000000000000,-1.91858953033784,0.92177618768381]}],
  [11025,{bYule:[0.58100494960553,-0.53174909058578,-0.14289799034253,0.17520704835522,0.02377945217615,0.15558449135573,-0.25344790059353,0.01628462406333,0.06920467763959,-0.03721611395801,-0.00749618797172],aYule:[1.00000000000000,-0.51035327095184,-0.31863563325245,-0.20256413484477,0.14728154134330,0.38952639978999,-0.23313271880868,-0.05246019024463,-0.02505961724053,0.02442357316099,0.01818801111503],bButter:[0.95856916599601,-1.91713833199203,0.95856916599601],aButter:[1.00000000000000,-1.91542108074780,0.91885558323625]}],
  [8000,{bYule:[0.53648789255105,-0.42163034350696,-0.00275953611929,0.04267842219415,-0.10214864179676,0.14590772289388,-0.02459864859345,-0.11202315195388,-0.04060034127000,0.04788665548180,-0.02217936801134],aYule:[1.00000000000000,-0.25049871956020,-0.43193942311114,-0.03424681017675,-0.04678328784242,0.26408300200955,0.15113130533216,-0.17556493366449,-0.18823009262115,0.05477720428674,0.04704409688120],bButter:[0.94597685600279,-1.89195371200558,0.94597685600279],aButter:[1.00000000000000,-1.88903307939452,0.89487434461664]}]
]);
/** query_formats' sample rates, in freqinfos order. */
export const replaygainSampleRates:readonly number[]=Object.freeze([...freqinfos.keys()]);
const HISTOGRAM_SLOTS=12000,THRESHOLD=Math.fround(1e-10),f=Math.fround;
/** C printf("%.<digits>f") of a double: exact binary value, rounded half to even (the reference libc). */
export function formatFixed(value:number,digits:number,plus=false):string{
  if(Number.isNaN(value))return plus?'+nan':'nan';
  if(!Number.isFinite(value))return value<0?'-inf':plus?'+inf':'inf';
  const view=new DataView(new ArrayBuffer(8));view.setFloat64(0,value);const bits=view.getBigUint64(0),negative=bits>>63n===1n;
  const exponent=Number((bits>>52n)&2047n),fraction=bits&((1n<<52n)-1n),mantissa=exponent?fraction|(1n<<52n):fraction,power=exponent?exponent-1075:-1074;
  let scaled=mantissa*10n**BigInt(digits);
  if(power>=0)scaled<<=BigInt(power);
  else{const divisor=1n<<BigInt(-power),quotient=scaled/divisor,remainder=scaled%divisor;scaled=quotient+(remainder*2n>divisor||remainder*2n===divisor&&(quotient&1n)===1n?1n:0n);}
  const text=scaled.toString().padStart(digits+1,'0'),body=digits?`${text.slice(0,-digits)}.${text.slice(-digits)}`:text;
  return (negative?'-':plus?'+':'')+body;
}
/** The histogram slot of one window: lrint(floor(100 * calc_stereo_rms())), clipped to [0, 11999]. calc_stereo_rms is
 * fma(log10(sum / n), 10, 90) - 3 on the reference build. log10 is the reference libm, which JavaScript's Math.log10 does not
 * reproduce bit for bit; both are within one ulp of the exact logarithm, so the slot is taken only when every result within
 * four ulps of Math.log10 lands in the same slot (or the argument is an exact power of ten), and refused otherwise. */
export function replaygainLevel(sum:number,samples:number):number{
  const y=sum/samples,l=Math.log10(y),view=new DataView(new ArrayBuffer(8));
  const slot=(value:number)=>{const x=Math.floor((fma(value,10,90)+-3)*100);return Number.isNaN(x)?0:Math.min(Math.max(x,0),HISTOGRAM_SLOTS-1);};
  const level=slot(l);
  // An exact power of ten has an exact logarithm, which every libm returns.
  if(Number.isFinite(l)&&!(Number.isInteger(l)&&l>=0&&l<=22&&10**l===y)){
    view.setFloat64(0,l);const bits=view.getBigInt64(0);
    for(let k=-4n;k<=4n;k++){if(k===0n)continue;view.setBigInt64(0,bits+k);if(slot(view.getFloat64(0))!==level)throw new AudioFilterError('replaygain loudness window lies on a libm log10 rounding boundary, which is not reproducible');}
  }
  return level;
}
/** calc_replaygain: the 95th-percentile loudness slot, (float)(64.54 - i / 100.0) clipped to [-24, 64]. */
export function replaygainGain(histogram:Uint32Array):number{
  let total=0,loud=0,i:number;
  for(i=0;i<HISTOGRAM_SLOTS;i++)total=(total+histogram[i]!)>>>0;
  while(i--){loud=(loud+histogram[i]!)>>>0;if((Math.imul(loud,20)>>>0)>=total)break;}
  const gain=f(64.54-i/100.0);
  return gain<-24?-24:gain>64?64:gain;
}
/** ReplayGain scanner state: af_replaygain.c filter_frame over packed float stereo frames of sample_rate / 20 samples. */
export class ReplaygainScanner {
  readonly #info:FreqInfo;readonly histogram=new Uint32Array(HISTOGRAM_SLOTS);
  readonly #yuleA=new Float32Array(256);readonly #yuleB=new Float32Array(256);readonly #butterA=new Float32Array(256);readonly #butterB=new Float32Array(256);
  #yuleI=20;#butterI=4;#peak=0;
  constructor(sampleRate:number){
    const info=freqinfos.get(sampleRate);
    if(!info)throw new AudioFilterError(`replaygain does not support sample rate ${sampleRate}`);
    this.#info=info;
  }
  get peak():number{return this.#peak;}
  get gain():number{return replaygainGain(this.histogram);}
  /** Native's two info lines at EOF. */
  summary():readonly [string,string]{return [`track_gain = ${formatFixed(this.gain,2,true)} dB`,`track_peak = ${formatFixed(this.#peak,6)}`];}
  /** Analyses one window of interleaved stereo float32 samples (the input itself is passed through unchanged). */
  analyse(samples:Float32Array,signal?:AbortSignal):void{
    const count=samples.length/2;
    // calc_stereo_peak
    let peak=0;
    for(let n=0;n<samples.length;n+=2){
      const l=samples[n]!,r=samples[n+1]!;
      if(l>peak)peak=l;else if(-l>peak)peak=-l;
      if(r>peak)peak=r;else if(-r>peak)peak=-r;
    }
    this.#peak=peak>this.#peak?peak:this.#peak;
    signal?.throwIfAborted();
    const out=new Float32Array(samples.length);
    this.#yule(samples,out);signal?.throwIfAborted();this.#butter(out);
    // calc_stereo_rms: each pair is fmaf(l, l, r*r) in float32, accumulated in order in double from 1e-16.
    let sum=1e-16;
    for(let n=0;n<out.length;n+=2){const l=out[n]!,r=out[n+1]!;sum+=fmaf(l,l,f(r*r));}
    this.histogram[replaygainLevel(sum,count)]!++;
  }
  /** yule_filter_stereo_samples: every term is fma(hist_b, coeff_b, -(hist_a * coeff_a)) added to the running sum. */
  #yule(src:Float32Array,dst:Float32Array):void{
    const {bYule:b,aYule:a}=this.#info,ha=this.#yuleA,hb=this.#yuleB;let i=this.#yuleI,j:number;
    for(j=-20;j<0;j++)if(Math.abs(ha[i+j]!)>THRESHOLD||Math.abs(hb[i+j]!)>THRESHOLD)break;
    if(!j){ha.fill(0);hb.fill(0);}
    for(let n=0;n<src.length;n+=2){
      hb[i]=src[n]!;hb[i+1]=src[n+1]!;
      let left=hb[i]!*b[0]!,right=hb[i+1]!*b[0]!;
      for(let k=1;k<=10;k++){
        left+=fma(hb[i-2*k]!,b[k]!,-(ha[i-2*k]!*a[k]!));
        right+=fma(hb[i-2*k+1]!,b[k]!,-(ha[i-2*k+1]!*a[k]!));
      }
      ha[i]=left;ha[i+1]=right;dst[n]=ha[i]!;dst[n+1]=ha[i+1]!;
      if((i+=2)===256){ha.copyWithin(0,236,256);hb.copyWithin(0,236,256);i=20;}
    }
    this.#yuleI=i;
  }
  /** butter_filter_stereo_samples, in place, with the same contraction. */
  #butter(samples:Float32Array):void{
    const {bButter:b,aButter:a}=this.#info,ha=this.#butterA,hb=this.#butterB;let i=this.#butterI,j:number;
    for(j=-4;j<0;j++)if(Math.abs(ha[i+j]!)>THRESHOLD||Math.abs(hb[i+j]!)>THRESHOLD)break;
    if(!j){ha.fill(0);hb.fill(0);}
    for(let n=0;n<samples.length;n+=2){
      hb[i]=samples[n]!;hb[i+1]=samples[n+1]!;
      let left=hb[i]!*b[0]!,right=hb[i+1]!*b[0]!;
      for(let k=1;k<=2;k++){
        left+=fma(hb[i-2*k]!,b[k]!,-(ha[i-2*k]!*a[k]!));
        right+=fma(hb[i-2*k+1]!,b[k]!,-(ha[i-2*k+1]!*a[k]!));
      }
      ha[i]=left;ha[i+1]=right;samples[n]=ha[i]!;samples[n+1]=ha[i+1]!;
      if((i+=2)===256){ha.copyWithin(0,252,256);hb.copyWithin(0,252,256);i=4;}
    }
    this.#butterI=i;
  }
}
const windowSamples=(sampleRate:number)=>Math.trunc(sampleRate/20);
/** ReplayGain scanner: passes packed float stereo through in frames of sample_rate / 20 samples (min_samples = max_samples) and
 * reports track_gain and track_peak through options.stepLog ('frame' phase: request_frame prints them before the last window leaves) when its input ends. replaygain has only read-only export options, so it
 * takes none. */
export const replaygain=defineAudioFilter<AudioReplaygainStep>({
  name:'replaygain',
  examples:['replaygain'],
  parse(text){
    if(text==='replaygain')return Object.freeze({name:'replaygain'});
    if(text.startsWith('replaygain='))throw new AudioFilterError('replaygain options track_gain and track_peak are read-only');
    throw new AudioFilterError(`Unsupported audio filter: ${text}`);
  },
  capabilities:()=>({generatesOutput:false,reframes:true,allocatesFrames:true,formatConstraint:false,rateConversion:false,timeSelection:false}),
  reportsAtEnd:true,
  formats:()=>['flt'],
  constraint:()=>format=>{
    if(format.channels!==2||format.channelLayout!=='stereo')throw new AudioFilterError('replaygain requires a stereo layout');
    if(!freqinfos.has(format.sampleRate))throw new AudioFilterError(`replaygain does not support sample rate ${format.sampleRate}`);
  },
  count:(_step,samples,rate)=>({samples,buffers:rate===undefined?[]:[windowSamples(rate)],...(rate===undefined?{}:{packets:{reframe:BigInt(windowSamples(rate))}})}),
  packetSpan:(_step,rate)=>{if(rate===undefined)throw new AudioFilterError('replaygain packet span requires the sample rate');return BigInt(windowSamples(rate));},
  async *stream(_step,frames,options,configured,negotiated){
    let scanner:ReplaygainScanner|null=null;
    const input=frames[Symbol.asyncIterator]();
    const convert=(frame:AudioFrameData)=>{
      options.signal?.throwIfAborted();
      if(frame.channels!==2||frame.channelLayout!=='stereo')throw new AudioFilterError('replaygain requires a stereo layout');
      if(scanner===null)scanner=new ReplaygainScanner(frame.sampleRate);
      const output=convertAudioFrame(frame,negotiated(frame.sampleFormat as AudioSampleFormat),options);
      if(output.sampleFormat!=='flt')throw new AudioFilterError(`replaygain requires flt samples, not ${output.sampleFormat}`);
      return output;
    };
    const first=await input.next();
    // A configured input without frames still reaches request_frame's EOF: calc_replaygain on the empty histogram (-24 dB, peak 0).
    if(first.done){if(configured){const empty=new ReplaygainScanner(configured.sampleRate).summary();options.stepLog?.(empty[0],'frame');options.stepLog?.(empty[1],'frame');}return;}
    const head=convert(first.value),rate=head.sampleRate,active=scanner as unknown as ReplaygainScanner;
    async function* converted(){
      yield head;
      for(;;){const next=await input.next();if(next.done)return;if(next.value.sampleRate!==rate)throw new AudioFilterError('replaygain sample rate changed between frames');yield convert(next.value);}
    }
    // One window of lookahead: request_frame logs at EOF before the last frame leaves, so a consumer that stops after the
    // final frame still receives the summary.
    let pending:AudioFrameData|null=null;
    for await(const window of reframeAudio(converted(),windowSamples(rate),false,options)){
      const plane=window.planes[0]!;
      active.analyse(new Float32Array(plane.buffer.slice(plane.byteOffset,plane.byteOffset+plane.byteLength)),options.signal);
      if(pending)yield pending;
      pending=window;
    }
    const [gain,peak]=active.summary();
    options.stepLog?.(gain,'frame');options.stepLog?.(peak,'frame');
    if(pending)yield pending;
  },
  // Native regroups into sample_rate / 20 sample frames: one FIFO window plus its filtered copy, the histogram and four histories.
  reserve:(_step,{sampleRate})=>({frames:1,buffers:[{samples:windowSamples(sampleRate),copies:2}],stateBytes:BigInt(HISTOGRAM_SLOTS*4+4*256*4)})
});
