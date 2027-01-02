import {describe,expect,it} from 'vitest';
import {ExecutionError} from '@edge-ffmpeg/core';
import {parseArgv} from '@edge-ffmpeg/cli';
import {Mpeg12EncoderError,Mpeg12VideoEncoder,mpeg12FrameRateIndex,mpeg12FrameRates,mpeg2FrameRates,simpleIdctAddC,simpleIdctAddNeon,simpleIdctPutC,simpleIdctPutNeon,mjpegIdctPermutation} from '@edge-ffmpeg/avcodec';
import type {Mpeg12EncoderOptions,Mpeg12Packet} from '@edge-ffmpeg/avcodec';
import {fcodeTable,ffSqrt,MAX_DMV,MAX_MV,mvPenalty} from '../../packages/avcodec/src/mpeg12/motion.js';
import {dcChromaBits,dcLumBits,mpeg1DefaultIntraMatrix,mpeg1VlcTable,mpeg12Level,mpeg12Run} from '../../packages/avcodec/src/mpeg12/tables.js';
import {mpegVideoPixelFormat,mpegVideoSliceThreads,prepareMpegVideoOutput} from '../../packages/avformat/src/mpeg-video-output.js';
import type {Mpeg12VideoRequest,MpegVideoRequest} from '../../packages/avformat/src/mpeg-video-output.js';

const lcg=(seed:number)=>()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;};
const baseOptions:Mpeg12EncoderOptions={codec:'mpeg2video',width:48,height:32,timeBase:{num:1,den:25},frameRate:{num:25,den:1},sampleAspectRatio:{num:1,den:1},bitRate:200000,bitRateTolerance:4000000,
 globalQuality:472,qmin:2,qmax:31,gopSize:12,maxBFrames:0,threads:1,intraVlc:false,closedGop:false,bitexact:false,dsp:'neon'};
/** A picture with a texture that moves by (f, f / 2) pixels per frame. */
function frames(width:number,height:number,count:number):{planes:[Uint8Array,Uint8Array,Uint8Array];linesizes:[number,number,number];pts:number}[]{
 const cw=(width+1)>>1,ch=(height+1)>>1,out=[];
 for(let f=0;f<count;f++){
  const y=new Uint8Array(width*height),u=new Uint8Array(cw*ch),v=new Uint8Array(cw*ch);
  for(let r=0;r<height;r++)for(let c=0;c<width;c++){const x=c+f,yy=r+(f>>1);y[r*width+c]=(Math.round(128+60*Math.sin(x/5)+40*Math.cos(yy/3))+((x*yy)&15))&255;}
  for(let r=0;r<ch;r++)for(let c=0;c<cw;c++){u[r*cw+c]=(100+r*3+f)&255;v[r*cw+c]=(150+c*2-f)&255;}
  out.push({planes:[y,u,v] as [Uint8Array,Uint8Array,Uint8Array],linesizes:[width,cw,cw] as [number,number,number],pts:f});
 }
 return out;
}
function encodeAll(options:Partial<Mpeg12EncoderOptions>,count:number):Mpeg12Packet[]{
 const opts={...baseOptions,...options},encoder=new Mpeg12VideoEncoder(opts,{maxPacketBytes:1<<22}),out:Mpeg12Packet[]=[];
 for(const frame of frames(opts.width,opts.height,count)){const p=encoder.encode(frame);if(p)out.push(p);}
 for(;;){const p=encoder.encode(null);if(!p)break;out.push(p);}
 return out;
}
/** MSB-first bit reader, independent of the encoder's writer. */
class Bits {
 private at=0;constructor(private readonly data:Uint8Array,start=0){this.at=start*8;}
 read(n:number):number{let v=0;for(let i=0;i<n;i++){const byte=this.data[this.at>>3]??0;v=v*2+((byte>>(7-(this.at&7)))&1);this.at++;}return v;}
 peek(n:number):number{const at=this.at,v=this.read(n);this.at=at;return v;}
 get position(){return this.at;}
 align(){this.at=(this.at+7)&~7;}
}
/** Every start code (00 00 01 xx) with its offset. */
function startCodes(data:Uint8Array):{code:number;at:number}[]{
 const out=[];for(let i=0;i+3<data.length;i++)if(data[i]===0&&data[i+1]===0&&data[i+2]===1){out.push({code:data[i+3]!,at:i});i+=3;}
 return out;
}

describe('MPEG-1/2 video encoder tables and helpers',()=>{
 it('restates mv_penalty from the motion_code VLC lengths (ISO/IEC 11172-2 table B.4) and fcode_tab from the f_code ranges',()=>{
  // motion_code 0..16: 1, 2, 3, 4, 6, 7, 7, 7, 9, 9, 9, 10, 10, 10, 10, 10, 10 bits, plus the sign and f_code - 1 residual bits.
  const codeBits=[1,2,3,4,6,7,7,7,9,9,9,10,10,10,10,10,10];
  for(let f=1;f<=7;f++)for(const mv of [0,1,-1,2,15,16,17,-64,255,-256,1023,1024,4095,-8192,8192]){
   const magnitude=Math.abs(mv),code=mv===0?0:Math.ceil(magnitude/(1<<(f-1)));
   const expected=mv===0?1:code<=16?codeBits[code]!+1+(f-1):12+(f-1);
   expect(mvPenalty[f]![mv+MAX_DMV],`f ${f} mv ${mv}`).toBe(expected);
  }
  for(let mv=-MAX_MV;mv<=MAX_MV;mv++){
   let expected=0;for(let f=1;f<=7;f++)if(mv>=-(8<<f)&&mv<(8<<f)){expected=f;break;}
   expect(fcodeTable[mv+MAX_MV]).toBe(expected);
  }
 });
 it('computes ff_sqrt as the integer square root',()=>{
  for(let a=0;a<70000;a++)expect(ffSqrt(a)).toBe(Math.floor(Math.sqrt(a)));
  for(const a of [1<<20,(1<<24)-1,16777216,99999999,2**31-1,2**32-1])expect(ffSqrt(a),String(a)).toBe(Math.floor(Math.sqrt(a)));
 });
 it('finds the MPEG frame rate codes and MPEG-2 extensions like a direct search of the rate table',()=>{
  // Every listed MPEG-2 rate is value(code) * n / d with n <= 4, d <= 32 for some code 1..8; MPEG-1 accepts codes 1..8 only.
  for(const [num,den] of mpeg2FrameRates){
   const found=mpeg12FrameRateIndex('mpeg2video',{num:den,den:num});expect(found,`${num}/${den}`).not.toBeNull();
   const [bn,bd]=mpeg12FrameRates[found!.index]!;
   expect(BigInt(bn*found!.ext[0])*BigInt(den)).toBe(BigInt(num)*BigInt(bd*found!.ext[1]));
  }
  for(let i=1;i<=8;i++){const [num,den]=mpeg12FrameRates[i]!;expect(mpeg12FrameRateIndex('mpeg1video',{num:den,den:num})).toEqual({index:i,ext:[1,1]});}
  for(const [num,den] of [[15,1],[5,1],[10,1],[12,1],[7,1],[90000,1]] as const)expect(mpeg12FrameRateIndex('mpeg1video',{num:den,den:num}),`${num}/${den}`).toBeNull();
  expect(mpeg12FrameRateIndex('mpeg2video',{num:1,den:7})).toBeNull();
  expect(mpeg12FrameRateIndex('mpeg2video',{num:1,den:10})).toEqual({index:3,ext:[2,5]});
 });
 it('keeps idct_add consistent with idct_put and with a floating-point IDCT',()=>{
  const next=lcg(7),naive=(block:Int16Array)=>{const out=new Float64Array(64);for(let y=0;y<8;y++)for(let x=0;x<8;x++){let s=0;for(let v=0;v<8;v++)for(let u=0;u<8;u++)s+=(u?1:Math.SQRT1_2)*(v?1:Math.SQRT1_2)*block[v*8+u]!*Math.cos((2*x+1)*u*Math.PI/16)*Math.cos((2*y+1)*v*Math.PI/16);out[y*8+x]=s/4;}return out;};
  for(let trial=0;trial<200;trial++){
   const natural=new Int16Array(64);for(let i=0;i<64;i++)natural[i]=i<(trial%64)+1?((next()-128)*(i?2:8))>>((i>>3)+1):0;
   const expected=naive(natural),dest=Uint8Array.from({length:64},()=>next());
   for(const [kind,put,add] of [['neon',simpleIdctPutNeon,simpleIdctAddNeon],['c',simpleIdctPutC,simpleIdctAddC]] as const){
    const permutation=mjpegIdctPermutation(kind),permuted=()=>{const b=new Int16Array(64);for(let i=0;i<64;i++)b[permutation[i]!]=natural[i]!;return b;};
    const zero=new Uint8Array(64),added=new Uint8Array(64),put_=new Uint8Array(64);
    add(permuted(),zero,0,8);put(permuted(),put_,0,8);expect(zero).toEqual(put_);
    added.set(dest);add(permuted(),added,0,8);
    for(let i=0;i<64;i++)expect(Math.abs(added[i]!-Math.min(255,Math.max(0,Math.round(dest[i]!+expected[i]!)))),`${kind} ${trial} ${i}`).toBeLessThanOrEqual(1);
   }
  }
 });
});

describe('MPEG-1/2 video bitstream syntax',()=>{
 it('writes sequence, extension, GOP, picture and slice headers an independent parser reads back',()=>{
  for(const codec of ['mpeg1video','mpeg2video'] as const){
   const packets=encodeAll({codec,width:50,height:34,gopSize:5,sampleAspectRatio:{num:1,den:1},timeBase:{num:1001,den:30000},frameRate:{num:30000,den:1001}},11);
   expect(packets.length).toBe(11);
   expect(packets.map(p=>p.pictType).join('')).toBe('IPPPPIPPPPI');
   packets.forEach((p,i)=>{expect(p.pts).toBe(i);expect(p.key).toBe(p.pictType==='I');});
   const stream=packets[0]!.data,codes=startCodes(stream);
   expect(codes[0]).toEqual({code:0xb3,at:0});
   const b=new Bits(stream,4);
   expect([b.read(12),b.read(12),b.read(4),b.read(4),b.read(18),b.read(1),b.read(10),b.read(1),b.read(1),b.read(1)]).toEqual([50,34,1,4,0x3ffff,1,3,0,0,0]);
   const mbRows=3,slices=codes.filter(c=>c.code>=1&&c.code<=0xaf);
   if(codec==='mpeg2video'){
    expect(codes[1]!.code).toBe(0xb5);
    const e=new Bits(stream,codes[1]!.at+4);
    // sequence_extension: id 1, escape 0, profile Main (4), level Main (8), progressive, 4:2:0, size and rate extensions.
    expect([e.read(4),e.read(1),e.read(3),e.read(4),e.read(1),e.read(2),e.read(2),e.read(2),e.read(12),e.read(1),e.read(8),e.read(1),e.read(2),e.read(5)]).toEqual([1,0,4,8,1,1,0,0,0,1,0,0,0,0]);
    expect(slices.map(s=>s.code)).toEqual([1,2,3]);
   }else expect(slices.map(s=>s.code)).toEqual([1]);
   expect(slices.length).toBe(codec==='mpeg2video'?mbRows:1);
   const gop=codes.find(c=>c.code===0xb8)!,g=new Bits(stream,gop.at+4);
   expect([g.read(1),g.read(5),g.read(6),g.read(1),g.read(6),g.read(6),g.read(1),g.read(1)]).toEqual([0,0,0,1,0,0,1,0]);
   // The second GOP starts at coded picture 5: 5 frames at the nominal 30 fps time code rate; not closed.
   const second=startCodes(packets[5]!.data).find(c=>c.code===0xb8)!,s=new Bits(packets[5]!.data,second.at+4);
   expect([s.read(1),s.read(5),s.read(6),s.read(1),s.read(6),s.read(6),s.read(1)]).toEqual([0,0,0,1,0,5,0]);
   for(const [i,p] of packets.entries()){
    const picture=startCodes(p.data).find(c=>c.code===0)!,r=new Bits(p.data,picture.at+4);
    expect(r.read(10),`temporal_reference ${i}`).toBe(i%5);
    expect(r.read(3)).toBe(p.pictType==='I'?1:2);
    expect(r.read(16)).toBe(0xffff);
   }
  }
 });
 it('reorders B-frames with Native timestamps and temporal references',()=>{
  const packets=encodeAll({maxBFrames:2,gopSize:12},9);
  expect(packets.map(p=>p.pictType).join('')).toBe('IPBBPBBPB'.slice(0,packets.length));
  expect(packets.map(p=>[p.pts,p.dts])).toEqual([[0,-1],[3,0],[1,1],[2,2],[6,3],[4,4],[5,5],[8,6],[7,7]]);
  const refs=packets.map(p=>{const at=startCodes(p.data).find(c=>c.code===0)!.at;return new Bits(p.data,at+4).read(10);});
  expect(refs).toEqual([0,3,1,2,6,4,5,8,7]);
 });
 it('splits slice contexts like ff_mpv_init_duplicate_contexts and keeps one slice per macroblock row in MPEG-2',()=>{
  for(const threads of [1,2,3,8,40]){
   const one=encodeAll({width:32,height:112,threads,codec:'mpeg1video'},1)[0]!.data;
   const slices=startCodes(one).filter(c=>c.code>=1&&c.code<=0xaf).map(c=>c.code);
   const count=Math.min(threads,7),starts=count>1?Array.from({length:count},(_,i)=>Math.floor((7*i+(count>>1))/count)+1):[1];
   expect(slices,`threads ${threads}`).toEqual(starts);
  }
 });
 it('codes intra pictures that a naive MPEG-1 decoder with a floating-point IDCT reconstructs closely',()=>{
  const width=48,height=32,q=2,input=frames(width,height,1)[0]!;
  const packet=encodeAll({codec:'mpeg1video',width,height,gopSize:1,globalQuality:118*q},1)[0]!;
  // Decoding tables from the standard VLCs: DC size codes and the run/level pairs with their lengths.
  const dcLum=[[0b100,3],[0b00,2],[0b01,2],[0b101,3],[0b110,3],[0b1110,4],[0b11110,5],[0b111110,6],[0b1111110,7]];
  const dcChr=[[0b00,2],[0b01,2],[0b10,2],[0b110,3],[0b1110,4],[0b11110,5],[0b111110,6],[0b1111110,7],[0b11111110,8]];
  expect(dcLum.map(e=>e[1])).toEqual([...dcLumBits.slice(0,9)]);expect(dcChr.map(e=>e[1])).toEqual([...dcChromaBits.slice(0,9)]);
  const ac=new Map<string,[number,number]>();for(let i=0;i<111;i++)ac.set(`${mpeg1VlcTable[2*i+1]}:${mpeg1VlcTable[2*i]}`,[mpeg12Run[i]!,mpeg12Level[i]!]);
  const slice=startCodes(packet.data).find(c=>c.code===1)!,b=new Bits(packet.data,slice.at+4);
  expect(b.read(5)).toBe(q);expect(b.read(1)).toBe(0);
  const zigzag=[0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63];
  const recon=[new Float64Array(width*height),new Float64Array(width*height/4),new Float64Array(width*height/4)],pred=[128*8,128*8,128*8];
  const readDc=(table:number[][])=>{for(let len=2;len<=8;len++){const v=b.peek(len);const size=table.findIndex(([code,bits])=>bits===len&&code===v);if(size>=0){b.read(len);if(!size)return 0;const raw=b.read(size);return raw>=(1<<(size-1))?raw:raw-(1<<size)+1;}}throw new Error('bad dc');};
  for(let mb=0;mb<6;mb++){
   expect(b.read(1)).toBe(1);// macroblock_address_increment 1
   expect(b.read(1)).toBe(1);// macroblock_type intra
   for(let n=0;n<6;n++){
    const coeff=new Float64Array(64),component=n<4?0:n-3;
    pred[component]=pred[component]!+readDc(component?dcChr:dcLum)*8;coeff[0]=pred[component]!;
    for(let i=1;;){
     let run:number,level:number;
     if(b.peek(2)===0b10){b.read(2);break;}
     if(b.peek(6)===1){b.read(6);run=b.read(6);let v=b.read(8);if(v===0)v=b.read(8);else if(v===128)v=b.read(8)-256;else if(v>128)v-=256;level=v;}
     else{let found:[number,number]|undefined;let len=2;for(;len<=17&&!found;len++)found=ac.get(`${len}:${b.peek(len)}`);if(!found)throw new Error('bad ac');b.read(len-1);run=found[0];level=b.read(1)?-found[1]:found[1];}
     i+=run;const k=zigzag[i]!;let value=Math.trunc(2*Math.abs(level)*q*mpeg1DefaultIntraMatrix[k]!/16);if(value&&!(value&1))value-=1;coeff[k]=Math.sign(level)*value;i++;
    }
    const plane=n<4?0:n-3,pw=plane?width/2:width,bx=n<4?(mb%3)*16+(n&1)*8:(mb%3)*8,by=n<4?Math.floor(mb/3)*16+(n>>1)*8:Math.floor(mb/3)*8;
    for(let y=0;y<8;y++)for(let x=0;x<8;x++){let s=0;for(let v=0;v<8;v++)for(let u=0;u<8;u++)s+=(u?1:Math.SQRT1_2)*(v?1:Math.SQRT1_2)*coeff[v*8+u]!*Math.cos((2*x+1)*u*Math.PI/16)*Math.cos((2*y+1)*v*Math.PI/16);recon[plane]![(by+y)*pw+bx+x]=s/4;}
   }
  }
  for(let plane=0;plane<3;plane++){
   const source=input.planes[plane]!,out=recon[plane]!;let error=0;
   for(let i=0;i<source.length;i++)error+=(source[i]!-Math.min(255,Math.max(0,Math.round(out[i]!))))**2;
   const psnr=10*Math.log10(255*255/(error/source.length));
   expect(psnr,`plane ${plane}`).toBeGreaterThan(35);
  }
 });
 it('refuses invalid geometry, rates and quantizer limits with the encoder messages',()=>{
  const make=(options:Partial<Mpeg12EncoderOptions>)=>()=>new Mpeg12VideoEncoder({...baseOptions,...options},{maxPacketBytes:1<<20});
  expect(make({codec:'mpeg1video',width:4096+16}),'mpeg1 limit').toThrow(/MPEG-1 video does not support resolutions above 4095x4095/);
  expect(make({width:16384})).toThrow(/does not support resolutions above 16383x16383/);
  expect(make({width:4096,height:64})).toThrow(/multiples of 4096/);
  expect(make({timeBase:{num:1,den:7}})).toThrow(/MPEG-1\/2 does not support 7\/1 fps/);
  expect(make({qmin:5,qmax:4})).toThrow(Mpeg12EncoderError);
  expect(make({maxBFrames:-1})).toThrow(/Invalid number of B-frames/);
  const encoder=new Mpeg12VideoEncoder(baseOptions,{maxPacketBytes:1<<20}),[first,second]=frames(48,32,2);
  encoder.encode({...first!,pts:5});
  expect(()=>encoder.encode({...second!,pts:5})).toThrow(/Invalid pts \(5\) <= last \(5\)/);
  // One frame of encoding delay (no B-frames, not low delay): the second call codes the first picture.
  const small=new Mpeg12VideoEncoder(baseOptions,{maxPacketBytes:64}),[a,b]=frames(48,32,2);
  expect(small.encode(a!)).toBeNull();
  expect(()=>small.encode(b!)).toThrow(/encoded frame too large/);
 });
});

describe('MPEG-1/2 video output options',()=>{
 const prepare=(args:string)=>prepareMpegVideoOutput(parseArgv(args.split(' ')),'darwin-arm64');
 const failure=(args:string)=>{try{prepare(args);}catch(error){return error as ExecutionError;}throw new Error('no failure');};
 it('selects the codec and muxer like av_guess_format and the muxers default codecs',()=>{
  const lavfi='-f lavfi -i testsrc=size=16x16:rate=25';
  expect(prepare(`${lavfi} out.m2v`)!.request).toMatchObject({codec:'mpeg2video',muxer:'mpeg2video',globalQuality:null,bitRate:200000,gopSize:12,maxBFrames:0,threads:0,threadType:3});
  expect(prepare(`${lavfi} out.m1v`)!.request).toMatchObject({codec:'mpeg1video',muxer:'mpeg1video'});
  expect(prepare(`${lavfi} out.ts`)!.request).toMatchObject({codec:'mpeg2video',muxer:'mpegts'});
  expect(prepare(`${lavfi} -c:v mpeg1video out.ts`)!.request).toMatchObject({codec:'mpeg1video',muxer:'mpegts'});
  expect(prepare(`${lavfi} -c:v mpeg2video -bitexact out.mkv`)!.request).toMatchObject({codec:'mpeg2video',muxer:'matroska',codecBitexact:true,formatBitexact:true});
  expect(prepare(`${lavfi} -c:v mpeg2video -f mpeg2video out.bin`)!.request.muxer).toBe('mpeg2video');
  // Without libx264 in the reference build, matroska's default video codec is mpeg4 (tests/unit/mpeg4-video-encoder.test.ts).
  expect(()=>prepare(`${lavfi} out.mkv`)).toThrow(/Matroska output requires -bitexact/);
  expect(prepare(`${lavfi} -bitexact out.mkv`)!.request.codec).toBe('mpeg4');
  expect(prepare('-f rawvideo -video_size 16x16 -i in.yuv -c:v copy out.m2v')).toBeNull();
  expect(prepare('-i in.mp4 -c:v mpeg2video out.ts')).toBeNull();
  expect(prepare(`${lavfi} -c:v rawvideo out.m2v`)).toBeNull();
  const rewritten=prepare(`${lavfi} -c:v mpeg2video -q:v 4 -g 6 -bf 2 -threads 3 -frames:v 5 -pix_fmt yuv420p out.m2v`)!;
  expect(rewritten.command.outputs[0]!.options).toEqual([{name:'-frames:v',value:'5'},{name:'-pix_fmt',value:'yuv420p'},{name:'-f',value:'rawvideo'},{name:'-c:v',value:'rawvideo'}]);
  expect(rewritten.request).toMatchObject({globalQuality:472,gopSize:6,maxBFrames:2,threads:3});
 });
 it('parses the quantizer, bit rate and flag options like av_opt_set',()=>{
  const lavfi='-f lavfi -i testsrc=size=16x16:rate=25 -c:v mpeg2video';
  expect(prepare(`${lavfi} -q:v 2.6 out.m2v`)!.request.globalQuality).toBe(306);
  expect(prepare(`${lavfi} -qscale:v 7 out.m2v`)!.request.globalQuality).toBe(826);
  expect(prepare(`${lavfi} -q:a 9 -q:v 3 out.m2v`)!.request.globalQuality).toBe(354);
  expect(prepare(`${lavfi} -b:v 1.5M out.m2v`)!.request.bitRate).toBe(1500000);
  expect(prepare(`${lavfi} -b 300k out.m2v`)!.request.bitRate).toBe(300000);
  expect(prepare(`${lavfi} -flags +bitexact out.m2v`)!.request).toMatchObject({codecBitexact:true,formatBitexact:false});
  expect(prepare(`${lavfi} -fflags +bitexact out.m2v`)!.request).toMatchObject({codecBitexact:false,formatBitexact:true});
  expect(prepare(`${lavfi} -aspect 16:9 out.m2v`)!.request.displayAspect).toEqual({num:16n,den:9n});
  expect((prepare(`${lavfi} -intra_vlc 1 out.m2v`)!.request as Mpeg12VideoRequest).intraVlc).toBe(true);
  expect(prepare(`${lavfi} -bf 20 out.m2v`)!.request).toMatchObject({maxBFrames:16,warnings:['Too many B-frames requested, maximum is 16.']});
  expect(prepare(`${lavfi} -g 900 out.m2v`)!.request.gopSize).toBe(600);
 });
 it('fails with Native statuses and refuses what is not ported',()=>{
  const lavfi='-f lavfi -i testsrc=size=16x16:rate=25';
  const statuses:readonly (readonly [string,RegExp,number])[]=[
   [`${lavfi} -c:v mpeg2video -bf -1 out.m2v`,/max b frames/,234],[`${lavfi} -c:v mpeg2video -flags +mv4 out.m2v`,/4MV/,234],[`${lavfi} -c:v mpeg2video -flags +qpel out.m2v`,/qpel/,234],
   [`${lavfi} -c:v mpeg1video -flags +ildct out.m1v`,/interlacing not supported/,234],[`${lavfi} -c:v mpeg2video -flags +cgop out.m2v`,/closed gop/,176],[`${lavfi} -c:v mpeg2video -qmin 9 -qmax 3 out.m2v`,/qmin and or qmax/,234],
   [`${lavfi} -c:v mpeg1video -flags +low_delay out.m1v`,/low delay forcing/,234],[`${lavfi} -c:v mpeg2video out.m1v`,/mpeg1video muxer supports only codec mpeg1video/,234],[`${lavfi} -c:v mpeg2video -qmin 100 out.m2v`,/qmin out of range/,222],
  ];
  for(const [args,message,status] of statuses){const error=failure(args);expect(error.message,args).toMatch(message);expect(error.exitCode,args).toBe(status);}
  const refusals:readonly (readonly [string,RegExp])[]=[
   [`${lavfi} -muxrate 1M out.mpg`,/-muxrate "1M" is not implemented/],[`${lavfi} -c:v mpeg2video -f vob -muxdelay 1 out.vob`,/program stream muxer option -muxdelay/],[`${lavfi} -c:v mpeg2video out.avi`,/raw mpeg1video\/mpeg2video muxers/],[`${lavfi} -c:v mpeg2video out.m2ts`,/M2TS/],
   [`${lavfi} -c:v mpeg2video -trellis 2 out.m2v`,/Trellis/],[`${lavfi} -c:v mpeg2video -mbd rd out.m2v`,/Macroblock decisions/],[`${lavfi} -c:v mpeg2video -flags +ildct out.m2v`,/Interlaced/],
   [`${lavfi} -c:v mpeg2video -flags +pass2 out.m2v`,/Two-pass/],[`${lavfi} -c:v mpeg2video -pass 1 out.m2v`,/-pass is not implemented/],[`${lavfi} -c:v mpeg2video -pix_fmt yuv422p out.m2v`,/yuv422p/],
   [`${lavfi} -c:v mpeg2video -alternate_scan 1 out.m2v`,/alternate scan/],[`${lavfi} -c:v mpeg1video -intra_vlc 1 out.m1v`,/mpeg2video encoder option/],[`${lavfi} -c:v mpeg2video -maxrate 2M out.m2v`,/-maxrate/],
   [`${lavfi} -c:v mpeg2video -qmax 50 out.m2v`,/-qmax above 31/],[`${lavfi} -c:v mpeg2video -q:v -2 out.m2v`,/Negative -q:v/],[`${lavfi} -c:v mpeg2video out.mkv`,/requires -bitexact/],
   [`${lavfi} -c:v mpeg2video -c:a mp2 out.ts`,/one video stream/],[`${lavfi} -c:v mpeg2video -q:v 0x4 out.m2v`,/av_strtod/],[`${lavfi} -c:v mpeg2video -fflags +genpts out.m2v`,/format flags/],
  ];
  for(const [args,message] of refusals){const error=failure(args);expect(error.code,args).toBe('unsupported-command');expect(error.message,args).toMatch(message);}
  // The program stream muxers: av_guess_format's choice and their default video codecs.
  expect(prepare(`${lavfi} out.mpg`)!.request).toMatchObject({muxer:'mpeg',codec:'mpeg1video'});
  expect(prepare(`${lavfi} out.vob`)!.request).toMatchObject({muxer:'svcd',codec:'mpeg2video'});
  expect(prepare(`${lavfi} -c:v mpeg2video -f vob out.vob`)!.request).toMatchObject({muxer:'vob',codec:'mpeg2video'});
  expect(prepare(`${lavfi} out.dvd`)!.request).toMatchObject({muxer:'dvd',codec:'mpeg2video'});
  expect(prepare(`${lavfi} -f vcd out.bin`)!.request).toMatchObject({muxer:'vcd',codec:'mpeg1video'});
 });
 it('chooses the encoder format and the slice thread count like ffmpeg',()=>{
  const request=(codec:'mpeg1video'|'mpeg2video',threads=0,threadType=3)=>({codec,threads,threadType} as unknown as MpegVideoRequest);
  expect(mpegVideoPixelFormat(request('mpeg2video'),'rgb24')).toBe('yuv420p');
  expect(mpegVideoPixelFormat(request('mpeg2video'),'gray')).toBe('yuv420p');
  expect(mpegVideoPixelFormat(request('mpeg1video'),'yuv444p')).toBe('yuv420p');
  expect(mpegVideoPixelFormat(request('mpeg2video'),'yuv444p')).toBe('yuv420p');
  expect(()=>mpegVideoPixelFormat(request('mpeg2video'),'yuv422p')).toThrow(/yuv422p input as yuv422p/);
  expect(()=>mpegVideoPixelFormat(request('mpeg2video'),'yuvj420p')).toThrow(/full-range/);
  expect(mpegVideoSliceThreads(request('mpeg2video'),144)).toBe(10);
  expect(mpegVideoSliceThreads(request('mpeg2video'),288)).toBe(16);
  expect(mpegVideoSliceThreads(request('mpeg2video'),16)).toBe(1);
  expect(mpegVideoSliceThreads(request('mpeg2video'),32)).toBe(3);
  expect(mpegVideoSliceThreads(request('mpeg2video',5),288)).toBe(5);
  expect(mpegVideoSliceThreads(request('mpeg2video',5,1),288)).toBe(1);
  expect(mpegVideoSliceThreads(request('mpeg2video',1),288)).toBe(1);
 });
});
