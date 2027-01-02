import {mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterAll,describe,expect,it} from 'vitest';
import {WebpBitReader,WebpBudgetError,WebpDecodeError,WebpUnsupportedError,alphaInversePrediction,buildWebpVlc,decodeWebp,decodeWebpLossless,imageSizeValid,inversePredict,readWebpVlc,webpAnimProbeScore,webpProbeScore} from '@edge-ffmpeg/avcodec';
import type {WebpCodecContext} from '@edge-ffmpeg/avcodec';
import {WebpParser,webpPipePackets} from '@edge-ffmpeg/containers';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {Vp8lBitWriter,packedPredictorFile,vp8lFile,writeVp8l} from '../helpers/webp-synth.js';
import type {Argb} from '../helpers/webp-synth.js';

const fixtures=resolve('tests/fixtures/webp');
const fixture=(name:string)=>new Uint8Array(readFileSync(join(fixtures,name)));
const rng=(seed:number)=>()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
const clip8=(v:number)=>Math.max(0,Math.min(255,v));
const int8=(v:number)=>(v<<24)>>24;

describe('WebP lossless entropy coding',()=>{
  /** A canonical prefix code read bit by bit (RFC 9649 section 3.7.2), the restatement of the table lookup. */
  function naiveDecoder(lengths:readonly number[]){
    const codes:{len:number;code:number;symbol:number}[]=[];let code=0;
    for(let len=1;len<=15;len++){for(let symbol=0;symbol<lengths.length;symbol++)if(lengths[symbol]===len)codes.push({len,code:code++,symbol});code<<=1;}
    return (bits:()=>number)=>{let value=0;for(let len=1;len<=15;len++){value=(value<<1)|bits();const hit=codes.find(entry=>entry.len===len&&entry.code===value);if(hit)return hit.symbol;}throw new Error('no code');};
  }
  it('decodes complete canonical codes like a bit-by-bit decoder, including two-level (over 8-bit) codes',()=>{
    for(let seed=1;seed<=40;seed++){
      const random=rng(seed),size=2+Math.floor(random()*280);
      // Kraft-complete lengths: split a random leaf until the alphabet is covered, lengths up to 15.
      const leaves=[0];
      while(leaves.length<size){const candidates=leaves.map((len,i)=>[len,i] as const).filter(([len])=>len<15);if(!candidates.length)break;const [len,i]=candidates[Math.floor(random()*candidates.length)]!;leaves.splice(i,1,len+1,len+1);}
      const lengths=Array.from({length:size},(_,i)=>leaves[i]??0);
      const order=[...lengths.keys()].filter(i=>lengths[i]).sort((a,b)=>lengths[a]!-lengths[b]!||a-b);
      const vlc=buildWebpVlc(order.map(i=>lengths[i]!),order,order.length);
      const decode=naiveDecoder(lengths);
      // A stream of symbols written MSB-first per code into the LSB-first bit order.
      const symbols=Array.from({length:300},()=>order[Math.floor(random()*order.length)]!);
      const writer=new Vp8lBitWriter(),table=new Map<number,{len:number;code:number}>();
      {let code=0;for(let len=1;len<=15;len++){for(let s=0;s<size;s++)if(lengths[s]===len)table.set(s,{len,code:code++});code<<=1;}}
      for(const s of symbols){const {len,code}=table.get(s)!;for(let b=len-1;b>=0;b--)writer.put((code>>b)&1,1);}
      const bytes=writer.bytes(),reader=new WebpBitReader(bytes,0,bytes.length);
      let bit=0;const naive=()=>(bytes[bit>>3]!>>(bit++&7))&1;
      for(const s of symbols){expect(readWebpVlc(reader,vlc)).toBe(s);expect(decode(naive)).toBe(s);}
      expect(reader.index).toBe(bit);
    }
  });
  it('rejects over-subscribed codes and returns -1 without consuming bits for unused first-level codes',()=>{
    expect(()=>buildWebpVlc([1,1,1],[0,1,2],3)).toThrow(/Overdetermined/);
    const vlc=buildWebpVlc([1,2],[7,9],2);
    const reader=new WebpBitReader(Uint8Array.of(0b11),0,1);
    // '0' -> 7 (LSB first), then '11' is unused: -1 with no bits consumed.
    const zero=new WebpBitReader(Uint8Array.of(0),0,1);expect(readWebpVlc(zero,vlc)).toBe(7);expect(zero.index).toBe(1);
    expect(readWebpVlc(reader,vlc)).toBe(-1);expect(reader.index).toBe(0);
  });
  it('clamps the checked reader at eight bits past the end and reads the following bytes',()=>{
    const data=Uint8Array.of(0xff,0xa5,0x5a);
    const reader=new WebpBitReader(data,0,1);
    expect(reader.bits(8)).toBe(0xff);expect(reader.bits(8)).toBe(0xa5);expect(reader.left()).toBe(-8);
    expect(reader.bits(8)).toBe(0x5a);expect(reader.index).toBe(16);
  });
});

describe('WebP lossless transforms',()=>{
  /** RFC 9649 section 4.1 predictors, restated: Average2, Select by Manhattan distance, ClampAddSubtractFull/Half. */
  function specPredict(mode:number,L:Argb,TL:Argb,T:Argb,TR:Argb):number[]{
    const avg=(a:Argb,b:Argb)=>a.map((v,i)=>(v+b[i]!)>>1);
    switch(mode){
      case 0:return [0xff,0,0,0];case 1:return [...L];case 2:return [...T];case 3:return [...TR];case 4:return [...TL];
      case 5:return avg(avg(L,TR) as unknown as Argb,T);case 6:return avg(L,TL);case 7:return avg(L,T);case 8:return avg(TL,T);case 9:return avg(T,TR);
      case 10:return avg(avg(L,TL) as unknown as Argb,avg(T,TR) as unknown as Argb);
      case 11:{const pL=[0,1,2,3].reduce((sum,i)=>sum+Math.abs(T[i]!-TL[i]!),0),pT=[0,1,2,3].reduce((sum,i)=>sum+Math.abs(L[i]!-TL[i]!),0);return pL<pT?[...L]:[...T];}
      case 12:return L.map((v,i)=>clip8(v+T[i]!-TL[i]!));
      default:return L.map((v,i)=>{const a=(v+T[i]!)>>1;return clip8(a+Math.trunc((a-TL[i]!)/2));});
    }
  }
  it('computes the 14 predictors like the specification',()=>{
    const random=rng(7),pixel=():Argb=>[0,0,0,0].map(()=>Math.floor(random()*256)) as unknown as Argb;
    for(let n=0;n<2000;n++){
      const L=pixel(),TL=pixel(),T=pixel(),TR=pixel(),p=new Uint8Array([...L,...TL,...T,...TR]),out=new Uint8Array(4);
      for(let mode=0;mode<14;mode++){inversePredict(mode,out,p,0,4,8,12);expect([...out],`mode ${mode}`).toEqual(specPredict(mode,L,TL,T,TR));}
    }
  });
  it('reverses the alpha filters like the specification (ALPH section 5.2.3)',()=>{
    const random=rng(3);
    for(const [w,h] of [[1,1],[7,1],[1,9],[13,11]] as const)for(let method=0;method<4;method++){
      const original=Uint8Array.from({length:w*h},()=>Math.floor(random()*256)),at=(x:number,y:number)=>original[y*w+x]!;
      const residual=original.map((v,i)=>{const x=i%w,y=(i/w)|0;let pred=0;
        if(x===0&&y===0)pred=0;else if(y===0)pred=at(x-1,0);else if(x===0)pred=at(0,y-1);
        else if(method===1)pred=at(x-1,y);else if(method===2)pred=at(x,y-1);else if(method===3)pred=clip8(at(x-1,y)+at(x,y-1)-at(x-1,y-1));else return v;
        return (v-pred)&255;});
      // Method 0 applies no filter at all (webp.c only filters when the method is set).
      if(method===0)continue;
      alphaInversePrediction(residual,w,h,method);
      expect([...residual],`${w}x${h} ${method}`).toEqual([...original]);
    }
  });
  it('decodes written VP8L streams: colour indexing with packing, predictors on packed pixels and the colour transform arithmetic',()=>{
    // Two colours packed eight per byte, predictor mode 2 (T) or 1 (L) on the packed indices, then unpacked.
    for(const mode of [1,2]){
      const [w,h]=[21,7],file=packedPredictorFile(w,h,mode),reduced=(w+7)>>3;
      const picture=decodeWebp(file,{maxPixels:1<<20});
      // Restatement: residual greens, the inverse predictor over the packed grid, then the 1-bit indices per pixel.
      const packed:number[][]=[];
      for(let y=0;y<h;y++){packed.push([]);for(let x=0;x<reduced;x++){const i=y*reduced+x,r=(i*37)%3===0?0x5a:0;const pred=x===0?(y===0?0:packed[y-1]![0]!):y===0?packed[y]![x-1]!:mode===2?packed[y-1]![x]!:packed[y]![x-1]!;packed[y]!.push((r+pred)&255);}}
      const palette:Argb[]=[[255,16,32,48],[255,0xa0,0xb0,0xc0]];
      const expected=new Uint8Array(w*h*4);
      for(let y=0;y<h;y++)for(let x=0;x<w;x++){const index=(packed[y]![x>>3]!>>(x&7))&1;expected.set(palette[index]!,(y*w+x)*4);}
      expect(picture.pixelFormat).toBe('argb');expect([...picture.planes[0]!]).toEqual([...expected]);
    }
    // The colour transform delta: (int8)t * (int8)c >> 5, green_to_red then green_to_blue and red_to_blue on the new red.
    const random=rng(11);
    for(let n=0;n<200;n++){
      const g2r=Math.floor(random()*256),g2b=Math.floor(random()*256),r2b=Math.floor(random()*256),[a,r,g,b]=[0,0,0,0].map(()=>Math.floor(random()*256)) as [number,number,number,number];
      const delta=(t:number,c:number)=>(int8(t)*int8(c))>>5,red=(r+delta(g2r,g))&255,blue=(b+delta(g2b,g)+delta(r2b,red))&255;
      const writer=new Vp8lBitWriter();
      writer.put(0x2f,8).put(0,14).put(0,14).put(1,1).put(0,3);
      // Colour transform (type 1), block bits 2, one element [_, red_to_blue, green_to_blue, green_to_red] as A R G B.
      writer.put(1,1).put(1,2).put(0,3);
      const element:Argb=[0,r2b,g2b,g2r];
      const single=(value:number)=>{writer.put(1,1).put(0,1).put(1,1).put(value,8);};
      writer.put(0,1);single(element[2]);single(element[1]);single(element[3]);single(element[0]);single(0);
      writer.put(0,1);writer.put(0,1).put(0,1);single(g);single(r);single(b);single(a);single(0);
      const image=decodeWebpLossless(writer.bytes(),0,writer.bytes().length,{maxPixels:16});
      expect([...image.pixels]).toEqual([a,red,g,blue]);
    }
  });
  it('refuses predictors that read the unwritten pixel past the packed width, and keeps Native\'s errors',()=>{
    for(const mode of [3,5,9,10])expect(()=>decodeWebp(packedPredictorFile(21,7,mode),{maxPixels:1<<20})).toThrow(WebpUnsupportedError);
    // A transform used twice.
    const palette:Argb[]=[[255,0,0,0],[255,1,1,1]];
    const twice=vp8lFile(writeVp8l(8,2,[{type:'color-indexing',image:palette},{type:'color-indexing',image:palette}],[[0,0,0,0]]));
    expect(()=>decodeWebp(twice,{maxPixels:1<<20})).toThrow(/Transform 3 used more than once/);
    const signature=fixture('lossless.webp');signature[20]=0x2e;
    expect(()=>decodeWebp(signature,{maxPixels:1<<20})).toThrow(/Invalid WebP Lossless signature/);
  });
});

describe('WebP container',()=>{
  it('probes webp_pipe and webp_anim like img2dec.c and webp_anim_dec.c',()=>{
    expect(webpProbeScore(fixture('lossy.webp'))).toBe(99);
    expect(webpProbeScore(fixture('animated.webp'))).toBe(99);
    expect(webpAnimProbeScore(fixture('animated.webp'))).toBe(100);
    expect(webpAnimProbeScore(fixture('alpha.webp'))).toBe(0);
    expect(webpProbeScore(Uint8Array.from(Buffer.from('RIFF\0\0\0\0WAVEfmt ')))).toBe(0);
    expect(imageSizeValid(16384,16383)).toBe(false);expect(imageSizeValid(16000,16000)).toBe(true);expect(imageSizeValid(0,5)).toBe(false);
  });
  it('walks the chunks: formats, alpha variants, metadata chunks and the statuses of broken files',()=>{
    expect(decodeWebp(fixture('lossy.webp'),{maxPixels:1<<20}).pixelFormat).toBe('yuv420p');
    expect(decodeWebp(fixture('synth-alpha-raw-horizontal.webp'),{maxPixels:1<<20}).info.alpha).toEqual({compression:0,filter:1});
    expect(decodeWebp(fixture('synth-alpha-vp8l-gradient.webp'),{maxPixels:1<<20}).info.alpha).toEqual({compression:1,filter:3});
    expect(decodeWebp(fixture('synth-alpha-skipped.webp'),{maxPixels:1<<20}).pixelFormat).toBe('yuv420p');
    expect(decodeWebp(fixture('synth-alpha-after.webp'),{maxPixels:1<<20}).pixelFormat).toBe('yuv420p');
    const meta=decodeWebp(fixture('synth-iccp-xmp.webp'),{maxPixels:1<<20});
    expect(meta.info.iccProfile?.length).toBe(132);expect(meta.info.xmp).toContain('xmpmeta');expect(meta.info.canvas).toEqual({width:97,height:61});
    const canvas=decodeWebp(fixture('synth-canvas-mismatch.webp'),{maxPixels:1<<20});
    expect([canvas.width,canvas.height,canvas.info.canvas]).toEqual([97,61,{width:120,height:80}]);
    expect(decodeWebp(fixture('synth-unknown-chunks.webp'),{maxPixels:1<<20}).info.kind).toBe('lossy');
    expect(()=>decodeWebp(fixture('synth-truncated.webp'),{maxPixels:1<<20})).toThrow(WebpDecodeError);
    expect(()=>decodeWebp(fixture('synth-no-image.webp'),{maxPixels:1<<20})).toThrow(/image data not found/);
    expect(()=>decodeWebp(fixture('synth-exif.webp'),{maxPixels:1<<20})).toThrow(WebpUnsupportedError);
    expect(()=>decodeWebp(fixture('animated.webp'),{maxPixels:1<<20})).toThrow(/Animated WebP/);
    expect(()=>decodeWebp(fixture('lossless-big.webp'),{maxPixels:1000})).toThrow(WebpBudgetError);
    expect(()=>decodeWebp(fixture('lossy-big.webp'),{maxPixels:1000})).toThrow(WebpBudgetError);
    // A second VP8X chunk, an empty ALPH chunk, a short raw alpha plane.
    const vp8x=fixture('alpha.webp'),chunk=vp8x.subarray(12,30);
    const doubled=new Uint8Array([...vp8x.subarray(0,30),...chunk,...vp8x.subarray(30)]);new DataView(doubled.buffer).setUint32(4,doubled.length-8,true);
    expect(()=>decodeWebp(doubled,{maxPixels:1<<20})).toThrow(/Canvas dimensions are already set/);
    const raw=fixture('synth-alpha-raw-none.webp'),view=new DataView(raw.buffer,raw.byteOffset);
    const alphSize=view.getUint32(34,true);
    const emptyAlpha=new Uint8Array([...raw.subarray(0,34),0,0,0,0,...raw.subarray(38+alphSize+(alphSize&1))]);new DataView(emptyAlpha.buffer).setUint32(4,emptyAlpha.length-8,true);
    expect(()=>decodeWebp(emptyAlpha,{maxPixels:1<<20})).toThrow(/invalid ALPHA chunk size/);
    const shortAlpha=new Uint8Array([...raw.subarray(0,34),11,0,0,0,0,...new Uint8Array(10),0,...raw.subarray(38+alphSize+(alphSize&1))]);new DataView(shortAlpha.buffer).setUint32(4,shortAlpha.length-8,true);
    expect(()=>decodeWebp(shortAlpha,{maxPixels:1<<20})).toThrow(/shorter than the picture/);
  });
  it('reads the alpha bytes of a later unsupported ALPH chunk with the compression and filter of the earlier one',()=>{
    /** The fixture with its ALPH chunk replaced by the given chunks (header byte, payload). */
    const raw=fixture('synth-alpha-raw-none.webp'),view=new DataView(raw.buffer,raw.byteOffset),alphSize=view.getUint32(34,true),payload=raw.subarray(39,38+alphSize);
    const rebuild=(alphas:readonly (readonly [number,Uint8Array])[])=>{
      const parts=alphas.map(([header,data])=>{const size=data.length+1,chunk=new Uint8Array(8+size+(size&1));chunk.set([65,76,80,72],0);new DataView(chunk.buffer).setUint32(4,size,true);chunk[8]=header;chunk.set(data,9);return chunk;});
      const out=new Uint8Array([...raw.subarray(0,30),...parts.flatMap(part=>[...part]),...raw.subarray(38+alphSize+(alphSize&1))]);new DataView(out.buffer).setUint32(4,out.length-8,true);return out;
    };
    const w=97,h=61,second=payload.map((value,index)=>(value*7+index)&255);
    // Compression 0 and no filter from the first chunk: the plane is the second chunk's bytes as they are.
    const plain=decodeWebp(rebuild([[0,payload],[0x02,second]]),{maxPixels:1<<20});
    expect(plain.pixelFormat).toBe('yuva420p');expect(plain.info.alpha).toEqual({compression:0,filter:0});
    expect([...plain.planes[3]!]).toEqual([...second.subarray(0,w*h)]);
    // The horizontal filter of the first chunk, over the second chunk's bytes: first pixel kept, first column from
    // the pixel above, every other pixel adds its left neighbour (mod 256).
    const filtered=decodeWebp(rebuild([[1<<2,payload],[0x0f,second]]),{maxPixels:1<<20});
    const expected=new Uint8Array(w*h);
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){const i=y*w+x,left=x?expected[i-1]!:y?expected[i-w]!:0;expected[i]=(second[i]!+left)&255;}
    expect(filtered.info.alpha).toEqual({compression:0,filter:1});expect([...filtered.planes[3]!]).toEqual([...expected]);
    // A supported chunk after an unsupported one replaces everything; unsupported chunks alone leave no alpha.
    expect([...decodeWebp(rebuild([[0x02,second],[0,payload]]),{maxPixels:1<<20}).planes[3]!]).toEqual([...payload.subarray(0,w*h)]);
    expect(decodeWebp(rebuild([[0x02,second],[0x03,payload]]),{maxPixels:1<<20}).pixelFormat).toBe('yuv420p');
  });
  it('keeps the codec context size and pixel format of a failed picture (the find_stream_info fallback)',()=>{
    const context:WebpCodecContext={width:0,height:0,pixelFormat:null};
    expect(()=>decodeWebp(fixture('synth-truncated-chunk.webp'),{maxPixels:1<<20,context})).toThrow(WebpDecodeError);
    expect(context).toEqual({width:160,height:120,pixelFormat:'argb'});
    const bad:WebpCodecContext={width:0,height:0,pixelFormat:null};
    expect(()=>decodeWebp(fixture('synth-bad-signature.webp'),{maxPixels:1<<20,context:bad})).toThrow();
    expect(bad).toEqual({width:0,height:0,pixelFormat:'argb'});
  });
});

describe('webp_pipe parser',()=>{
  const handle=(data:Uint8Array):ReadHandle=>({size:BigInt(data.length),async readAt(offset,length){return data.slice(Number(offset),Number(offset)+Math.min(length,777));}});
  const packets=async(data:Uint8Array)=>{const out:Uint8Array[]=[];for await(const packet of webpPipePackets('/in',handle(data),{frameRate:{num:25n,den:1n},maxPacketBytes:1<<22,maxReadBytes:1<<20,signal:new AbortController().signal}))out.push(packet.data);return out;};
  it('splits concatenated pictures at every RIFF/WEBP header, across the 4096-byte reads, like a naive splitter',async()=>{
    const pictures=['lossy.webp','lossless-photo-z3.webp','alpha.webp','lossless-big.webp','lossy-tiny.webp'].map(fixture);
    const random=rng(5);
    for(let n=0;n<30;n++){
      const chosen=Array.from({length:2+Math.floor(random()*4)},()=>pictures[Math.floor(random()*pictures.length)]!);
      // Optional junk after a picture belongs to that picture's packet (the next frame starts at the next header).
      const parts=chosen.map(picture=>random()<0.3?new Uint8Array([...picture,...Array.from({length:1+Math.floor(random()*40)},()=>Math.floor(random()*200))]):picture);
      const data=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let at=0;for(const part of parts){data.set(part,at);at+=part.length;}
      const got=await packets(data);
      expect(got.map(packet=>packet.length)).toEqual(parts.map(part=>part.length));
      got.forEach((packet,i)=>expect(Buffer.from(packet).equals(Buffer.from(parts[i]!))).toBe(true));
    }
  });
  it('emits leading junk as its own packet, numbers packets from 0 and keeps a lone truncated picture',async()=>{
    const picture=fixture('lossy.webp');
    const lead=new Uint8Array([...Buffer.from('0123456789abcdefghij'),...picture]);
    expect((await packets(lead)).map(packet=>packet.length)).toEqual([20,picture.length]);
    expect((await packets(picture.subarray(0,100))).map(packet=>packet.length)).toEqual([100]);
    const parser=new WebpParser(1<<20);
    const first=parser.parse(picture,0,picture.length);expect(first.frame).toBeNull();expect(first.consumed).toBe(picture.length);
    expect(parser.parse(new Uint8Array(64),0,0).frame?.length).toBe(picture.length);
    const timestamps:bigint[]=[];
    for await(const packet of webpPipePackets('/in',handle(new Uint8Array([...picture,...picture,...picture])),{frameRate:{num:10n,den:1n},maxPacketBytes:1<<20,maxReadBytes:1<<20,signal:new AbortController().signal})){timestamps.push(packet.pts!);expect(packet.timeBase).toEqual({num:1n,den:10n});}
    expect(timestamps).toEqual([0n,1n,2n]);
  });
});

describe('WebP command routing',()=>{
  const root=mkdtempSync(join(tmpdir(),'edge-webp-unit-'));
  afterAll(()=>rmSync(root,{recursive:true,force:true}));
  for(const name of ['lossy.webp','animated.webp','synth-exif.webp','pipe-mixed.webp','lossless.webp'])writeFileSync(join(root,name),readFileSync(join(fixtures,name)));
  const budget={maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000};
  const exec=async(args:readonly string[])=>{
    const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});
    return new FFmpeg({filesystem,backend:createMediaBackend({pixelArithmetic:'aarch64'}),budget}).exec(args);
  };
  const message=(result:Awaited<ReturnType<typeof exec>>)=>String((result.diagnostics.at(-1) as {message?:string}|undefined)?.message);
  it('decodes a probed still picture to framemd5 and refuses animated, EXIF, mixed pipes and unported options before writing',async()=>{
    const ok=await exec(['-y','-i','/lossless.webp','-f','framemd5','/ok.md5']);
    expect(ok.exitCode).toBe(0);expect(readFileSync(join(root,'ok.md5'),'utf8')).toContain('#dimensions 0: 64x48');
    const cases:[readonly string[],RegExp][]=[
      [['-i','/animated.webp','-f','framemd5','/a.md5'],/Animated WebP/],
      [['-f','webp_anim','-i','/lossy.webp','-f','framemd5','/b.md5'],/Animated WebP/],
      [['-f','webp_pipe','-i','/animated.webp','-f','framemd5','/c.md5'],/Animated WebP/],
      [['-i','/synth-exif.webp','-f','framemd5','/d.md5'],/EXIF/],
      [['-i','/pipe-mixed.webp','-f','framemd5','/e.md5'],/change dimensions or pixel format/],
      [['-f','webp_pipe','-loop','1','-i','/lossy.webp','-f','framemd5','/f.md5'],/webp_pipe -loop/],
      [['-f','webp_pipe','-c:v','png','-i','/lossy.webp','-f','framemd5','/g.md5'],/png decoder/],
      [['-f','webp_pipe','-start_number','3','-i','/lossy.webp','-f','framemd5','/h.md5'],/Unsupported webp_pipe input option/],
      [['-i','/lossy.webp','-vf','hflip','-f','framemd5','/i.md5'],/Unsupported output option/],
      [['-i','/lossy.webp','/j.png'],/explicit -f framecrc, framemd5 or rawvideo/],
    ];
    for(const [args,pattern] of cases){
      const result=await exec(['-y',...args]);
      expect(result.exitCode,args.join(' ')).toBe(1);expect(message(result),args.join(' ')).toMatch(pattern);
      expect(existsSync(join(root,args.at(-1)!.slice(1))),args.join(' ')).toBe(false);
    }
  });
});
