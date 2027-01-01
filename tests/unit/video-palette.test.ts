import {expect,it} from 'vitest';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {cPrintfF,PaletteGenerator,PaletteUser,srgbToOklab,oklabToSrgb,lowbias32,libcQsort,libcHeapsort,avQsort,framesyncFrames,parsePalettegenOptions,parsePaletteuseOptions,videoOperator,VideoFilterParseError} from '@edge-ffmpeg/avfilter';
import {createPalettegenConverter} from '../../packages/avfilter/src/video-ops/palettegen.js';

// ---- Independent BigInt restatement of libavfilter/palette.c (C int64 semantics: truncating division).
const K=65535n,K2=K*K,P=511n;
const div=(a:bigint,b:bigint)=>a/b; // BigInt division truncates toward zero like C.
const divRound=(a:bigint,b:bigint)=>(a<0n)!==(b<0n)&&a!==0n?(a-b/2n)/b:(a+b/2n)/b;
const table=(f:(x:number)=>number,n:number,scale:number)=>Array.from({length:n},(_,i)=>Math.round(f(i/(n-1))*scale));
// The tables are regenerated from their documented formulas; vf_palettegen rounds f(x) remapped to [0;K] / [0;255].
const s2l=table(x=>x<0.04045?x/12.92:Math.pow((x+0.055)/1.055,2.4),256,65535).map(BigInt),l2s=table(x=>x<0.0031308?x*12.92:1.055*Math.pow(x,1/2.4)-0.055,512,255).map(BigInt);
const cbrt=(x:bigint)=>{if(x<=0n)return 0n;if(x>=K)return K;let u=div(x*(div(x*(x-144107n),K)+132114n),K)+14379n;for(let i=0;i<2;i++){const u3=u*u*u,den=x+div(2n*u3+K2/2n,K2);u=div(u*(2n*x+div(u3+K2/2n,K2))+den/2n,den);}return u;};
const naiveLab=(c:number)=>{const r=s2l[c>>>16&255]!,g=s2l[c>>>8&255]!,b=s2l[c&255]!;const l=cbrt(div(27015n*r+35149n*g+3372n*b+K/2n,K)),m=cbrt(div(13887n*r+44610n*g+7038n*b+K/2n,K)),s=cbrt(div(5787n*r+18462n*g+41286n*b+K/2n,K));return {L:Number(divRound(13792n*l+52010n*m-267n*s,K)),a:Number(divRound(129628n*l-159158n*m+29530n*s,K)),b:Number(divRound(1698n*l+51299n*m-52997n*s,K))};};
const lin2s=(x:bigint)=>{if(x<=0n)return 0n;if(x>=K)return 255n;const xP=x*P,i=xP/K,m=xP%K;return (m*(l2s[Number(i)+1]!-l2s[Number(i)]!)+K/2n)/K+l2s[Number(i)]!;};
const int32=(v:bigint)=>BigInt.asIntN(32,v);
const naiveSrgb=(c:{L:number;a:number;b:number})=>{const L=BigInt(c.L),A=BigInt(c.a),B=BigInt(c.b);const l_=L+divRound(25974n*A,K)+divRound(14143n*B,K),m_=L+divRound(-6918n*A,K)+divRound(-4185n*B,K),s_=L+divRound(-5864n*A,K)+divRound(-84638n*B,K);
 const l=int32(l_*l_*l_/K2),m=int32(m_*m_*m_/K2),s=int32(s_*s_*s_/K2);
 const r=lin2s(int32((267169n*l-216771n*m+15137n*s+K/2n)/K)),g=lin2s(int32((-83127n*l+171030n*m-22368n*s+K/2n)/K)),b=lin2s(int32((-275n*l-46099n*m+111909n*s+K/2n)/K));return Number(r<<16n|g<<8n|b);};
let seed=99;const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
it('restates the integer OkLab conversions, the sRGB tables and lowbias32 independently',()=>{
 const colors=[0,0xffffff,0xff0000,0x00ff00,0x0000ff,0x808080,0x010101,0xfefefe,...Array.from({length:6000},()=>random()&0xffffff)];
 for(const color of colors){const lab=srgbToOklab(color);expect(lab,color.toString(16)).toEqual(naiveLab(color));expect(oklabToSrgb(lab),color.toString(16)).toBe(naiveSrgb(lab));}
 // Averages of boxes are arbitrary Lab points, including out-of-gamut ones.
 for(let i=0;i<3000;i++){const lab={L:random()%70000-2000,a:random()%40000-20000,b:random()%40000-20000};expect(oklabToSrgb(lab)).toBe(naiveSrgb(lab));}
 for(const x of [0,1,0x7fffffff,0xffffffff,...Array.from({length:500},()=>random())]){
  let v=BigInt(x);v^=v>>16n;v=v*0x7feb352dn&0xffffffffn;v^=v>>15n;v=v*0x846ca68bn&0xffffffffn;v^=v>>16n;expect(lowbias32(x)).toBe(Number(v));
 }
});
it('keeps the reference C library qsort and heapsort element orders for comparator ties, and AV_QSORT sorted',()=>{
 const permutation=(keys:readonly number[],sort:typeof libcQsort)=>{const items=keys.map((key,id)=>({key,id}));sort(items,0,items.length,(a,b)=>(a.key>b.key?1:0)-(a.key<b.key?1:0));return items.map(item=>item.id);};
 // Recorded from the pinned darwin-arm64 host's qsort(3) and heapsort(3).
 expect(permutation([0,0,0,0,0,0,0],libcQsort)).toEqual([0,1,2,3,4,5,6]);
 expect(permutation([1,0,1,0,1,0,1],libcQsort)).toEqual([1,3,5,0,2,4,6]);
 expect(permutation([0,0,0,0,0,0,0,0],libcQsort)).toEqual([7,1,2,3,4,5,6,0]);
 expect(permutation(Array(41).fill(0),libcQsort)).toEqual([40,...Array.from({length:39},(_,i)=>i+1),0]);
 expect(permutation([6,5,4,3,2,1,0],libcQsort)).toEqual([6,5,4,3,2,1,0]);
 for(const n of [0,1,2,5,8,40,41,300,2000])for(const range of [1,3,50,1e9]){
  const keys=Array.from({length:n},()=>random()%range);
  for(const sort of [libcQsort,libcHeapsort,avQsort]){const ids=permutation(keys,sort);expect(ids.map(id=>keys[id])).toEqual([...keys].sort((a,b)=>a-b));expect(new Set(ids).size).toBe(n);}
 }
});
const frame=(pixels:readonly number[],w:number,h:number,pts=0n):VideoFrameData=>{const bytes=new Uint8Array(w*h*4);pixels.forEach((v,i)=>{bytes[4*i]=v&255;bytes[4*i+1]=v>>>8&255;bytes[4*i+2]=v>>>16&255;bytes[4*i+3]=v>>>24;});return {width:w,height:h,pixelFormat:'bgra',planes:[bytes],linesizes:[w*4],pts:{value:pts,timeBase:{num:1n,den:25n}},metadata:{}};};
const words=(f:VideoFrameData)=>Array.from({length:f.width*f.height},(_,i)=>(f.planes[0]![4*i+3]!<<24|f.planes[0]![4*i+2]!<<16|f.planes[0]![4*i+1]!<<8|f.planes[0]![4*i]!)>>>0);
/** A direct median cut over opaque colours (no Lab ties, so the sort order is unambiguous) with BigInt statistics. */
function naivePalette(pixels:readonly number[],maxColors:number,reserve:boolean):number[]{
 const counts=new Map<number,number>();for(const p of pixels)counts.set(p,(counts.get(p)??0)+1);
 const refs=[...counts].map(([color,count])=>({color,count,...naiveLab(color)}));
 type Box={start:number;len:number;avg:{L:number;a:number;b:number};weight:number;axis:number;score:bigint;sorted:number};
 const keys=[['L','a','b'],['L','b','a'],['b','L','a'],['a','L','b'],['b','a','L'],['a','b','L']] as const;
 const stats=(box:Box)=>{let w=0n;const sum={L:0n,a:0n,b:0n};for(const r of refs.slice(box.start,box.start+box.len)){w+=BigInt(r.count);for(const k of ['L','a','b'] as const)sum[k]+=BigInt(r[k])*BigInt(r.count);}
  box.weight=Number(w);box.avg={L:Number(sum.L/w),a:Number(sum.a/w),b:Number(sum.b/w)};const e={L:0n,a:0n,b:0n};for(const r of refs.slice(box.start,box.start+box.len))for(const k of ['L','a','b'] as const){const d=BigInt(r[k]-box.avg[k]);e[k]+=d*d*BigInt(r.count);}
  const [x,y,z]=[e.L,e.a,e.b];box.axis=x>=y?(y>=z?0:x>=z?1:2):(x>=z?3:y>=z?5:4);box.score=[x,y,z].reduce((m,v)=>v>m?v:m);};
 const boxes:Box[]=[{start:0,len:refs.length,avg:{L:0,a:0,b:0},weight:0,axis:0,score:0n,sorted:-1}];stats(boxes[0]!);let box:Box|undefined=boxes[0];
 while(box&&box.len>1){
  if(box.sorted!==box.axis){const [k0,k1,k2]=keys[box.axis]!;const part=refs.slice(box.start,box.start+box.len).sort((p,q)=>p[k0]-q[k0]||p[k1]-q[k1]||p[k2]-q[k2]);refs.splice(box.start,box.len,...part);box.sorted=box.axis;}
  const median=Math.floor((box.weight+1)/2);let weight=0,i=box.start;for(;i<box.start+box.len-2;i++){weight+=refs[i]!.count;if(weight>median)break;}
  const right:Box={start:i+1,len:box.start+box.len-(i+1),avg:{L:0,a:0,b:0},weight:0,axis:0,score:0n,sorted:box.sorted};box.len-=right.len;boxes.push(right);stats(box);stats(right);
  box=boxes.length===maxColors-(reserve?1:0)?undefined:boxes.filter(b=>b.len>=2).reduce<Box|undefined>((best,b)=>!best||b.score>best.score?b:best,undefined);
 }
 const colors=boxes.map(b=>(0xff000000|naiveSrgb(b.avg))>>>0).sort((p,q)=>p-q),out:number[]=[];for(let k=0;k<256;k++)out.push(colors[Math.min(k,colors.length-1)]!);if(reserve)out[255]=0x0000ff00;return out;
}
it('generates the median-cut palette a direct restatement computes, with the reserved transparent entry and stats modes',()=>{
 for(const [w,h,distinct,maxColors,reserve] of [[8,8,5,256,true],[16,12,40,16,true],[20,20,300,64,false],[5,3,15,2,false],[32,32,1000,256,true]] as const){
  const set=Array.from({length:distinct},()=>(0xff000000|random()&0xffffff)>>>0),pixels=Array.from({length:w*h},()=>set[random()%distinct]!);
  const generator=new PaletteGenerator({maxColors,reserveTransparent:reserve,transparencyColor:[0,255,0,255],statsMode:'full'});
  expect(generator.push(frame(pixels,w,h))).toBeNull();const palette=generator.end()!;
  expect([palette.width,palette.height,palette.pixelFormat,palette.pts!.value]).toEqual([16,16,'bgra',0n]);expect(palette.metadata.sampleAspectRatio).toEqual({num:1n,den:1n});
  expect(words(palette),`${w}x${h}/${distinct}/${maxColors}`).toEqual(naivePalette(pixels,maxColors,reserve));expect(generator.end()).toBeNull();
 }
 // diff counts the previous frame's pixels where the frames differ; single gives one palette per frame at its pts.
 const a=Array.from({length:16},(_,i)=>(0xff000000|i*0x10101)>>>0),b=a.map((v,i)=>i<4?0xffff0000:v);
 const diff=new PaletteGenerator({maxColors:256,reserveTransparent:false,transparencyColor:[0,0,0,255],statsMode:'diff'});diff.push(frame(a,4,4));diff.push(frame(b,4,4));
 expect(words(diff.end()!)).toEqual(naivePalette([...a,...a.slice(0,4)],256,false));
 const single=new PaletteGenerator({maxColors:256,reserveTransparent:true,transparencyColor:[255,0,0,255],statsMode:'single'});
 const first=single.push(frame(a,4,4,5n))!,second=single.push(frame(b,4,4,6n))!;expect(first.pts!.value).toBe(5n);expect(second.pts!.value).toBe(6n);expect(words(second)[255]).toBe(0x00ff0000);expect(single.end()).toBeNull();
 expect(new PaletteGenerator({maxColors:256,reserveTransparent:true,transparencyColor:[0,0,0,255],statsMode:'full'}).end()).toBeNull();
});
it('formats lavfi.color_quant_ratio like C "%f" (exact binary ties round half to even)',()=>{
 // Independent restatement: the double is an exact dyadic rational m/2^k; round m*10^6/2^k half to even.
 const naive=(v:number)=>{let k=0;while(!Number.isInteger(v*2**k))k++;const m=BigInt(v*2**k),d=1n<<BigInt(k),n=m*1000000n;let q=n/d;const r=(n-q*d)*2n;if(r>d||(r===d&&q%2n===1n))q++;const s=q.toString().padStart(7,'0');return s.slice(0,-6)+'.'+s.slice(-6);};
 expect(cPrintfF(0.0078125)).toBe('0.007812');expect(cPrintfF(3/128)).toBe('0.023438');expect(cPrintfF(1)).toBe('1.000000');expect(cPrintfF(0)).toBe('0.000000');expect(cPrintfF(1/3)).toBe('0.333333');
 for(let b=1;b<=1024;b++)for(let a=1;a<=Math.min(b,256);a+=a<8?1:7)expect(cPrintfF(a/b),`${a}/${b}`).toBe(naive(a/b));
 // 384 distinct opaque colours into max_colors=3: Native's metadata=print gives lavfi.color_quant_ratio=0.007812.
 const pixels=Array.from({length:384},(_,i)=>(0xff000000|((i*7)&255)<<16|((i>>8)*60)<<8|(i&255))>>>0);
 const generator=new PaletteGenerator({maxColors:3,reserveTransparent:false,transparencyColor:[0,255,0,255],statsMode:'full'});generator.push(frame(pixels,24,16));
 expect(generator.end()!.metadata['lavfi.color_quant_ratio']).toBe('0.007812');
});
it('maps pixels to a nearest palette colour and dithers with the documented kernels',()=>{
 const palette=Array.from({length:256},(_,i)=>(0xff000000|((i*0x9e3779b1)>>>8&0xffffff))>>>0),paletteFrame=frame(palette,16,16);
 const pixels=Array.from({length:12*7},()=>(0xff000000|random()&0xffffff)>>>0),out=new PaletteUser({dither:'none',bayerScale:2,diffMode:'none',newPalette:false,alphaThreshold:128}).apply(frame(pixels,12,7),paletteFrame);
 const sorted=out.planes[1]!;const entries=Array.from({length:256},(_,i)=>(sorted[4*i+3]!<<24|sorted[4*i+2]!<<16|sorted[4*i+1]!<<8|sorted[4*i]!)>>>0);
 // load_colormap sorts the palette by RGB; each index is a palette entry at the brute-force minimum OkLab distance.
 expect(entries).toEqual([...palette].sort((p,q)=>(p&0xffffff)-(q&0xffffff)));
 const d2=(p:number,q:number)=>{const x=naiveLab(p),y=naiveLab(q);return (x.L-y.L)**2+(x.a-y.a)**2+(x.b-y.b)**2;};
 pixels.forEach((p,i)=>expect(d2(p,entries[out.planes[0]![i]!]!)).toBe(Math.min(...entries.map(e=>d2(p,e)))));
 // A transparent palette entry takes every pixel below the alpha threshold (the index before sorting, as Native keeps it).
 const transparent=[...palette];transparent[10]=0x00123456;const alpha=new PaletteUser({dither:'floyd_steinberg',bayerScale:2,diffMode:'none',newPalette:false,alphaThreshold:128}).apply(frame([0x10000000,0x7fffffff,0xff000000,0x20ffffff],2,2),frame(transparent,16,16));
 expect([alpha.planes[0]![0],alpha.planes[0]![1],alpha.planes[0]![3]]).toEqual([10,10,10]);
 // Palette geometry and empty trees are refused.
 expect(()=>new PaletteUser({dither:'none',bayerScale:2,diffMode:'none',newPalette:false,alphaThreshold:128}).apply(frame(pixels,12,7),frame(palette.slice(0,64),8,8))).toThrow('Palette input must contain exactly 256 pixels. Specified input has 8x8=64 pixels');
 expect(()=>new PaletteUser({dither:'none',bayerScale:2,diffMode:'none',newPalette:false,alphaThreshold:128}).apply(frame(pixels,12,7),frame(Array(256).fill(0x00ffffff),16,16))).toThrow('without an opaque colour');
});
it('parses palettegen and paletteuse options like the AVOption tables and refuses unported ones',()=>{
 expect(parsePalettegenOptions(null)).toEqual({maxColors:256,reserveTransparent:true,transparencyColor:[0,255,0,255],statsMode:'full'});
 expect(parsePalettegenOptions('128:0:red:single')).toEqual({maxColors:128,reserveTransparent:false,transparencyColor:[255,0,0,255],statsMode:'single'});
 expect(parsePalettegenOptions('max_colors=10.5:stats_mode=2')).toMatchObject({maxColors:10,statsMode:'single'});
 expect(parsePalettegenOptions('max_colors=max:reserve_transparent=no:stats_mode=diff')).toMatchObject({maxColors:256,reserveTransparent:false,statsMode:'diff'});
 expect(parsePaletteuseOptions(null)).toEqual({dither:'sierra2_4a',bayerScale:2,diffMode:'none',newPalette:false,alphaThreshold:128});
 expect(parsePaletteuseOptions('bayer:4:rectangle:1:10')).toEqual({dither:'bayer',bayerScale:4,diffMode:'rectangle',newPalette:true,alphaThreshold:10});
 expect(parsePaletteuseOptions('dither=0:alpha_threshold=max')).toMatchObject({dither:'none',alphaThreshold:255});
 const status=(f:()=>unknown)=>{try{f();}catch(error){return error instanceof VideoFilterParseError?[error.exitCode,error.message]:['other',String(error)];}return null;};
 expect(status(()=>parsePalettegenOptions('max_colors=1'))).toEqual([222,"Error applying option 'max_colors' to filter 'palettegen': Result too large"]);
 expect(status(()=>parsePalettegenOptions('max_colors=2'))).toEqual([234,'max_colors=2 is only allowed without reserving a transparent color slot']);
 expect(status(()=>parsePalettegenOptions('stats_mode=bogus'))![0]).toBe(234);
 expect(status(()=>parsePalettegenOptions('foo=1'))).toEqual([8,"Error applying option 'foo' to filter 'palettegen': Option not found"]);
 expect(status(()=>parsePalettegenOptions('enable=1'))).toEqual([176,"Timeline ('enable' option) not supported with filter 'palettegen'"]);
 expect(status(()=>parsePalettegenOptions('transparency_color=random'))![0]).toBe(1);
 expect(status(()=>parsePalettegenOptions('1:2:3:4:5'))![0]).toBe(234);
 expect(status(()=>parsePaletteuseOptions('dither=9'))![0]).toBe(222);
 expect(status(()=>parsePaletteuseOptions('new=auto'))![0]).toBe(234);
 expect(status(()=>parsePaletteuseOptions('debug_kdtree=x.dot'))![0]).toBe(1);
 expect(status(()=>parsePaletteuseOptions('threads=2'))![0]).toBe(1);
 expect(status(()=>parsePaletteuseOptions('dither=bayer+1'))![0]).toBe(1);
});
async function* frames(list:readonly (readonly [string,bigint])[]){for(const item of list)yield item;}
const collect=async(main:readonly (readonly [string,bigint])[],palette:readonly (readonly [string,bigint])[],paletteBase={num:1n,den:25n})=>{const events:string[]=[];
 for await(const event of framesyncFrames([{frames:frames(main),timeBase:{num:1n,den:25n},sync:2,before:'stop',after:'infinity'},{frames:frames(palette),timeBase:paletteBase,sync:1,before:'infinity',after:'infinity'}],{take:[0],maxResidentBytes:1<<20,timestamp:item=>({value:item[1],timeBase:{num:1n,den:25n}}),retain:value=>({value,bytes:1,release(){}})}))events.push(`${event.pts.value}:${event.frames.map(f=>f?.[0]??'-').join('')}`);
 return events;};
it('synchronizes the main and palette inputs as ff_framesync_init_dualinput with the paletteuse overrides does',async()=>{
 // One palette frame repeats after its EOF (EXT_INFINITY) and applies before its own timestamp.
 expect(await collect([['a',0n],['b',1n],['c',2n]],[['P',0n]])).toEqual(['0:aP','1:bP','2:cP']);
 expect(await collect([['a',0n],['b',1n],['c',2n]],[['P',2n]])).toEqual(['0:aP','1:bP','2:cP']);
 // A palette stream: each main frame takes the palette current at its time.
 expect(await collect([['a',0n],['b',1n],['c',2n],['d',3n]],[['P',0n],['Q',2n]])).toEqual(['0:aP','1:bP','2:cQ','3:dQ']);
 // Palette frames after the main input ends raise the palette to the sync level and repeat the last main frame, which
 // get_frame kept because the palette had no next frame at the first event (need_copy).
 expect(await collect([['a',0n]],[['P',0n],['Q',5n]])).toEqual(['0:aP','5:aQ']);
 // While the main input runs at sync level 2, palette frames only replace the current palette, without an event.
 expect(await collect([['a',0n],['b',9n]],[['P',0n],['Q',1n]])).toEqual(['0:aP','9:bQ']);
 // A palette input without frames gives main events without a palette (AVERROR_BUG in load_apply_palette).
 expect(await collect([['a',0n],['b',1n]],[])).toEqual(['0:a-','1:b-']);
 expect(await collect([],[['P',0n]])).toEqual([]);
});
it('wraps palettegen as a rate converter and paletteuse as a join with separately negotiated pads',()=>{
 const released:number[]=[],converter=createPalettegenConverter<VideoFrameData>({maxColors:256,reserveTransparent:true,transparencyColor:[0,255,0,255],statsMode:'full'},{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}},{video:f=>f,release:f=>released.push(Number(f.pts!.value))});
 const pixels=Array.from({length:16},(_,i)=>(0xff000000|i*0x30201)>>>0);
 expect([...converter.push(frame(pixels,4,4,0n),0n)]).toEqual([]);expect([...converter.push(frame(pixels,4,4,1n),1n)]).toEqual([]);expect(released).toEqual([0,1]);
 const end=converter.end(2n),outputs=[...end.frames];expect(end.statusPts).toBe(2n);expect(outputs).toHaveLength(1);expect(outputs[0]).toMatchObject({pts:0n,duration:0n});
 expect(words(outputs[0]!.generated!)).toEqual(naivePalette([...pixels,...pixels],256,true));
 expect(()=>createPalettegenConverter({maxColors:256,reserveTransparent:true,transparencyColor:[0,255,0,255],statsMode:'full'},{timeBase:{num:1n,den:25n},frameRate:{num:25n,den:1n}},{})).toThrow('pixel data');
 const gen=videoOperator('palettegen')!,use=videoOperator('paletteuse')!;
 expect([gen.role,gen.paths,gen.chainOnly,gen.formats!({name:'palettegen'} as never)]).toEqual(['rate',['actor','timed'],true,['bgra']]);
 expect(gen.timedGeometry!({} as never,{} as never)).toEqual({width:16,height:16,sampleAspectRatio:{num:1n,den:1n}});
 expect([use.role,use.paths,use.primaryClock,use.framesync]).toEqual(['join',['graph','stream'],true,[{sync:2,before:'stop',after:'infinity'},{sync:1,before:'infinity',after:'infinity'}]]);
 expect(use.padFormats!({} as never)).toEqual({inputs:[['bgra'],['bgra']],outputs:[['pal8']]});
 expect(use.geometry!({} as never,[{format:'bgra',width:7,height:3},{format:'bgra',width:256,height:1}])).toEqual({width:7,height:3});
 expect(()=>use.geometry!({} as never,[{format:'bgra',width:7,height:3},{format:'bgra',width:15,height:15}])).toThrow('Palette input must contain exactly 256 pixels. Specified input has 15x15=225 pixels');
});
