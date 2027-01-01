import {describe,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {configureShowWaves,createShowWaves,createShowWavesPicture,darwinCbrtInteger,darwinLog10,parseShowWaves,showWavesHeight,VideoSourceError} from '@edge-ffmpeg/avfilter';
import type {ShowWavesConfiguration,ShowWavesDefinition,ShowWavesName} from '@edge-ffmpeg/avfilter';

const fromHex=(hex:string)=>{const view=new DataView(new ArrayBuffer(8));view.setBigUint64(0,BigInt('0x'+hex));return view.getFloat64(0);};
const fixture=JSON.parse(readFileSync('tests/fixtures/darwin-libm/showwaves.json','utf8')) as {cbrt:[number,string][];log10:[number,string][]};
const limits={maxFrameBytes:1<<24,maxResidentBytes:1<<26};
/** Deterministic int16 test signal: ramps, extremes (including -32768) and LCG noise. */
function signal(frames:number,channels:number,salt:number):Int16Array {
 let seed=salt*7919+11;const out=new Int16Array(frames*channels);
 for(let i=0;i<out.length;i++){
  seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  const kind=(i>>5)%5;
  out[i]=kind===0?-32768:kind===1?32767:kind===2?((i*977)&0xffff)-32768:kind===3?0:(seed>>>16)-32768;
 }
 return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// An independent, deliberately naive restatement of avf_showwaves.c: exact BigInt fractions for every rational (c, q, n,
// frame rate), av_rescale written out as round-half-away, and per-pixel drawing into an array of rows.
// ---------------------------------------------------------------------------------------------------------------------
interface Fraction {num:bigint;den:bigint}
const gcd=(a:bigint,b:bigint):bigint=>{a=a<0n?-a:a;while(b){[a,b]=[b,a%b];}return a;};
const frac=(num:bigint,den:bigint):Fraction=>{if(den<0n){num=-num;den=-den;}const g=gcd(num,den)||1n;return {num:num/g,den:den/g};};
const plus=(a:Fraction,b:Fraction)=>frac(a.num*b.den+b.num*a.den,a.den*b.den);
const times=(a:Fraction,b:Fraction)=>frac(a.num*b.num,a.den*b.den);
const roundHalfAway=(num:bigint,den:bigint)=>{const negative=num<0n;const magnitude=negative?-num:num;const r=(2n*magnitude+den)/(2n*den);return negative?-r:r;};
function naiveHeight(scale:number,centered:boolean,sample:number,height:number):number {
 const hh=Math.trunc(height/2),a=Math.abs(sample),sign=sample>0?1:-1;
 if(scale===0)return centered?Number(roundHalfAway(BigInt(a*height),32767n)):hh-Number(roundHalfAway(BigInt(sample*hh),32767n));
 // The object code evaluates (f(|s|) * H) / f(max) with one rounding per operation; restated with the numerator first.
 const top=scale===1?darwinLog10(32768):scale===2?Math.sqrt(32767):darwinCbrtInteger(32767),value=scale===1?darwinLog10(1+a):scale===2?Math.sqrt(a):darwinCbrtInteger(a);
 return centered?Math.trunc(value*height/top):Math.trunc(hh-sign*(value*hh/top));
}
function naiveColors(definition:ShowWavesDefinition,channels:number,n:Fraction,gray:boolean):number[][] {
 const x=definition.draw===0?Number((n.den*255n)/(BigInt(definition.splitChannels?1:channels)*n.num))%256:255;
 if(gray)return Array.from({length:channels},()=>[x,0,0,0]);
 const named:Record<string,number[]>={red:[255,0,0],green:[0,128,0],blue:[0,0,255],yellow:[255,255,0],orange:[255,165,0],lime:[0,255,0],pink:[255,192,203],magenta:[255,0,255],brown:[165,42,42],white:[255,255,255],cyan:[0,255,255]};
 const tokens=definition.colors.split(/[ |]/).filter(Boolean);let fg=[255,255,255,255];const out:number[][]=[];
 for(let ch=0;ch<channels;ch++){
  const token=tokens[ch];
  if(token!==undefined){
   const [name,alpha]=token.split('@') as [string,string|undefined];
   const rgb=/^0x[0-9a-f]{6}$/i.test(name)?[1,3,5].map(at=>parseInt(name.slice(2).slice(at-1,at+1),16)):named[name.toLowerCase()];
   if(!rgb)throw new Error(`naive colour table lacks ${token}`);
   fg=[...rgb,alpha===undefined?255:Math.trunc(255*Number(alpha))];
  }
  out.push(fg.map(value=>Math.trunc(value*x/255)));
 }
 return out;
}
/** Draws one sample the way draw_sample_<mode>_<format> does, on a rows[channelRow][column*step+k] picture. */
function naiveDraw(picture:Uint8Array,width:number,step:number,top:number,height:number,column:number,color:number[],mode:number,full:boolean,prev:{value:number},h:number){
 const paint=(row:number)=>{const at=(top+row)*width*step+column*step;for(let k=0;k<step;k++)picture[at+k]=full&&step===4?color[k]!:(picture[at+k]!+color[k]!)&255;};
 if(mode===0){if(h>=0&&h<height)paint(h);return;}
 if(mode===1){const a=Math.trunc(height/2),b=Math.min(Math.max(h,0),height-1);for(let row=Math.min(a,b);row<Math.max(a,b);row++)paint(row);return;}
 if(mode===2){
  if(h>=0&&h<height){paint(h);if(prev.value!==0&&h!==prev.value){const b=Math.min(Math.max(h,0),height-1),lo=Math.min(prev.value,b),hi=Math.max(prev.value,b);for(let row=lo+1;row<hi;row++)paint(row);}}
  prev.value=h;return;
 }
 const start=Math.trunc((height-h)/2);for(let row=start;row<start+h;row++)paint(row);
}
function naivePicture(definition:ShowWavesDefinition,channels:number,samples:Int16Array,gray:boolean):Uint8Array|null {
 const {width,height}=definition,step=gray?1:4,total=samples.length/channels,per=Math.floor(total/width);
 if(per===0)return null;
 const picture=new Uint8Array(width*height*step),colors=naiveColors(definition,channels,{num:1n,den:1n},gray),chHeight=definition.splitChannels?Math.trunc(height/channels):height;
 for(let col=0;col<width;col++){
  const first=col*per,count=col===width-1?total-first:per;
  for(let ch=0;ch<channels;ch++){
   let acc=0;for(let i=first;i<first+count;i++){const v=Math.abs(samples[i*channels+ch]!);acc=definition.filter===0?acc+v:Math.max(acc,v);}
   const value=definition.filter===0?Math.floor(acc/count):acc,sample=value===32768?-32768:value;
   naiveDraw(picture,width,step,definition.splitChannels?ch*chHeight:0,chHeight,col,colors[ch]!,3,definition.draw===1,{value:0},naiveHeight(definition.scale,true,sample,chHeight));
  }
 }
 return picture;
}
function naiveWaves(definition:ShowWavesDefinition,channels:number,sampleRate:number,samples:Int16Array,gray:boolean):{pts:bigint;data:Uint8Array}[] {
 const {width,height}=definition,step=gray?1:4;
 const userN=frac(BigInt(definition.n.num),BigInt(definition.n.den||1));
 const n=definition.n.num&&definition.n.den?userN:times(frac(BigInt(sampleRate),BigInt(width)),frac(BigInt(definition.rate.den),BigInt(definition.rate.num)));
 const rate=definition.n.num&&definition.n.den?times(frac(BigInt(sampleRate),BigInt(width)),frac(n.den,n.num)):frac(BigInt(definition.rate.num),BigInt(definition.rate.den));
 const history=Number(roundHalfAway(BigInt(width*channels*2)*n.num,n.den)),ring=new Int16Array(history);
 const colors=naiveColors(definition,channels,userN.num?{num:BigInt(definition.n.num),den:BigInt(definition.n.den)}:n,gray);
 const chHeight=definition.splitChannels?Math.trunc(height/channels):height,frames:{pts:bigint;data:Uint8Array}[]=[];
 let q:Fraction={num:0n,den:1n},c:Fraction={num:0n,den:1n},write=0,consumed=0;
 const total=samples.length/channels;
 while(consumed<total){
  q=plus(q,times({num:BigInt(width),den:1n},n));
  const wanted=Number((q.num+q.den/2n)/q.den),count=Math.min(wanted,total-consumed);
  q=plus(q,{num:-BigInt(wanted),den:1n});
  for(let k=0;k<count*channels;k++){ring[write]=samples[consumed*channels+k]!;write=(write+1)%history;}
  const pts=BigInt(consumed);consumed+=count;
  const picture=new Uint8Array(width*height*step),prev=Array.from({length:channels},()=>({value:0}));
  let read=write,column=0,i=0;
  for(;i<history;i++){
   for(let ch=0;ch<channels;ch++){
    const h=naiveHeight(definition.scale,definition.mode===3,ring[read]!,chHeight);read=(read+1)%history;
    naiveDraw(picture,width,step,definition.splitChannels?ch*chHeight:0,chHeight,column,colors[ch]!,definition.mode,definition.draw===1,prev[ch]!,h);
   }
   c=plus(c,{num:n.den,den:n.num});
   if(c.num>=c.den){c={num:0n,den:1n};column++;}
   if(column===width)break;
  }
  // av_rescale_q(pts + history - i - 1, 1/sample_rate, 1/frame_rate), rounding half away from zero.
  frames.push({pts:roundHalfAway((pts+BigInt(history-i-1))*rate.num,BigInt(sampleRate)*rate.den),data:picture});
 }
 return frames;
}

describe('showwaves libm', ()=>{
 it('reproduces the host cbrt over the int16 domain and the recorded log10 arguments', ()=>{
  for(const [k,hex]of fixture.cbrt)expect(darwinCbrtInteger(k),`cbrt(${k})`).toBe(fromHex(hex));
  for(const [k,hex]of fixture.log10)expect(darwinLog10(k),`log10(${k})`).toBe(fromHex(hex));
  expect(fixture.cbrt.length).toBe(3382);expect(fixture.log10.length).toBe(895);
  expect(()=>darwinCbrtInteger(32769)).toThrow(RangeError);expect(()=>darwinCbrtInteger(1.5)).toThrow(RangeError);
 });
 it('maps samples to rows like the get_*_h helpers for every scale and mode family', ()=>{
  let checked=0;
  for(const scale of [0,1,2,3])for(const centered of [false,true])for(const height of [1,2,3,17,32,240,1001,16383]){
   const map=showWavesHeight(scale,centered);
   for(const sample of [-32768,-32767,-16384,-1000,-1,0,1,2,999,16383,32766,32767]){expect(map(sample,height),`${scale}/${centered}/${height}/${sample}`).toBe(naiveHeight(scale,centered,sample,height));checked++;}
  }
  expect(checked).toBe(4*2*8*12);
 });
});

describe('showwaves options', ()=>{
 it('parses defaults, shorthand, named constants and expressions like ff_filter_opt_parse', ()=>{
  const waves=parseShowWaves('showwaves',null);
  expect(waves).toMatchObject({width:600,height:240,mode:0,n:{num:0,den:1},rate:{num:25,den:1},splitChannels:false,colors:'red|green|blue|yellow|orange|lime|pink|magenta|brown',scale:0,draw:0,filter:0});
  expect(parseShowWaves('showwaves','320x100:p2p:3/2:30:1:white:sqrt:full')).toMatchObject({width:320,height:100,mode:2,n:{num:3,den:2},rate:{num:30,den:1},splitChannels:true,colors:'white',scale:2,draw:1});
  expect(parseShowWaves('showwaves','mode=cline+0:scale=log:r=ntsc:s=vga')).toMatchObject({mode:3,scale:1,rate:{num:30000,den:1001},width:640,height:480});
  expect(parseShowWaves('showwaves','mode=line*2:n=0.5')).toMatchObject({mode:2,n:{num:1,den:2}});
  expect(parseShowWaves('showwaves','draw=max:scale=max-1')).toMatchObject({draw:1,scale:2});
  const pic=parseShowWaves('showwavespic','64x32:1:blue|red:cbrt:full:peak');
  expect(pic).toMatchObject({name:'showwavespic',width:64,height:32,splitChannels:true,colors:'blue|red',scale:3,draw:1,filter:1,mode:3,n:{num:1,den:1}});
  expect(parseShowWaves('showwavespic','filter=average:split_channels=no')).toMatchObject({filter:0,splitChannels:false});
 });
 it('reports option failures with Native statuses and refuses unported forms', ()=>{
  const status=(name:ShowWavesName,args:string)=>{try{parseShowWaves(name,args);}catch(error){expect(error).toBeInstanceOf(VideoSourceError);return (error as VideoSourceError).status;}return 'accepted';};
  expect(status('showwaves','mode=9')).toBe(222);
  expect(status('showwaves','mode=spiral')).toBe(234);
  expect(status('showwaves','n=-1')).toBe(222);
  expect(status('showwaves','r=-5')).toBe(234);
  expect(status('showwaves','s=12')).toBe(234);
  expect(status('showwaves','filter=peak')).toBe(8);
  expect(status('showwavespic','mode=line')).toBe(8);
  expect(status('showwavespic','filter=2')).toBe(222);
  expect(status('showwavespic','split_channels=maybe')).toBe(234);
  expect(status('showwaves','enable=1')).toBe(176);
  expect(status('showwaves','threads=2')).toBe(null);
  expect(status('showwaves',"colors='red'")).toBe(null);
 });
});

describe('showwaves configuration', ()=>{
 it('derives n, the frame rate, history length and colour scale like config_output', ()=>{
  const config=(args:string|null,channels:number,rate:number,format:'rgba'|'gray'='rgba',name:ShowWavesName='showwaves')=>configureShowWaves(parseShowWaves(name,args),{channels,sampleRate:rate},format);
  const d=config('s=64x32',1,44100);
  expect(d.n).toEqual({num:441n,den:16n});expect(d.frameRate).toEqual({num:25n,den:1n});expect(d.timeBase).toEqual({num:1n,den:25n});expect(d.historySamples).toBe(3528);
  // x = 16*255/441 = 9; red -> 9*255/255.
  expect([...d.foreground.subarray(0,4)]).toEqual([9,0,0,9]);
  const explicit=config('s=80x40:n=7:colors=white@0.5 0x102030',2,48000);
  expect(explicit.frameRate).toEqual({num:600n,den:7n});expect(explicit.historySamples).toBe(80*2*2*7);
  // x = 255 / (2*7) = 18; white@0.5 alpha is trunc(127.5) = 127.
  expect([...explicit.foreground]).toEqual([18,18,18,8,1,2,3,18]);
  // n < 1: x wraps in uint8_t (1*255*2 = 510 -> 254).
  expect([...config('s=600x20:n=1/2:colors=white',1,44100).foreground]).toEqual([254,254,254,254]);
  expect([...config('s=64x32',3,22050,'gray').foreground].filter((_,index)=>index%4===0)).toEqual(Array(3).fill(Math.trunc(Number(BigInt(64*25)*255n/BigInt(3*22050)))%256));
  const pic=config('s=64x32',2,44100,'rgba','showwavespic');
  expect(pic.frameRate).toEqual({num:1n,den:1n});expect([...pic.foreground]).toEqual([127,0,0,127,0,63,0,127]);
  // Failed av_parse_color calls keep earlier RGB, reset alpha to 255, and keep the RGB of a colour with a bad alpha.
  expect([...config('s=10x10:colors=nonsense|cyan@2|0x11223344@0x10',3,8000,'rgba','showwavespic').foreground]).toEqual([255,255,255,255,0,255,255,255,17,34,51,16].map(value=>Math.trunc(value*85/255)));
  // parseutils.c writes rgba_color[3] from an 8-digit hex colour before the @alpha tail fails, so that alpha stays; a named colour
  // with a bad tail keeps alpha 255. x = 255/4 = 63.
  expect([...config('s=10x10:colors=0xff000080@xyz|0x00ff0040@2|#11223344@0.5x|red@bad',4,8000,'rgba','showwavespic').foreground]).toEqual([0xff,0,0,0x80,0,0xff,0,0x40,0x11,0x22,0x33,0x44,0xff,0,0,0xff].map(value=>Math.trunc(value*63/255)));
 });
 it('fails or refuses configurations Native rejects or cannot draw', ()=>{
  const failure=(args:string,channels=1,rate=44100)=>{try{configureShowWaves(parseShowWaves('showwaves',args),{channels,sampleRate:rate},'rgba');}catch(error){return (error as VideoSourceError).status;}return 'accepted';};
  expect(failure('s=64x32:n=0.001')).toBe(234);
  expect(failure('s=64x32:n=1/128')).toBe(null);
  expect(failure('s=64x3:split_channels=1',4)).toBe(null);
  expect(failure('s=64x20000')).toBe(null);
  expect(failure('s=64x32:colors=random')).toBe(null);
  expect(failure('s=64x32:n=1/9000000')).toBe(234);
  expect(failure('s=64x32:n=9000000/9000001')).toBe(null);
  expect(failure('s=64x32',65)).toBe(null);
  expect(failure('s=64x32')).toBe('accepted');
 });
});

describe('showwaves drawing', ()=>{
 const cases:[ShowWavesName,string,number,number][]=[
  ['showwavespic','s=64x32',1,44100],['showwavespic','s=37x19:split_channels=1:scale=log',2,22050],['showwavespic','s=50x30:scale=sqrt:draw=full:filter=peak',3,8000],
  ['showwavespic','s=23x40:scale=cbrt:colors=0x102030|white@0.5',2,48000],['showwavespic','s=16x9:filter=peak:split_channels=1:draw=full',2,44100],
  ['showwaves','s=64x32',1,44100],['showwaves','s=41x30:mode=line:scale=log',2,22050],['showwaves','s=30x24:mode=p2p:scale=cbrt:split_channels=1',2,8000],
  ['showwaves','s=20x16:mode=cline:scale=sqrt:draw=full',1,48000],['showwaves','s=25x20:n=3:mode=point:draw=full:colors=cyan|yellow',2,44100],
  ['showwaves','s=33x18:n=5/2:mode=p2p',3,16000],['showwaves','s=40x20:r=30000/1001:mode=line:draw=full:split_channels=1',2,44100]
 ];
 for(const gray of [false,true])for(const [name,args,channels,rate]of cases)it(`${name}=${args} (${channels} ch, ${rate} Hz, ${gray?'gray':'rgba'}) matches the naive restatement`, ()=>{
  const definition=parseShowWaves(name,args),configuration:ShowWavesConfiguration=configureShowWaves(definition,{channels,sampleRate:rate},gray?'gray':'rgba');
  for(const frames of [0,5,definition.width-1,definition.width,rate>>3,rate>>2]){
   const samples=signal(frames,channels,frames+channels);
   if(name==='showwavespic'){
    const picture=createShowWavesPicture(configuration,BigInt(frames),limits);
    for(let at=0;at<samples.length;at+=1021*channels)picture.push(samples.subarray(at,at+1021*channels));
    const frame=picture.finish(),expected=naivePicture(definition,channels,samples,gray);
    if(expected===null)expect(frame).toBeNull();else{expect(frame?.pts).toBe(0n);expect(Buffer.from(frame!.data).equals(Buffer.from(expected)),`${frames} samples`).toBe(true);}
   }else{
    const stream=createShowWaves(configuration,limits),actual=[];
    for(let at=0;at<samples.length;at+=997*channels)actual.push(...stream.push(samples.subarray(at,at+997*channels)));
    actual.push(...stream.finish());
    const expected=naiveWaves(definition,channels,rate,samples,gray);
    expect(actual.map(frame=>frame.pts),`${frames} samples`).toEqual(expected.map(frame=>frame.pts));
    for(const [index,frame]of actual.entries())expect(Buffer.from(frame.data).equals(Buffer.from(expected[index]!.data)),`${frames} samples, frame ${index}`).toBe(true);
   }
  }
 });
 it('rejects misuse of the streaming instances and budgets', ()=>{
  const waves=configureShowWaves(parseShowWaves('showwaves','s=16x8'),{channels:2,sampleRate:8000},'rgba');
  expect(()=>createShowWaves(waves,{maxFrameBytes:100,maxResidentBytes:1<<20})).toThrow(/frame budget/);
  expect(()=>createShowWaves(waves,{maxFrameBytes:1<<20,maxResidentBytes:100})).toThrow(/resident budget/);
  const stream=createShowWaves(waves,limits);
  expect(()=>stream.push(new Int16Array(3))).toThrow(/whole interleaved/);
  stream.finish();expect(()=>stream.push(new Int16Array(2))).toThrow(/ended/);
  expect(()=>createShowWavesPicture(waves,10n,limits)).toThrow(/showwavespic configuration/);
  const pic=configureShowWaves(parseShowWaves('showwavespic','s=16x8'),{channels:1,sampleRate:8000},'gray');
  const picture=createShowWavesPicture(pic,10n,limits);
  expect(()=>picture.push(new Int16Array(11))).toThrow(/planned sample count/);
  const short=createShowWavesPicture(pic,10n,limits);short.push(new Int16Array(4));expect(()=>short.finish()).toThrow(/planned sample count/);
  expect(()=>createShowWaves(pic,limits)).toThrow(/showwaves configuration/);
 });
});
