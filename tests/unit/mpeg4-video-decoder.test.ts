import {describe,expect,it} from 'vitest';
import {Mpeg4DecodeError,Mpeg4UnsupportedError,Mpeg4VideoDecoder,Mpeg4VideoEncoder,splitMpeg4Frames} from '@edge-ffmpeg/avcodec';
import type {Mpeg4DecodedFrame,Mpeg4EncoderOptions,Mpeg4Packet} from '@edge-ffmpeg/avcodec';
import {BitReader} from '../../packages/avcodec/src/mpeg12/vlc.js';
import {h263RlInter,mpeg4RlIntra,RL_ESCAPE,RL_ILLEGAL} from '../../packages/avcodec/src/mpeg4/vlc.js';
import {interLevel,interRun,interVlc,intraLevel,intraRun,intraVlc} from '../../packages/avcodec/src/mpeg4/tables.js';
import {xvidIdct} from '../../packages/avcodec/src/mpeg4/xvid-idct.js';
import {m4vProbe} from '../../packages/avformat/src/mpeg4-video-input.js';
import {concat,notCodedVops,replaceUserData} from '../helpers/mpeg4-synth.js';

const baseOptions:Mpeg4EncoderOptions={width:64,height:48,timeBase:{num:1,den:25},frameRate:{num:25,den:1},sampleAspectRatio:{num:1,den:1},bitRate:200000,bitRateTolerance:4000000,
 globalQuality:236,qmin:2,qmax:31,gopSize:12,threads:1,bitexact:false,acPred:false,globalHeader:false,dsp:'neon'};
interface Frame {planes:[Uint8Array,Uint8Array,Uint8Array];linesizes:[number,number,number];pts:number}
/** A moving texture, so P macroblocks carry vectors and residuals. */
function frames(width:number,height:number,count:number):Frame[]{
 const cw=(width+1)>>1,ch=(height+1)>>1,out:Frame[]=[];
 for(let f=0;f<count;f++){
  const y=new Uint8Array(width*height),u=new Uint8Array(cw*ch),v=new Uint8Array(cw*ch);
  for(let r=0;r<height;r++)for(let c=0;c<width;c++){const x=c+2*f,yy=r+f;y[r*width+c]=(Math.round(128+60*Math.sin(x/5)+40*Math.cos(yy/3))+((x*yy)&15))&255;}
  for(let r=0;r<ch;r++)for(let c=0;c<cw;c++){u[r*cw+c]=(100+r*3+f+((c+f)&7))&255;v[r*cw+c]=(150+c*2-f)&255;}
  out.push({planes:[y,u,v],linesizes:[width,cw,cw],pts:f});
 }
 return out;
}
function encode(options:Partial<Mpeg4EncoderOptions>,input:readonly Frame[]):{packets:Mpeg4Packet[];extradata:Uint8Array|null}{
 const encoder=new Mpeg4VideoEncoder({...baseOptions,...options},{maxPacketBytes:1<<22}),packets:Mpeg4Packet[]=[];
 for(const frame of input){const p=encoder.encode(frame);if(p)packets.push(p);}
 for(;;){const p=encoder.encode(null);if(!p)break;packets.push(p);}
 return {packets,extradata:encoder.extradata};
}
function decodeAll(decoder:Mpeg4VideoDecoder,packets:readonly Uint8Array[]):Mpeg4DecodedFrame[]{
 const out:Mpeg4DecodedFrame[]=[];
 packets.forEach((packet,i)=>out.push(...decoder.decode(packet,i)));
 out.push(...decoder.flush());
 return out;
}
function psnr(a:Uint8Array,b:Uint8Array):number{let sum=0;for(let i=0;i<a.length;i++){const d=a[i]!-b[i]!;sum+=d*d;}return sum?10*Math.log10(255*255*a.length/sum):99;}

/** MSB-first bit writer for synthesized headers. */
class Bits {
 private bits='';
 put(value:number,count:number):this{this.bits+=(value>>>0).toString(2).padStart(32,'0').slice(32-count);return this;}
 startCode(code:number):this{this.align();return this.put(0x000001,24).put(code,8);}
 align():this{while(this.bits.length%8)this.bits+='0';return this;}
 stuff():this{this.bits+='0';while(this.bits.length%8)this.bits+='1';return this;}
 bytes():Uint8Array{this.align();const out=new Uint8Array(this.bits.length/8);for(let i=0;i<out.length;i++)out[i]=parseInt(this.bits.slice(8*i,8*i+8),2);return out;}
}
interface VolFields {readonly voType?:number;readonly verId?:number;readonly shape?:number;readonly interlaced?:number;readonly sprite?:number;readonly notEightBit?:boolean;readonly quarterSample?:number;readonly dataPartitioning?:number;readonly scalability?:number;readonly width?:number;readonly height?:number}
/** A VOS/VO/VOL header with the given fields, then an I-VOP holding `mbs` flat macroblocks (DC only). */
function synthStream(fields:VolFields={},mbs=4):Uint8Array{
 const b=new Bits(),verId=fields.verId??1,width=fields.width??32,height=fields.height??32;
 b.startCode(0xb0).put(1,8).startCode(0xb5).put(0,1).put(1,4).put(0,1).align().startCode(0x00).startCode(0x20);
 b.put(0,1).put(fields.voType??1,8);
 if(verId!==1)b.put(1,1).put(verId,4).put(1,3);else b.put(0,1);
 b.put(1,4).put(0,1).put(fields.shape??0,2).put(1,1).put(25,16).put(1,1).put(0,1);
 b.put(1,1).put(width,13).put(1,1).put(height,13).put(1,1).put(fields.interlaced??0,1).put(1,1);
 if(verId===1)b.put(fields.sprite??0,1);else b.put(fields.sprite??0,2);
 if(fields.notEightBit)b.put(1,1).put(5,4).put(10,4);else b.put(0,1);
 b.put(0,1);
 if(verId!==1)b.put(fields.quarterSample??0,1);
 b.put(1,1).put(1,1).put(fields.dataPartitioning??0,1);
 if(fields.dataPartitioning)b.put(0,1);
 if(verId!==1)b.put(0,1).put(0,1);
 b.put(fields.scalability??0,1);
 if(fields.scalability)b.put(0,1).put(0,4).put(0,1).put(1,5).put(1,5).put(1,5).put(1,5).put(0,1);
 b.stuff();
 // I-VOP: time 0, coded, intra_dc_vlc_thr 0, qscale 8; each macroblock: MCBPC '1' (cbpc 0), ac_pred 0, CBPY '0011' (none
 // coded), six DC size-0 codes (luma '011', chroma '11').
 b.startCode(0xb6).put(0,2).put(0,1).put(1,1).put(0,5).put(1,1).put(1,1).put(0,3).put(8,5);
 for(let i=0;i<mbs;i++){b.put(1,1).put(0,1).put(3,4);for(let k=0;k<4;k++)b.put(3,3);b.put(3,2).put(3,2);}
 b.stuff();
 return b.bytes();
}

describe('MPEG-4 Part 2 decoder tables',()=>{
 it('decodes the intra and inter RL codes like a brute-force prefix search of the code tables',()=>{
  for(const [table,vlc,runs,levels,last] of [[mpeg4RlIntra,intraVlc,intraRun,intraLevel,67],[h263RlInter,interVlc,interRun,interLevel,58]] as const){
   for(let pattern=0;pattern<4096;pattern++){
    let expected:{run:number;level:number;len:number}|null=null;
    for(let i=0;i<=102;i++){
     const code=vlc[2*i]!,len=vlc[2*i+1]!;
     if(pattern>>(12-len)===code){expected=i===102?{run:66,level:RL_ESCAPE,len}:{run:runs[i]!+1+(i>=last?192:0),level:levels[i]!,len};break;}
    }
    const reader=new BitReader(Uint8Array.of(pattern>>4,(pattern&15)<<4,0,0));
    table.decode(reader);
    if(expected){expect([table.run,table.level,reader.pos]).toEqual([expected.run,expected.level,expected.len]);}
    else{expect(table.level).toBe(RL_ILLEGAL);expect(reader.pos).toBe(0);}
   }
   // max_level[last][run] and max_run[last][level] restated from the tables.
   for(let i=0;i<102;i++){
    const l=i>=last?1:0;
    expect(table.maxLevel[l]![runs[i]!]).toBeGreaterThanOrEqual(levels[i]!);
    expect(table.maxRun[l]![levels[i]!]).toBeGreaterThanOrEqual(runs[i]!);
   }
  }
 });
 it('runs the Xvid IDCT within one step of the reference inverse DCT and exactly for DC-only blocks',()=>{
  let seed=7;const random=()=>{seed=(seed*1103515245+12345)>>>0;return seed/4294967296;};
  const reference=(block:Int16Array)=>{
   const out=new Float64Array(64),c=(k:number)=>k?1:Math.SQRT1_2;
   for(let y=0;y<8;y++)for(let x=0;x<8;x++){let sum=0;for(let v=0;v<8;v++)for(let u=0;u<8;u++)sum+=c(u)*c(v)*block[v*8+u]!*Math.cos((2*x+1)*u*Math.PI/16)*Math.cos((2*y+1)*v*Math.PI/16);out[y*8+x]=sum/4;}
   return out;
  };
  let worst=0;
  for(let t=0;t<400;t++){
   const block=new Int16Array(64);
   for(let i=0;i<64;i++)if(random()<0.3)block[i]=Math.round((random()*2-1)*(i?256:1024));
   const expected=reference(block),actual=block.slice();xvidIdct(actual);
   for(let i=0;i<64;i++)worst=Math.max(worst,Math.abs(actual[i]!-Math.round(expected[i]!)));
  }
  expect(worst).toBeLessThanOrEqual(1);
  for(const dc of [-2048,-8,0,8,64,1024,2040]){const block=new Int16Array(64);block[0]=dc;xvidIdct(block);expect(new Set(block)).toEqual(new Set([Math.round(dc/8)]));}
 });
});

describe('MPEG-4 Part 2 framing and probing',()=>{
 /** The parser split restated: frames end before the first start code other than 0x1b7/0x1b8 that follows a VOP start code. */
 function naiveSplit(data:Uint8Array):Array<[number,number]>{
  const codes:number[]=[];
  for(let i=0;i+3<data.length;i++)if(data[i]===0&&data[i+1]===0&&data[i+2]===1)codes.push(i);
  const out:Array<[number,number]>=[];let start=0,afterVop=false;
  for(const at of codes){
   const code=data[at+3]!;
   if(afterVop&&code!==0xb7&&code!==0xb8&&at>start){out.push([start,at]);start=at;afterVop=false;}
   if(code===0xb6&&at>=start)afterVop=true;
  }
  if(start<data.length)out.push([start,data.length]);
  return out;
 }
 it('splits elementary streams like the mpeg4video parser',()=>{
  for(const options of [{},{gopSize:3},{threads:3},{acPred:true}] as Partial<Mpeg4EncoderOptions>[]){
   const {packets}=encode(options,frames(48,32,7)),stream=concat(packets.map(packet=>packet.data));
   const split=splitMpeg4Frames(stream);
   expect(split).toEqual(naiveSplit(stream));
   expect(split.map(([start,end])=>stream.subarray(start,end))).toEqual(packets.map(packet=>packet.data));
  }
  expect(splitMpeg4Frames(Uint8Array.of(0,0,1,0xb0,1,2,3))).toEqual([[0,7]]);
  expect(splitMpeg4Frames(new Uint8Array(0))).toEqual([]);
 });
 it('scores streams like mpeg4video_probe',()=>{
  const {packets}=encode({},frames(48,32,4)),stream=concat(packets.map(packet=>packet.data));
  expect(m4vProbe(stream)).toBe(50);
  expect(m4vProbe(packets[0]!.data)).toBe(25);
  expect(m4vProbe(concat([stream,Uint8Array.of(0,0,1,0xc5)]))).toBe(5);
  expect(m4vProbe(Uint8Array.of(0,0,1,0xb6,0,0,1,0xb6))).toBe(0);
  expect(m4vProbe(new Uint8Array(64))).toBe(0);
 });
});

describe('MPEG-4 Part 2 decoder',()=>{
 it('decodes the port encoder\'s I/P streams close to the source with both simple IDCTs, unaligned sizes, slices, AC prediction and global headers',()=>{
  for(const [width,height,options] of [[64,48,{}],[45,29,{gopSize:4}],[80,64,{threads:3,acPred:true}],[64,48,{globalHeader:true}],[33,17,{globalQuality:118}]] as const){
   const input=frames(width,height,8),{packets,extradata}=encode({width,height,...options},input);
   const outputs=(['neon','c'] as const).map(idct=>decodeAll(new Mpeg4VideoDecoder({idct,...(extradata?{extradata}:{})}),packets.map(packet=>packet.data)));
   for(const decoded of outputs){
    expect(decoded.length).toBe(8);
    decoded.forEach((frame,i)=>{
     expect([frame.width,frame.height,frame.pixelFormat]).toEqual([width,height,'yuv420p']);
     expect(frame.pictType).toBe(i%(options.gopSize??12)===0?'I':'P');
     expect(frame.time).toBe(i);
     expect(psnr(frame.planes[0],input[i]!.planes[0])).toBeGreaterThan(24);
    });
   }
   // The NEON and C simple IDCTs round differently; the pictures stay within a few levels of each other.
   outputs[0]!.forEach((frame,i)=>expect(psnr(frame.planes[0],outputs[1]![i]!.planes[0])).toBeGreaterThan(38));
   const info=outputs[0]![0]!.info;
   expect([info.lowDelay,info.frameRate,info.sampleAspectRatio,info.idct]).toEqual([true,{num:25,den:1},{num:1,den:1},'neon']);
  }
 });
 it('drops not-coded VOPs and repeats the last reference on the flush after a trailing one',()=>{
  const {packets}=encode({},frames(48,32,6)),data=packets.map(packet=>packet.data);
  const plain=decodeAll(new Mpeg4VideoDecoder(),data);
  const middle=decodeAll(new Mpeg4VideoDecoder(),data.map((packet,i)=>i===3?notCodedVops(packet,5,[0]):packet));
  expect(middle.length).toBe(5);
  expect(middle.slice(0,3).map(frame=>frame.planes[0])).toEqual(plain.slice(0,3).map(frame=>frame.planes[0]));
  const decoder=new Mpeg4VideoDecoder(),trailing=decodeAll(decoder,data.map((packet,i)=>i===5?notCodedVops(packet,5,[0]):packet));
  expect(trailing.length).toBe(6);
  expect(trailing[5]!.repeated).toBe(true);
  expect(trailing[5]!.tag).toBe(5);
  expect(trailing[5]!.planes).toEqual(trailing[4]!.planes);
  expect(decoder.notCodedVops).toBe(1);
  expect(decoder.vopTimes).toEqual([0,1,2,3,4,5]);
 });
 it('switches to the Xvid IDCT for Xvid user data and codec tags unless -idct overrides the algorithm',()=>{
  const {packets}=encode({},frames(48,32,3)),data=packets.map(packet=>packet.data);
  const xvid=data.map((packet,i)=>i===0?replaceUserData(packet,new TextEncoder().encode('XviD0050abcd')):packet);
  expect(decodeAll(new Mpeg4VideoDecoder(),xvid)[0]!.info.idct).toBe('xvid');
  expect(decodeAll(new Mpeg4VideoDecoder({idct:'c',autoIdct:false}),xvid)[0]!.info.idct).toBe('c');
  // The XVID FourCC applies only without version user data (here a bitexact stream); the Lavc string wins over it.
  expect(decodeAll(new Mpeg4VideoDecoder({codecTag:0x44495658}),data)[0]!.info.idct).toBe('neon');
  const bitexact=encode({bitexact:true},frames(48,32,3)).packets.map(packet=>packet.data);
  const tagged=decodeAll(new Mpeg4VideoDecoder({codecTag:0x44495658}),bitexact);
  expect(tagged[0]!.info.idct).toBe('xvid');
  expect(psnr(tagged[2]!.planes[0],decodeAll(new Mpeg4VideoDecoder({idct:'c'}),bitexact)[2]!.planes[0])).toBeGreaterThan(38);
  expect(decodeAll(new Mpeg4VideoDecoder(),data)[0]!.info.idct).toBe('neon');
 });
 it('decodes a synthesized flat I-VOP and refuses the unported VOL tools',()=>{
  // DC size 0 against the 1024 predictor: luma reconstructs DC 1024 (dc_scale 16 at qscale 8), chroma 1020 (the predictor
  // 1024 / 10 rounds to 102). Both simple IDCTs then give flat planes near 128; the C and NEON roundings of a DC-only block
  // may differ by one.
  for(const idct of ['neon','c'] as const){
   const flat=decodeAll(new Mpeg4VideoDecoder({idct}),[synthStream()]);
   expect(flat.length).toBe(1);
   for(const plane of flat[0]!.planes){const values=[...new Set(plane)];expect(values.length).toBe(1);expect(Math.abs(values[0]!-127.75)).toBeLessThan(1);}
  }
  const cases:readonly (readonly [VolFields,RegExp])[]=[
   [{verId:2,quarterSample:1},/quarter-pel/],[{interlaced:1},/Interlaced/],[{sprite:1},/static sprites/],[{verId:2,sprite:2},/GMC/],
   [{dataPartitioning:1},/data partitioning/],[{shape:1},/shape/],[{notEightBit:true},/10-bit/],[{voType:0x0e},/studio/],[{scalability:1},/scalability/],
  ];
  for(const [fields,message] of cases){
   expect(()=>decodeAll(new Mpeg4VideoDecoder(),[synthStream(fields)])).toThrow(Mpeg4UnsupportedError);
   expect(()=>decodeAll(new Mpeg4VideoDecoder(),[synthStream(fields)])).toThrow(message);
  }
  expect(()=>new Mpeg4VideoDecoder({maxPixels:100}).decode(synthStream())).toThrow(/exceeds the configured budget/);
 });
 it('raises decode errors for damaged data instead of concealing it',()=>{
  const {packets}=encode({},frames(48,32,3)),data=packets.map(packet=>packet.data);
  expect(()=>decodeAll(new Mpeg4VideoDecoder(),[data[0]!.subarray(0,data[0]!.length-40)])).toThrow(Mpeg4DecodeError);
  // A VOP without the VOL before it.
  const vop=data[1]!,at=vop.findIndex((_,i)=>vop[i]===0&&vop[i+1]===0&&vop[i+2]===1&&vop[i+3]===0xb6);
  expect(()=>new Mpeg4VideoDecoder().decode(vop.subarray(at))).toThrow(/without a preceding VOL/);
  // The no-VOL rejection is marked so the route can keep going like Native (the packet is dropped, decoding continues),
  // and the decoder stays without stream info until a VOL arrives.
  const headless=new Mpeg4VideoDecoder();
  for(let k=0;k<2;k++){
   let caught:unknown=null;try{headless.decode(vop.subarray(at));}catch(error){caught=error;}
   expect(caught).toBeInstanceOf(Mpeg4DecodeError);expect((caught as Mpeg4DecodeError).reason).toBe('no-vol');
  }
  expect(headless.streamInfo).toBeNull();
  let truncated:unknown=null;try{decodeAll(new Mpeg4VideoDecoder(),[data[0]!.subarray(0,data[0]!.length-40)]);}catch(error){truncated=error;}
  expect((truncated as Mpeg4DecodeError).reason).toBeNull();
  // A stream that starts with a P-VOP.
  expect(()=>decodeAll(new Mpeg4VideoDecoder(),[concat([data[0]!.subarray(0,data[0]!.findIndex((_,i)=>data[0]![i]===0&&data[0]![i+1]===0&&data[0]![i+2]===1&&data[0]![i+3]===0xb3)),vop])])).toThrow(/do not start with an I-VOP/);
  expect(()=>new Mpeg4VideoDecoder({idct:'x' as 'c'})).toThrow(TypeError);
 });
});
