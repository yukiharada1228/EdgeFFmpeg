import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,describe,expect,it} from 'vitest';
import {ImageCodecBudgetError,ImageCodecDecodeError,ImageCodecUnsupportedError,createPcxDecoder,createSgiDecoder,createSunrastDecoder,createTargaDecoder,encodePcx,encodeSgi,encodeSunrast,encodeTarga,imageCodecPlaneRows,pcxEncoderPixelFormats,rleEncode,sgiEncoderPixelFormats,sunrastEncoderPixelFormats,systematicPaletteEntry,targaEncoderPixelFormats} from '@edge-ffmpeg/avcodec';
import type {ImageCodecDecoder} from '@edge-ffmpeg/avcodec';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import {imagePipePackets,pcxProbeScore,sgiProbeScore,sunrastProbeScore} from '@edge-ffmpeg/containers';
import type {ReadHandle} from '@edge-ffmpeg/core';
import {ExecutionError,FFmpeg} from '@edge-ffmpeg/core';
import {createMediaBackend} from '@edge-ffmpeg/avformat';
import {chooseVideoPixelFormat} from '@edge-ffmpeg/avfilter';
import {image2InputCodecs} from '../../packages/avformat/src/image2-input.js';
import {imageCodecEncoderTarget,imageCodecPacketBytes,parseImageCodecEncoderOptions} from '../../packages/avformat/src/image-codec-output.js';
import {createNodeFileSystem} from '@edge-ffmpeg/runtime-node';
import {noise} from '../helpers/tiff-synth.js';
import {writePcx,writeSgi,writeSunrast,writeTarga} from '../helpers/image-codec-synth.js';

// Independent restatements: naive readers of the four formats (from their published descriptions), used to check
// what the encoders write, and expected pictures computed from the synthesized files' fields for the decoders.
const options={maxFrameBytes:1<<24};
const frame=(pixelFormat:string,width:number,height:number,planes:Uint8Array[],linesizes:number[]):VideoFrameData=>({width,height,pixelFormat,planes,linesizes,pts:null,metadata:{}});
/** Targa reader: header, optional colormap, raw or RLE pixel packets, rows in file order. */
function naiveTarga(file:Uint8Array){
 const idlen=file[0]!,imageType=file[2]!,colors=file[5]!|(file[6]!<<8),csize=file[7]!,width=file[12]!|(file[13]!<<8),height=file[14]!|(file[15]!<<8),bpp=file[16]!,descriptor=file[17]!;
 const depth=(bpp+1)>>3;let at=18+idlen;const map=file.subarray(at,at+colors*(csize>>3));at+=map.length;
 const out:number[]=[];
 if(imageType&8){while(out.length<width*height*depth){const h=file[at++]!,n=(h&0x7f)+1;if(h&0x80){const px=[...file.subarray(at,at+depth)];at+=depth;for(let i=0;i<n;i++)out.push(...px);}else{out.push(...file.subarray(at,at+n*depth));at+=n*depth;}}}
 else{out.push(...file.subarray(at,at+width*height*depth));at+=width*height*depth;}
 return {imageType,width,height,bpp,descriptor,map,pixels:Uint8Array.from(out),footer:new TextDecoder().decode(file.subarray(at+8,at+25))};
}
/** SGI reader: 512-byte header, channel planes bottom row first, verbatim or through the offset table. */
function naiveSgi(file:Uint8Array){
 const view=new DataView(file.buffer,file.byteOffset),rle=file[2]!,bpc=file[3]!,width=view.getUint16(6),height=view.getUint16(8),channels=view.getUint16(10);
 const planes:Uint8Array[]=[];
 for(let z=0;z<channels;z++){
  const plane=new Uint8Array(width*height*bpc);
  for(let y=0;y<height;y++){
   if(!rle){plane.set(file.subarray(512+((z*height+y)*width)*bpc,512+((z*height+y+1)*width)*bpc),y*width*bpc);continue;}
   let at=view.getUint32(512+4*(z*height+y)),x=0;
   const next=()=>{const v=bpc===1?file[at]!:view.getUint16(at);at+=bpc;return v;};
   while(x<width){const h=next(),n=h&0x7f;if(!n)break;if(h&0x80)for(let i=0;i<n;i++){plane.set(file.subarray(at,at+bpc),(y*width+x++)*bpc);at+=bpc;}else{const v=file.subarray(at,at+bpc);at+=bpc;for(let i=0;i<n;i++)plane.set(v,(y*width+x++)*bpc);}}
  }
  planes.push(plane);
 }
 return {rle,bpc,width,height,channels,planes};
}
/** Sun Raster reader: 32-byte header, colormap, raw or byte-encoded 16-bit padded scanlines. */
function naiveSunrast(file:Uint8Array){
 const view=new DataView(file.buffer,file.byteOffset),width=view.getUint32(4),height=view.getUint32(8),depth=view.getUint32(12),length=view.getUint32(16),type=view.getUint32(20),maplength=view.getUint32(28);
 const map=file.subarray(32,32+maplength),body=file.subarray(32+maplength);
 let data:number[]=[];
 if(type===2){for(let i=0;i<body.length;){const v=body[i++]!;if(v!==0x80)data.push(v);else{const n=body[i++]!;if(n===0)data.push(0x80);else{const value=body[i++]!;for(let k=0;k<=n;k++)data.push(value);}}}}
 else data=[...body];
 return {width,height,depth,length,type,map,rows:Uint8Array.from(data),bodyLength:body.length};
}
/** PCX reader: 128-byte header, RLE scanlines, trailing VGA palette. */
function naivePcx(file:Uint8Array){
 const view=new DataView(file.buffer,file.byteOffset),bpp=file[3]!,width=view.getUint16(8,true)+1,height=view.getUint16(10,true)+1,hdpi=view.getUint16(12,true),vdpi=view.getUint16(14,true),planes=file[65]!,bytesPerLine=view.getUint16(66,true);
 const rows:number[]=[];let at=128;
 for(let y=0;y<height;y++){const line:number[]=[];while(line.length<planes*bytesPerLine){let v=file[at++]!,n=1;if(v>=0xc0){n=v&0x3f;v=file[at++]!;}for(let k=0;k<n;k++)line.push(v);}rows.push(...line);}
 return {bpp,width,height,hdpi,vdpi,planes,bytesPerLine,rows:Uint8Array.from(rows),headerPalette:file.subarray(16,64),tail:file.subarray(at)};
}
const tight=(format:string,width:number,height:number,seed:number,kind:'noise'|'runs'='noise')=>{
 const rows=imageCodecPlaneRows(format,width,height);
 return frame(format,width,height,rows.map(([bytes,count],index)=>kind==='noise'?noise(bytes*count,seed+index):Uint8Array.from({length:bytes*count},(_,i)=>((i>>4)*13+seed)&0xff)),rows.map(([bytes])=>bytes));
};

describe('image codec encoders against naive readers',()=>{
 it('writes Targa headers, colormaps, verbatim and RLE rows and the footer',()=>{
  for(const format of targaEncoderPixelFormats)for(const [w,h] of [[9,4],[1,1],[200,3]] as const)for(const rle of [false,true])for(const kind of ['noise','runs'] as const){
   const source=format==='pal8'?{...tight('pal8',w,h,w,kind)}:tight(format,w,h,w,kind);
   if(format==='pal8'&&kind==='runs')for(let i=0;i<256;i++)source.planes[1]![4*i+3]=255;
   const file=encodeTarga(source,{rle}),read=naiveTarga(file),depth=format==='bgra'?4:format==='bgr24'?3:format==='rgb555le'?2:1;
   expect([read.width,read.height,read.bpp,read.descriptor]).toEqual([w,h,depth===2?16:depth*8,format==='bgra'?0x28:0x20]);
   expect(read.pixels).toEqual(source.planes[0]!.subarray(0,w*h*depth));
   expect(read.footer).toBe('TRUEVISION-XFILE.');
   // RLE is kept only when it fits the raw picture size.
   if(!rle)expect(read.imageType&8).toBe(0);
   if(format==='pal8'){const alpha=kind==='noise';expect(file[7]).toBe(alpha?32:24);for(let i=0;i<256;i++)expect([...read.map.subarray(i*(alpha?4:3),(i+1)*(alpha?4:3))]).toEqual([...source.planes[1]!.subarray(4*i,4*i+(alpha?4:3))]);}
  }
  expect(()=>encodeTarga(tight('gray',70000,1,1),{rle:false})).toThrow(/too large/);
 });
 it('round-trips rle.c for every pixel size through the Targa RLE reader',()=>{
  for(const bpp of [1,2,3,4])for(const length of [1,2,3,127,128,129,300]){
   const data=Uint8Array.from({length:length*bpp},(_,i)=>[0,0,1,1,1,2,0,2][Math.floor(i/bpp)%8]!*(1+i%bpp)),out=new Uint8Array(4*data.length+16);
   const size=rleEncode(out,0,out.length,data,0,bpp,length,0x7f,0,-1,0);
   const decoded=naiveTarga(Uint8Array.from([0,0,10,0,0,0,0,0,0,0,0,0,length&255,length>>8,1,0,bpp*8===8?8:bpp*8,0,...out.subarray(0,size)]));
   expect(decoded.pixels).toEqual(data);
   // -1 when the output cannot hold it.
   expect(rleEncode(out,0,1,data,0,bpp,length,0x7f,0,-1,0)).toBe(-1);
  }
 });
 it('writes SGI planes bottom-up with big-endian samples, verbatim and RLE',()=>{
  for(const format of sgiEncoderPixelFormats.filter(f=>!['rgb48le','rgba64le'].includes(f)))for(const [w,h] of [[9,4],[1,1],[300,2]] as const)for(const rle of [false,true]){
   const bytes=['rgb48be','rgba64be','gray16le','gray16be'].includes(format)?2:1,channels=format.startsWith('rgba')?4:format.startsWith('rgb')?3:1,stride=w*bytes*channels;
   const source=frame(format,w,h,[noise(stride*h,w+h)],[stride]),read=naiveSgi(encodeSgi(source,{rle}));
   expect([read.rle,read.bpc,read.width,read.height,read.channels]).toEqual([rle?1:0,bytes,w,h,channels]);
   for(let z=0;z<channels;z++)for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const at=(h-1-y)*stride+(x*channels+z)*bytes,sample=bytes===1?[source.planes[0]![at]]:format==='gray16le'?[source.planes[0]![at+1],source.planes[0]![at]]:[source.planes[0]![at],source.planes[0]![at+1]];
    expect([...read.planes[z]!.subarray((y*w+x)*bytes,(y*w+x+1)*bytes)]).toEqual(sample);
   }
  }
  expect(()=>encodeSgi(tight('gray',65536,1,1),{rle:true})).toThrow(/65535/);
 });
 it('writes Sun Raster headers, colormaps and padded scanlines, verbatim and byte-encoded',()=>{
  for(const format of sunrastEncoderPixelFormats)for(const [w,h] of [[9,4],[1,1],[300,2],[16,3]] as const)for(const rle of [false,true])for(const kind of ['noise','runs'] as const){
   const source=tight(format,w,h,w+h,kind),read=naiveSunrast(encodeSunrast(source,{rle}));
   const depth=format==='bgr24'?24:format==='monow'?1:8,len=(depth*w+7)>>3,alen=len+(len&1);
   expect([read.width,read.height,read.depth,read.type]).toEqual([w,h,depth,rle?2:1]);
   expect(read.length).toBe(rle?read.bodyLength:alen*h);
   for(let y=0;y<h;y++)expect(read.rows.subarray(y*alen,y*alen+len)).toEqual(source.planes[0]!.subarray(y*len,(y+1)*len));
   if(format==='pal8')for(let i=0;i<256;i++)expect([read.map[i],read.map[256+i],read.map[512+i]]).toEqual([source.planes[1]![4*i+2],source.planes[1]![4*i+1],source.planes[1]![4*i]]);
  }
 });
 it('writes PCX headers, planes, palettes and the DPI fields',()=>{
  for(const format of pcxEncoderPixelFormats)for(const [w,h] of [[10,4],[16,1],[64,3]] as const){
   const source=tight(format,w,h,w),read=naivePcx(encodePcx(source,{sampleAspectRatio:{num:3n,den:2n}}));
   const planes=format==='rgb24'?3:1,row=format==='monob'?(w+7)>>3:w;
   expect([read.width,read.height,read.planes,read.bpp,read.hdpi,read.vdpi,read.bytesPerLine]).toEqual([w,h,planes,format==='monob'?1:8,3,2,(row+1)&~1]);
   for(let y=0;y<h;y++)for(let p=0;p<planes;p++)for(let x=0;x<row;x++)expect(read.rows[y*planes*read.bytesPerLine+p*read.bytesPerLine+x]).toBe(source.planes[0]![y*row*planes+x*planes+p]);
   if(planes===1&&format!=='monob'){
    expect(read.tail[0]).toBe(12);
    for(let i=0;i<256;i++){const argb=format==='pal8'?(source.planes[1]![4*i]!|(source.planes[1]![4*i+1]!<<8)|(source.planes[1]![4*i+2]!<<16))>>>0:systematicPaletteEntry(format,i);expect([...read.tail.subarray(1+3*i,4+3*i)]).toEqual([(argb>>>16)&255,(argb>>>8)&255,argb&255]);}
   }
  }
  // avpriv_set_systematic_pal2 restated.
  expect(systematicPaletteEntry('rgb8',0xff)).toBe(0xfffcfcff);expect(systematicPaletteEntry('bgr4_byte',9)).toBe(0xffff00ff);expect(systematicPaletteEntry('gray',7)).toBe(0xff070707);
  expect(systematicPaletteEntry('rgb4_byte',255)).toBe((255+255*256+31*255*65536+0xff000000)%2**32);
  // A sample aspect ratio above 16 bits is reduced into them.
  expect(naivePcx(encodePcx(tight('gray',2,1,1),{sampleAspectRatio:{num:100000n,den:3n}})).hdpi).toBeLessThanOrEqual(65535);
 });
});

describe('image codec decoders against the synthesized files',()=>{
 const decode=(decoder:ImageCodecDecoder,data:Uint8Array)=>decoder.decode(data);
 it('applies Targa orientation, interleave and horizontal flips',()=>{
  const w=5,h=6,px=Uint8Array.from({length:w*h*3},(_,i)=>i);
  for(const flags of [0,0x20,0x10,0x30,0x40,0x80,0x60]){
   const picture=decode(createTargaDecoder(options),writeTarga({width:w,height:h,bpp:24,imageType:2,flags,pixels:px}));
   // File rows in order: passes of rows (0, i, 2i...), (1, 1 + i...) for interleave i, from the bottom unless top-to-bottom.
   const interleave=flags&0x40?2:flags&0x80?4:1,order:number[]=[];for(let start=0;start<interleave;start++)for(let y=start;y<h;y+=interleave)order.push(y);
   for(const [fileRow,y] of order.entries()){
    const row=flags&0x20?y:h-1-y;
    for(let x=0;x<w;x++){const sx=flags&0x10?w-1-x:x;expect([...picture.planes[0]!.subarray(row*w*3+x*3,row*w*3+x*3+3)]).toEqual([...px.subarray(fileRow*w*3+sx*3,fileRow*w*3+sx*3+3)]);}
   }
  }
 });
 it('expands Targa 15/16-bit colormaps with left bit replication',()=>{
  const map=Uint8Array.of(0xff,0x7f,0x1f,0x00,0xe0,0x03,0x21,0x04);
  const picture=decode(createTargaDecoder(options),writeTarga({width:4,height:1,bpp:8,imageType:1,firstColor:10,colors:4,csize:16,colormap:map,pixels:Uint8Array.of(10,11,12,13)}));
  const entry=(i:number)=>[...picture.planes[1]!.subarray(4*i,4*i+4)];
  expect(entry(10)).toEqual([0xff,0xff,0xff,0xff]);expect(entry(11)).toEqual([0xff,0,0,0xff]);expect(entry(12)).toEqual([0,0xff,0,0xff]);
  expect(entry(13)).toEqual([0x08,0x08,0x08,0xff]);expect(entry(0)).toEqual([0,0,0,0]);
 });
 it('maps SGI channels to the G, B, R, A planes and keeps 16-bit samples big-endian',()=>{
  const planes=[0,1,2,3].map(c=>Uint8Array.from({length:12},(_,i)=>c*16+i));
  for(const rle of [false,true]){
   const picture=decode(createSgiDecoder(options),writeSgi({width:3,height:2,channels:4,bytesPerChannel:2,rle,planes}));
   expect(picture.pixelFormat).toBe('gbrap16be');
   // File plane z, bottom row first, to output plane [2, 0, 1, 3][z], top row first.
   [2,0,1,3].forEach((target,z)=>{expect(picture.planes[target]!.subarray(0,6)).toEqual(planes[z]!.subarray(6,12));expect(picture.planes[target]!.subarray(6,12)).toEqual(planes[z]!.subarray(0,6));});
  }
 });
 it('expands Sun Raster 1- and 4-bit colormapped pixels and keeps 32-bit pad bytes',()=>{
  const map=Uint8Array.from({length:48},(_,i)=>i*5);
  const picture=decode(createSunrastDecoder(options),writeSunrast({width:3,height:2,depth:4,type:1,colormap:map,rows:Uint8Array.of(0x12,0x30,0xfe,0xd0)}));
  expect([...picture.planes[0]!]).toEqual([1,2,3,15,14,13]);
  // Entry 1: red map[1], green map[17], blue map[33], stored as B, G, R, A.
  expect([...picture.planes[1]!.subarray(4,8)]).toEqual([map[33],map[17],map[1],255]);
  const mono=decode(createSunrastDecoder(options),writeSunrast({width:10,height:1,depth:1,type:1,colormap:Uint8Array.of(0,9,0,9,0,9),rows:Uint8Array.of(0b10110011,0b01000000)}));
  expect([...mono.planes[0]!]).toEqual([1,0,1,1,0,0,1,1,0,1]);
  const rgb=decode(createSunrastDecoder(options),writeSunrast({width:1,height:1,depth:32,type:3,rows:Uint8Array.of(9,1,2,3)}));
  expect([rgb.pixelFormat,...rgb.planes[0]!]).toEqual(['0rgb',9,1,2,3]);
 });
 it('unpacks PCX planar and packed pixels and sets the DPI as the sample aspect ratio',()=>{
  const planar=decode(createPcxDecoder(options),writePcx({width:9,height:1,bitsPerPixel:1,planes:3,bytesPerLine:2,hdpi:300,vdpi:150,scanlines:Uint8Array.of(0b10000000,0b10000000,0b11000000,0,0b01000000,0b10000000)}));
  // Bit x of plane i is bit i of pixel x.
  expect([...planar.planes[0]!]).toEqual([3,6,0,0,0,0,0,0,5]);
  expect(planar.sampleAspectRatio).toEqual({num:300n,den:150n});
  const packed=decode(createPcxDecoder(options),writePcx({width:5,height:1,bitsPerPixel:2,planes:1,bytesPerLine:2,scanlines:Uint8Array.of(0b00011011,0b11000000)}));
  expect([...packed.planes[0]!]).toEqual([0,1,2,3,3]);
 });
 it('reports Native statuses and keeps the codec context of failed packets',()=>{
  const targa=createTargaDecoder(options);
  expect(()=>targa.decode(writeTarga({width:0,height:3,bpp:24,imageType:2,pixels:new Uint8Array(0)}))).toThrow(ImageCodecDecodeError);
  // pix_fmt is set before ff_set_dimensions, which zeroes the size on failure.
  expect(targa.context).toMatchObject({width:0,height:0,pixelFormat:'bgr24'});
  try{targa.decode(Uint8Array.of(0,0,2,0,0,0,0,0,0,0,0,0,1,0,1,0,7,0));}catch(error){expect((error as ImageCodecDecodeError).status).toBe('INVALIDDATA');}
  const sun=createSunrastDecoder(options),header=writeSunrast({width:4,height:4,depth:8,type:0xffff,rows:new Uint8Array(16)});
  try{sun.decode(header);expect.unreachable();}catch(error){expect((error as ImageCodecDecodeError).status).toBe('PATCHWELCOME');}
  try{sun.decode(writeSunrast({width:4,height:4,depth:4,type:1,rows:new Uint8Array(16)}));expect.unreachable();}catch(error){expect((error as ImageCodecDecodeError).status).toBe('EINVAL');}
  expect(sun.context).toMatchObject({width:4,height:4,pixelFormat:null});
  const pcx=createPcxDecoder(options);
  expect(()=>pcx.decode(writePcx({width:4,height:2,bitsPerPixel:8,planes:2,bytesPerLine:4,hdpi:5,vdpi:7,scanlines:new Uint8Array(16)}))).toThrow(/invalid PCX file/);
  expect(pcx.context.sampleAspectRatio).toEqual({num:5n,den:7n});
  expect(()=>createSgiDecoder({maxFrameBytes:10}).decode(writeSgi({width:9,height:9,channels:1,bytesPerChannel:1,rle:false,planes:[new Uint8Array(81)]}))).toThrow(ImageCodecBudgetError);
  expect(()=>createTargaDecoder(options).decode(writeTarga({width:2,height:1,bpp:8,imageType:0,pixels:new Uint8Array(0)}))).toThrow(ImageCodecUnsupportedError);
  const aborted=new AbortController();aborted.abort();
  expect(()=>createPcxDecoder({...options,signal:aborted.signal}).decode(new Uint8Array(200))).toThrow();
 });
 it('tracks pooled buffer facts: allocations, palette entries and incomplete pictures',()=>{
  const sun=createSunrastDecoder(options),full=writeSunrast({width:4,height:4,depth:8,type:1,colormap:new Uint8Array(30),rows:new Uint8Array(16)});
  const picture=sun.decode(full);
  expect([picture.complete,sun.buffersAllocated,sun.lastPaletteWritten.reduce((a,b)=>a+b,0)]).toEqual([true,1,10]);
  expect(sun.decode(full.subarray(0,full.length-3)).complete).toBe(false);
  expect(sun.buffersAllocated).toBe(2);
 });
});

describe('image pipe probes, packets and encoder settings',()=>{
 it('ports sgi_probe, sunrast_probe and pcx_probe',()=>{
  expect(sgiProbeScore(Uint8Array.of(1,0xda,1,2,0,3))).toBe(51);
  for(const bad of [[1,0xda,2,1,0,3],[1,0xda,0,0,0,3],[1,0xda,0,4,0,3],[1,0xda,0,1,0,8],[1,0xda,0,1,0,0],[1,0xdb,0,1,0,3]])expect(sgiProbeScore(Uint8Array.from(bad))).toBe(0);
  expect(sunrastProbeScore(Uint8Array.of(0x59,0xa6,0x6a,0x95))).toBe(51);expect(sunrastProbeScore(Uint8Array.of(0x59,0xa6,0x6a))).toBe(0);
  const pcx=writePcx({width:4,height:2,bitsPerPixel:8,planes:3,bytesPerLine:4,scanlines:new Uint8Array(24)});
  expect(pcxProbeScore(pcx)).toBe(51);
  expect(pcxProbeScore(writePcx({width:4,height:2,bitsPerPixel:8,planes:3,bytesPerLine:4,reservedByte:1,scanlines:new Uint8Array(24)}))).toBe(12);
  for(const [at,value] of [[0,11],[1,6],[2,2],[3,3],[3,16],[64,1]] as const){const copy=pcx.slice();copy[at]=value;expect(pcxProbeScore(copy),`${at}`).toBe(0);}
  expect(pcxProbeScore(pcx.subarray(0,127))).toBe(0);
 });
 it('reads a pipe input as one packet and none when empty',async()=>{
  const handle=(data:Uint8Array):ReadHandle=>({size:BigInt(data.length),readAt:async(offset,length)=>data.subarray(Number(offset),Number(offset)+length)});
  const signal=new AbortController().signal,settings={frameRate:{num:10n,den:1n},maxPacketBytes:100,maxReadBytes:7,signal};
  const packets=[];for await(const packet of imagePipePackets('sgi','/a',handle(Uint8Array.from({length:50},(_,i)=>i)),settings))packets.push(packet);
  expect(packets.map(p=>[p.data.length,p.pts,p.duration,p.timeBase.num,p.timeBase.den,p.flags])).toEqual([[50,0n,1n,1n,10n,1]]);
  const none=[];for await(const packet of imagePipePackets('pcx','/a',handle(new Uint8Array(0)),settings))none.push(packet);
  expect(none).toEqual([]);
  await expect((async()=>{for await(const packet of imagePipePackets('sunrast','/a',handle(new Uint8Array(101)),settings))void packet;})()).rejects.toThrow(/packet budget/);
 });
 it('parses -rle like av_opt_set and picks the encoder formats the reference negotiates',()=>{
  for(const [text,value] of [['0',false],['1',true],['0.5',false],['0.6',true],['max',true],['none',false],['default',true]] as const)expect(parseImageCodecEncoderOptions('targa',[{name:'-rle',value:text}],'darwin-arm64').rle,text).toBe(value);
  for(const text of ['2','-1','all'])expect(()=>parseImageCodecEncoderOptions('sgi',[{name:'-rle',value:text}],'darwin-arm64')).toThrow(ExecutionError);
  expect(parseImageCodecEncoderOptions('pcx',[{name:'-rle',value:'junk'}],'darwin-arm64').rle).toBe(true);
  // The probed picks agree with pick_format's av_find_best_pix_fmt_of_2 scoring wherever both know the formats.
  const lists={targa:targaEncoderPixelFormats,sgi:sgiEncoderPixelFormats.filter(f=>!['rgb48le','rgba64le','gray16le'].includes(f)),sunrast:sunrastEncoderPixelFormats,pcx:pcxEncoderPixelFormats};
  for(const codec of ['targa','sgi','sunrast','pcx'] as const)for(const source of ['rgb24','bgr24','rgba','bgra','gray','pal8','yuv420p','yuv444p','gbrp','monob','monow','rgb555le','rgb8']){
   const target=imageCodecEncoderTarget(codec,source);if(target===null)continue;
   let expected:string;try{expected=chooseVideoPixelFormat(source,lists[codec]);}catch{continue;}
   expect(target,`${codec} ${source}`).toBe(expected);
  }
  expect(imageCodecEncoderTarget('sgi','gray10le')).toBeNull();
  expect(imageCodecPacketBytes({codec:'sunrast',rle:true},'pal8',3,2)).toBe(32+768+2*2*4);
  expect(image2InputCodecs).toEqual(expect.arrayContaining(['targa','sgi','sunrast','pcx']));
 });
});

describe('image codec command planning',()=>{
 const root=mkdtempSync(join(tmpdir(),'edge-imgcodec-unit-'));
 afterAll(()=>rmSync(root,{recursive:true,force:true}));
 it('refuses unported requests before any output is opened',async()=>{
  writeFileSync(join(root,'in.raw'),new Uint8Array(9*4*3));
  writeFileSync(join(root,'in.sgi'),writeSgi({width:3,height:2,channels:1,bytesPerChannel:1,rle:false,planes:[new Uint8Array(6)]}));
  const filesystem=await createNodeFileSystem({root,maxReadBytes:1<<20,maxWriteBytes:1<<20});
  const api=new FFmpeg({filesystem,backend:createMediaBackend(),budget:{maxResidentBytes:1<<26,maxBufferBytes:1<<20,maxPendingPackets:8,maxCpuTimeMs:60000}});
  for(const [argv,message] of [
   [['-f','rawvideo','-pix_fmt','rgb24','-s','9x4','-i','/in.raw','-c:v','pcx','-pix_fmt','pal8','-f','framecrc','/o1'],/odd pal8 row size/],
   [['-f','rawvideo','-pix_fmt','rgb24','-s','9x4','-i','/in.raw','-c:v','targa','-f','matroska','/o2.mkv'],/targa encoder is implemented for image2/],
   [['-f','rawvideo','-pix_fmt','rgb24','-s','9x4','-i','/in.raw','-vf','vflip','-c:v','sgi','-f','framecrc','/o3'],/SIGBUS/],
   [['-f','rawvideo','-pix_fmt','rgb24','-s','9x4','-i','/in.raw','-c:v','bmp','-rle','1','-f','framecrc','/o4'],/-rle/],
   [['-f','sgi_pipe','-loop','1','-i','/in.sgi','-f','framecrc','/o5'],/sgi_pipe -loop/],
   [['-f','sgi_pipe','-i','/in.sgi','-f','matroska','/o6.mkv'],/sgi_pipe input requires an explicit/],
  ] as const){
   const result=await api.exec(['-y',...argv]);
   expect(result.exitCode,argv.join(' ')).toBe(1);expect(result.outputs).toEqual([]);
   expect(JSON.stringify(result.diagnostics),argv.join(' ')).toMatch(message);
  }
 });
});
