import {describe,expect,it} from 'vitest';
import {Mpeg12DecodeError,Mpeg12UnsupportedError,Mpeg12VideoDecoder,Mpeg12VideoEncoder,splitMpeg12Frames} from '@edge-ffmpeg/avcodec';
import type {Mpeg12DecodedFrame,Mpeg12EncoderOptions,Mpeg12Packet} from '@edge-ffmpeg/avcodec';
import {BitReader,FlatVlc,mbIncrVlc,mpeg1RlVlc,rlLevel,rlRun} from '../../packages/avcodec/src/mpeg12/vlc.js';
import {dcChromaBits,dcLumBits,mbAddrIncrTable,mpeg1DefaultIntraMatrix,mpeg1VlcTable,mpeg12Level,mpeg12Run} from '../../packages/avcodec/src/mpeg12/tables.js';
import {mpegVideoProbe} from '../../packages/avformat/src/mpeg-video-input.js';

const lcg=(seed:number)=>()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;};
const baseOptions:Mpeg12EncoderOptions={codec:'mpeg2video',width:48,height:32,timeBase:{num:1,den:25},frameRate:{num:25,den:1},sampleAspectRatio:{num:1,den:1},bitRate:200000,bitRateTolerance:4000000,
 globalQuality:472,qmin:2,qmax:31,gopSize:12,maxBFrames:0,threads:1,intraVlc:false,closedGop:false,bitexact:false,dsp:'neon'};
type Picture={planes:[Uint8Array,Uint8Array,Uint8Array];linesizes:[number,number,number];pts:number};
/** A picture with a texture that moves by (f, f / 2) pixels per frame. */
function pictures(width:number,height:number,count:number):Picture[]{
 const cw=(width+1)>>1,ch=(height+1)>>1,out:Picture[]=[];
 for(let f=0;f<count;f++){
  const y=new Uint8Array(width*height),u=new Uint8Array(cw*ch),v=new Uint8Array(cw*ch);
  for(let r=0;r<height;r++)for(let c=0;c<width;c++){const x=c+f,yy=r+(f>>1);y[r*width+c]=(Math.round(128+60*Math.sin(x/5)+40*Math.cos(yy/3))+((x*yy)&15))&255;}
  for(let r=0;r<ch;r++)for(let c=0;c<cw;c++){u[r*cw+c]=(100+r*3+f)&255;v[r*cw+c]=(150+c*2-f)&255;}
  out.push({planes:[y,u,v],linesizes:[width,cw,cw],pts:f});
 }
 return out;
}
function encode(options:Partial<Mpeg12EncoderOptions>,count:number):{packets:Mpeg12Packet[];stream:Uint8Array;source:Picture[]}{
 const opts={...baseOptions,...options},encoder=new Mpeg12VideoEncoder(opts,{maxPacketBytes:1<<22}),packets:Mpeg12Packet[]=[],source=pictures(opts.width,opts.height,count);
 for(const frame of source){const p=encoder.encode(frame);if(p)packets.push(p);}
 for(;;){const p=encoder.encode(null);if(!p)break;packets.push(p);}
 const stream=new Uint8Array(packets.reduce((a,p)=>a+p.data.length,0));let at=0;for(const p of packets){stream.set(p.data,at);at+=p.data.length;}
 return {packets,stream,source};
}
function decodeStream(stream:Uint8Array,decoder=new Mpeg12VideoDecoder()):Mpeg12DecodedFrame[]{
 const out:Mpeg12DecodedFrame[]=[];
 for(const [a,b] of splitMpeg12Frames(stream))out.push(...decoder.decode(stream.subarray(a,b)));
 out.push(...decoder.flush());
 return out;
}
const startCodes=(data:Uint8Array)=>{const out:{at:number;code:number}[]=[];for(let i=0;i+3<data.length;i++)if(data[i]===0&&data[i+1]===0&&data[i+2]===1)out.push({at:i,code:data[i+3]!});return out;};
const psnr=(a:Uint8Array,b:Uint8Array)=>{let e=0;for(let i=0;i<a.length;i++)e+=(a[i]!-b[i]!)**2;return e?10*Math.log10(255*255/(e/a.length)):99;};

describe('MPEG-1/2 video decoding tables and bit reader',()=>{
 it('decodes every VLC like a brute-force prefix search over the code tables',()=>{
  // macroblock_address_increment: 33 increments, escape, stuffing and the end-of-slice zero prefix.
  const pairs:[number,number][]=[];for(let i=0;i<36;i++)pairs.push([mbAddrIncrTable[2*i]!,mbAddrIncrTable[2*i+1]!]);
  const next=lcg(3);
  for(let round=0;round<200;round++){
   const symbol=next()%36,[code,len]=pairs[symbol]!,tail=next()&((1<<(16-len))-1);
   const bytes=Uint8Array.of(((code<<(16-len))|tail)>>8,((code<<(16-len))|tail)&255,0,0);
   // Naive: the one table entry whose code is a prefix of the bits.
   const naive=pairs.findIndex(([c,l])=>((bytes[0]!<<8|bytes[1]!)>>>(16-l))===c);
   const reader=new BitReader(bytes);
   expect(mbIncrVlc.decode(reader)).toBe(naive);expect(reader.pos).toBe(pairs[naive]![1]);
  }
  // The AC run/level table (B.14): every code, then the escape and end of block.
  for(let i=0;i<113;i++){
   const code=mpeg1VlcTable[2*i]!,len=mpeg1VlcTable[2*i+1]!,bits=code<<(24-len),reader=new BitReader(Uint8Array.of(bits>>16,(bits>>8)&255,bits&255,0));
   const e=mpeg1RlVlc.decode(reader);expect(reader.pos).toBe(len);
   if(i===111)expect([rlRun(e),rlLevel(e)]).toEqual([65,0]);
   else if(i===112)expect([rlRun(e),rlLevel(e)]).toEqual([0,127]);
   else expect([rlRun(e),rlLevel(e)]).toEqual([mpeg12Run[i]!+1,mpeg12Level[i]!]);
  }
  // An invalid prefix consumes nothing and reports -1, like get_vlc2.
  const flat=new FlatVlc(4,[0b1,0b01],[1,2]),reader=new BitReader(Uint8Array.of(0b00110000));
  expect(flat.decode(reader)).toBe(-1);expect(reader.pos).toBe(0);
  expect([...dcLumBits.slice(0,3)]).toEqual([3,2,2]);expect([...dcChromaBits.slice(0,3)]).toEqual([2,2,2]);
 });
 it('reads bits, signed bits and get_xbits like the unchecked reader, with zero padding past the end',()=>{
  const r=new BitReader(Uint8Array.of(0b10110011,0xff,0x01));
  expect(r.read(3)).toBe(0b101);expect(r.peekSigned(4)).toBe(-7);expect(r.readXbits(3)).toBe(0b100);
  const x=new BitReader(Uint8Array.of(0b01100000));expect(x.readXbits(3)).toBe(0b011-7);
  r.pos=20;expect(r.read(12)).toBe(0b000100000000);expect(r.left()).toBe(-8);
 });
 it('splits an elementary stream into the parser frames: headers join the picture they precede',()=>{
  const {stream,packets}=encode({maxBFrames:2,gopSize:5},11);
  const ranges=splitMpeg12Frames(stream);
  // Naive restatement: a new frame starts at every picture start code, moved back over the sequence/GOP headers before it.
  const codes=startCodes(stream),starts:number[]=[];
  for(let k=0;k<codes.length;k++){
   if(codes[k]!.code!==0x00)continue;
   let at=codes[k]!.at;
   for(let j=k-1;j>=0&&[0xb2,0xb3,0xb5,0xb8].includes(codes[j]!.code);j--)at=codes[j]!.at;
   starts.push(at);
  }
  starts[0]=0;
  expect(ranges.map(r=>r[0])).toEqual(starts);
  expect(ranges.at(-1)![1]).toBe(stream.length);
  expect(ranges.length).toBe(packets.length);
  // The encoder's packets are exactly the parser frames.
  let at=0;expect(ranges).toEqual(packets.map(p=>{const r:[number,number]=[at,at+p.data.length];at+=p.data.length;return r;}));
 });
 it('scores raw elementary streams like mpegvideo_probe',()=>{
  const {stream}=encode({maxBFrames:1},6),one=encode({},1).stream;
  expect(mpegVideoProbe(stream.subarray(0,2048))).toBe(51);
  expect(mpegVideoProbe(one)).toBe(25);
  const pes=new Uint8Array(stream.length+9);pes.set([0,0,1,0xe0,0,0,0x80,0,0]);pes.set(stream,9);
  expect(mpegVideoProbe(pes)).toBe(12);
  const pack=new Uint8Array(stream.length+4);pack.set([0,0,1,0xba]);pack.set(stream,4);
  expect(mpegVideoProbe(pack)).toBe(0);
  expect(mpegVideoProbe(new Uint8Array(4096).fill(0x47))).toBe(0);
 });
});

describe('MPEG-1/2 video decoder',()=>{
 it('reconstructs intra pictures like a naive MPEG-1 decoder with a floating-point IDCT',()=>{
  const width=48,height=32,q=2;
  const {packets,stream}=encode({codec:'mpeg1video',width,height,gopSize:1,globalQuality:118*q},1);
  const packet=packets[0]!.data;
  const dcLum=[[0b100,3],[0b00,2],[0b01,2],[0b101,3],[0b110,3],[0b1110,4],[0b11110,5],[0b111110,6],[0b1111110,7]];
  const dcChr=[[0b00,2],[0b01,2],[0b10,2],[0b110,3],[0b1110,4],[0b11110,5],[0b111110,6],[0b1111110,7],[0b11111110,8]];
  const ac=new Map<string,[number,number]>();for(let i=0;i<111;i++)ac.set(`${mpeg1VlcTable[2*i+1]}:${mpeg1VlcTable[2*i]}`,[mpeg12Run[i]!,mpeg12Level[i]!]);
  const slice=startCodes(packet).find(c=>c.code===1)!,b=new BitReader(packet,slice.at+4);
  expect(b.read(5)).toBe(q);expect(b.read(1)).toBe(0);
  const zigzag=[0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63];
  const recon=[new Float64Array(width*height),new Float64Array(width*height/4),new Float64Array(width*height/4)],pred=[128*8,128*8,128*8];
  const readDc=(table:number[][])=>{for(let len=2;len<=8;len++){const v=b.peek(len);const size=table.findIndex(([code,bits])=>bits===len&&code===v);if(size>=0){b.read(len);if(!size)return 0;const raw=b.read(size);return raw>=(1<<(size-1))?raw:raw-(1<<size)+1;}}throw new Error('bad dc');};
  for(let mb=0;mb<6;mb++){
   expect(b.read(1)).toBe(1);expect(b.read(1)).toBe(1);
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
  for(const idct of ['neon','c'] as const){
   const [frame]=decodeStream(stream,new Mpeg12VideoDecoder({idct}));
   let worst=0,exact=0,total=0;
   for(let plane=0;plane<3;plane++){
    const out=frame!.planes[plane]!,naive=recon[plane]!;
    for(let i=0;i<out.length;i++){const d=Math.abs(out[i]!-Math.min(255,Math.max(0,Math.round(naive[i]!))));worst=Math.max(worst,d);if(!d)exact++;total++;}
   }
   expect(worst,idct).toBeLessThanOrEqual(2);expect(exact/total,idct).toBeGreaterThan(0.9);
  }
 });
 it('reconstructs P- and B-pictures of both codecs close to the source and delays output by one reference picture',()=>{
  for(const codec of ['mpeg1video','mpeg2video'] as const)for(const maxBFrames of [0,2]){
   const {stream,source}=encode({codec,width:64,height:48,maxBFrames,gopSize:6,globalQuality:118*2},13);
   const frames=decodeStream(stream);
   expect(frames.length).toBe(13);
   frames.forEach((frame,index)=>{
    for(let p=0;p<3;p++)expect(psnr(frame.planes[p]!,source[index]!.planes[p]!),`${codec} bf ${maxBFrames} frame ${index} plane ${p}`).toBeGreaterThan(30);
   });
   // Display order: I first, then B-pictures before the P-picture coded ahead of them.
   const coded=encode({codec,width:64,height:48,maxBFrames,gopSize:6,globalQuality:118*2},13).packets;
   expect(frames.map(f=>f.pictType)).toEqual([...coded].sort((a,b)=>a.pts-b.pts).map(p=>p.pictType));
   expect(frames.some(f=>f.pictType==='B')).toBe(maxBFrames>0);
   if(maxBFrames)expect(frames.slice(0,4).map(f=>f.codedNumber)).toEqual([0,2,3,1]);
   expect(frames.every(f=>f.key===(f.pictType==='I')&&f.repeatPict===0&&!f.interlaced&&f.width===64&&f.linesizes[1]===32)).toBe(true);
   const info=frames[0]!.info;
   expect([info.codec,info.frameRate,info.sampleAspectRatio,info.chromaLocation]).toEqual([codec,{num:25,den:1},{num:1,den:1},codec==='mpeg1video'?2:1]);
  }
 });
 it('crops odd sizes, reads the MPEG-2 aspect and frame rate extension like mpeg_decode_postinit',()=>{
  const {stream}=encode({width:33,height:17,sampleAspectRatio:{num:4*17,den:3*33},frameRate:{num:15,den:1},timeBase:{num:1,den:15}},3);
  const frames=decodeStream(stream);
  expect(frames[0]!.planes.map(p=>p.length)).toEqual([33*17,17*9,17*9]);
  // 4:3 display: av_div_q(4/3, 33/17).
  expect(frames[0]!.info.sampleAspectRatio).toEqual({num:68,den:99});
  expect(frames[0]!.info.frameRate).toEqual({num:15,den:1});
  expect(frames[0]!.gopTimecode).toBeGreaterThanOrEqual(0);
 });
 it('reports repeat_pict, top_field_first and key flags as mpeg_field_start sets them',()=>{
  const {stream}=encode({},3);
  const patched=stream.slice();
  // picture coding extension byte 3: top_field_first (0x80) and repeat_first_field (0x02).
  for(const {at} of startCodes(patched).filter(c=>c.code===0xb5&&(patched[c.at+4]!>>4)===8))patched[at+7]=patched[at+7]!|0x82;
  const frames=decodeStream(patched);
  expect(frames.map(f=>[f.repeatPict,f.topFieldFirst])).toEqual([[4,true],[4,true],[4,true]]);
  for(const {at} of startCodes(patched).filter(c=>c.code===0xb5&&(patched[c.at+4]!>>4)===8))patched[at+7]=(patched[at+7]!&~0x80)|0x02;
  expect(decodeStream(patched).map(f=>f.repeatPict)).toEqual([2,2,2]);
 });
 it('refuses field pictures, 4:2:2, scalable extensions and D-pictures, and raises decode errors for damaged data',()=>{
  const {stream}=encode({maxBFrames:1},4),mpeg1=encode({codec:'mpeg1video'},2).stream;
  const patch=(data:Uint8Array,code:number,ext:number|null,offset:number,apply:(v:number)=>number)=>{const out=data.slice();for(const {at} of startCodes(out).filter(c=>c.code===code&&(ext===null||(out[c.at+4]!>>4)===ext)))out[at+offset]=apply(out[at+offset]!);return out;};
  // An interlaced sequence (progressive_sequence 0) whose pictures are top fields (picture_structure 1, progressive_frame 0).
  const field=patch(patch(patch(stream,0xb5,1,5,v=>v&~8),0xb5,8,6,v=>(v&~3)|1),0xb5,8,8,v=>v&~0x80);
  expect(()=>decodeStream(field)).toThrow(Mpeg12UnsupportedError);
  expect(()=>decodeStream(field)).toThrow(/field pictures/);
  // chroma_format 4:2:2 in the sequence extension (byte 1, bits 2..1).
  expect(()=>decodeStream(patch(stream,0xb5,1,5,v=>(v&~6)|4))).toThrow(/4:2:2 chroma is not supported/);
  // A sequence scalable extension (id 5) after the sequence extension.
  const seqExt=startCodes(stream).find(c=>c.code===0xb5)!.at,scalable=new Uint8Array(stream.length+6);
  scalable.set(stream.subarray(0,seqExt));scalable.set([0,0,1,0xb5,0x50,0],seqExt);scalable.set(stream.subarray(seqExt),seqExt+6);
  expect(()=>decodeStream(scalable)).toThrow(/scalable extension/);
  // MPEG-1 picture_coding_type 4 (D-picture): bits 10..12 of the picture header.
  expect(()=>decodeStream(patch(mpeg1,0x00,null,5,v=>(v&~0x38)|0x20))).toThrow(/D-pictures/);
  // A truncated last picture leaves macroblocks undecoded; a corrupted slice is damaged data.
  expect(()=>decodeStream(stream.subarray(0,stream.length-40))).toThrow(Mpeg12DecodeError);
  const corrupt=stream.slice();const slice=startCodes(corrupt).find(c=>c.code===1)!.at;corrupt.fill(0xff,slice+5,slice+12);
  expect(()=>decodeStream(corrupt)).toThrow(Mpeg12DecodeError);
  expect(()=>new Mpeg12VideoDecoder({idct:'x' as never})).toThrow(TypeError);
  expect(()=>decodeStream(stream,new Mpeg12VideoDecoder({maxPixels:100}))).toThrow(/exceeds the configured budget/);
 });
 it('applies the TMPGEXS signature like a naive restatement of mpeg_decode_user_data and flags invalid frame_rate_index',()=>{
  // A flat intra picture: every block's DC is the component's coded DC, all AC zero.
  const width=32,height=32,value=[200,60,180] as const,opts={...baseOptions,codec:'mpeg1video' as const,width,height,gopSize:1},encoder=new Mpeg12VideoEncoder(opts,{maxPacketBytes:1<<20});
  const planes:[Uint8Array,Uint8Array,Uint8Array]=[new Uint8Array(width*height).fill(value[0]),new Uint8Array(width*height/4).fill(value[1]),new Uint8Array(width*height/4).fill(value[2])];
  const packets:Mpeg12Packet[]=[];const first=encoder.encode({planes,linesizes:[width,width/2,width/2],pts:0});if(first)packets.push(first);
  for(;;){const p=encoder.encode(null);if(!p)break;packets.push(p);}
  const stream=new Uint8Array(packets.reduce((a,p)=>a+p.data.length,0));let at=0;for(const p of packets){stream.set(p.data,at);at+=p.data.length;}
  const gop=startCodes(stream).find(c=>c.code===0xb8)!.at;
  const withUser=(offset:number)=>new Uint8Array([...stream.subarray(0,gop),0,0,1,0xb2,...new Array<number>(offset).fill(0x20),0,...[...'TMPGEXS'].map(c=>c.charCodeAt(0)),0,...new Array<number>(30).fill(0xff),...stream.subarray(gop)]);
  const plain=decodeStream(stream)[0]!;
  for(let c=0;c<3;c++)for(const v of plain.planes[c]!)expect(Math.abs(v-value[c]!)).toBeLessThanOrEqual(4);
  for(const offset of [0,19]){
   const frame=decodeStream(withUser(offset))[0]!;
   // Naive: the coded DC differentials (plain - 128 in pixel units at 8-bit precision) now add to a predictor of 128 << 3
   // and are scaled by intra_matrix[0] = 1 instead of 8, so each flat plane reads 128 + (plain - 128) / 8.
   for(let c=0;c<3;c++){const coded=plain.planes[c]![0]!-128;for(const v of frame.planes[c]!)expect(Math.abs(v-(128+coded/8)),`${offset} ${c}`).toBeLessThanOrEqual(1);}
  }
  // Outside the 20-position window the signature is ignored.
  expect(decodeStream(withUser(20))[0]!.planes[0]).toEqual(plain.planes[0]);
  // frame_rate_index 0/14/15 is replaced by index 1 and flagged.
  const seq=startCodes(stream).find(c=>c.code===0xb3)!.at;
  for(const index of [0,14,15,3]){
   const patched=stream.slice();patched[seq+7]=(patched[seq+7]!&0xf0)|index;
   const decoder=new Mpeg12VideoDecoder(),frame=decodeStream(patched,decoder)[0]!;
   expect(decoder.invalidFrameRateIndex,String(index)).toBe(index!==3);
   expect(frame.info.frameRate,String(index)).toEqual(index===3?{num:25,den:1}:{num:24000,den:1001});
  }
 });
 it('skips open-GOP B-pictures without a forward reference and counts them',()=>{
  const {stream}=encode({maxBFrames:2,gopSize:4},10);
  const gops=startCodes(stream).filter(c=>c.code===0xb8).map(c=>c.at);
  const cut=new Uint8Array([...stream.subarray(0,gops[0]),...stream.subarray(gops[1])]);
  const decoder=new Mpeg12VideoDecoder(),frames=decodeStream(cut,decoder);
  expect(decoder.skippedPictures).toBe(2);
  expect(frames[0]!.pictType).toBe('I');
 });
});
