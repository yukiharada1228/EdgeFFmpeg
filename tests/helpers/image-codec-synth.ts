// Targa, SGI, Sun Raster and PCX files assembled field by field for tests, including layouts the FFmpeg encoders never
// write (bottom-up and right-to-left Targa, interleaved lines, 15/16/32-bit colormaps, SGI 16-bit RLE, Sun Raster
// 1/4/8-bit colormaps, RGB type and 32-bit pixels, planar PCX and 2/4-bit packed PCX). The run-length coders are naive
// restatements of the format descriptions, independent of the port.

const le16=(v:number)=>[v&255,(v>>8)&255];
const be16=(v:number)=>[(v>>8)&255,v&255];
const be32=(v:number)=>[(v>>>24)&255,(v>>>16)&255,(v>>>8)&255,v&255];

export interface TargaSpec {
 readonly width:number;readonly height:number;readonly bpp:number;
 /** 1 palettised, 2 true colour, 3 grey; 0 no data. */
 readonly imageType:number;readonly rle?:boolean;
 /** Image descriptor: 0x10 right-to-left, 0x20 top-to-bottom, 0x40/0x80 interleave. */
 readonly flags?:number;
 readonly id?:Uint8Array;readonly colormapType?:number;readonly firstColor?:number;readonly colors?:number;readonly csize?:number;
 readonly colormap?:Uint8Array;
 /** Pixel bytes in file order (rows as stored, interleaving applied by the caller). */
 readonly pixels:Uint8Array;
 readonly footer?:boolean;
 /** Maximum run/literal length (1..128) of the RLE packets. */
 readonly maxRun?:number;
}
/** Targa RLE: repeat packets for runs of two or more equal pixels, raw packets otherwise, never crossing nothing. */
export function targaRle(pixels:Uint8Array,depth:number,maxRun=128):Uint8Array{
 const out:number[]=[],count=pixels.length/depth,same=(a:number,b:number)=>{for(let i=0;i<depth;i++)if(pixels[a*depth+i]!==pixels[b*depth+i])return false;return true;};
 for(let i=0;i<count;){
  let run=1;while(i+run<count&&run<maxRun&&same(i,i+run))run++;
  if(run>=2){out.push(0x80|(run-1),...pixels.subarray(i*depth,(i+1)*depth));i+=run;continue;}
  let raw=1;while(i+raw<count&&raw<maxRun&&!(i+raw+1<count&&same(i+raw,i+raw+1)))raw++;
  out.push(raw-1,...pixels.subarray(i*depth,(i+raw)*depth));i+=raw;
 }
 return Uint8Array.from(out);
}
export function writeTarga(spec:TargaSpec):Uint8Array{
 const depth=(spec.bpp+1)>>3,id=spec.id??new Uint8Array(0),map=spec.colormap??new Uint8Array(0);
 const header=[id.length,spec.colormapType??(map.length?1:0),spec.imageType|(spec.rle?8:0),...le16(spec.firstColor??0),...le16(spec.colors??0),spec.csize??0,0,0,0,0,...le16(spec.width),...le16(spec.height),spec.bpp,spec.flags??0];
 const data=spec.rle?targaRle(spec.pixels,depth,spec.maxRun):spec.pixels;
 const footer=spec.footer?[0,0,0,0,0,0,0,0,...'TRUEVISION-XFILE.'.split('').map(c=>c.charCodeAt(0)),0]:[];
 return Uint8Array.from([...header,...id,...map,...data,...footer]);
}

export interface SgiSpec {
 readonly width:number;readonly height:number;readonly channels:number;readonly bytesPerChannel:1|2;readonly rle:boolean;readonly dimension?:number;
 /** Channel planes in file order: channel-major, each plane bottom row first, big-endian 16-bit samples. */
 readonly planes:readonly Uint8Array[];
 /** Maximum literal/run count (1..127). */
 readonly maxRun?:number;
}
/** One SGI RLE row: runs (count, value) and literals (0x80 | count, values), ending with a zero count. */
export function sgiRleRow(row:Uint8Array,bytes:1|2,maxRun=127):number[]{
 const n=row.length/bytes,out:number[]=[],value=(i:number)=>bytes===1?[row[i]!]:[row[2*i]!,row[2*i+1]!],put=(v:number)=>bytes===1?out.push(v):out.push(...be16(v));
 const eq=(a:number,b:number)=>value(a).every((v,k)=>v===value(b)[k]);
 for(let i=0;i<n;){
  let run=1;while(i+run<n&&run<maxRun&&eq(i,i+run))run++;
  if(run>=3){put(run);out.push(...value(i));i+=run;continue;}
  let raw=Math.min(run,maxRun);while(i+raw<n&&raw<maxRun&&!(i+raw+2<n&&eq(i+raw,i+raw+1)&&eq(i+raw,i+raw+2)))raw++;
  put(0x80|raw);for(let k=0;k<raw;k++)out.push(...value(i+k));i+=raw;
 }
 put(0);
 return out;
}
export function writeSgi(spec:SgiSpec):Uint8Array{
 const header=new Uint8Array(512);
 header.set([...be16(474),spec.rle?1:0,spec.bytesPerChannel,...be16(spec.dimension??(spec.channels===1?2:3)),...be16(spec.width),...be16(spec.height),...be16(spec.channels),...be32(0),...be32(spec.bytesPerChannel===2?65535:255)]);
 const rowBytes=spec.width*spec.bytesPerChannel;
 if(!spec.rle)return Uint8Array.from([...header,...spec.planes.flatMap(plane=>[...plane])]);
 const rows:number[][]=[];
 for(const plane of spec.planes)for(let y=0;y<spec.height;y++)rows.push(sgiRleRow(plane.subarray(y*rowBytes,(y+1)*rowBytes),spec.bytesPerChannel,spec.maxRun));
 const tables=rows.length*8,offsets:number[]=[],lengths:number[]=[],body:number[]=[];
 for(const row of rows){offsets.push(...be32(512+tables+body.length));lengths.push(...be32(row.length));body.push(...row);}
 return Uint8Array.from([...header,...offsets,...lengths,...body]);
}

export interface SunrastSpec {
 readonly width:number;readonly height:number;readonly depth:number;
 /** 0/1 standard, 2 byte-encoded, 3 RGB order; 4/5/0xffff unsupported kinds. */
 readonly type:number;readonly maptype?:number;
 /** The colormap: all red bytes, then green, then blue. */
 readonly colormap?:Uint8Array;readonly maplength?:number;
 /** Scanlines padded to 16 bits, as stored. */
 readonly rows:Uint8Array;
}
/** Sun byte-encoded RLE: 0x80 escapes (0x80 0x00 for a literal 0x80, 0x80 n v for n + 1 copies). */
export function sunrastRle(data:Uint8Array):Uint8Array{
 const out:number[]=[];
 for(let i=0;i<data.length;){
  let run=1;while(i+run<data.length&&run<256&&data[i+run]===data[i])run++;
  if(run>=3||data[i]===0x80){if(run===1)out.push(0x80,0);else out.push(0x80,run-1,data[i]!);i+=run;}
  else{out.push(data[i]!);i++;}
 }
 return Uint8Array.from(out);
}
export function writeSunrast(spec:SunrastSpec):Uint8Array{
 const map=spec.colormap??new Uint8Array(0),data=spec.type===2?sunrastRle(spec.rows):spec.rows;
 return Uint8Array.from([...be32(0x59a66a95),...be32(spec.width),...be32(spec.height),...be32(spec.depth),...be32(data.length),...be32(spec.type),...be32(spec.maptype??(map.length?1:0)),...be32(spec.maplength??map.length),...map,...data]);
}

export interface PcxSpec {
 readonly width:number;readonly height:number;readonly bitsPerPixel:number;readonly planes:number;readonly bytesPerLine:number;
 readonly compressed?:boolean;readonly version?:number;readonly xmin?:number;readonly ymin?:number;
 readonly hdpi?:number;readonly vdpi?:number;
 /** The 16-entry header palette (48 bytes). */
 readonly headerPalette?:Uint8Array;
 /** Nonzero bytes in the reserved area 74..127. */
 readonly reservedByte?:number;
 /** Scanlines (planes * bytesPerLine bytes each). */
 readonly scanlines:Uint8Array;
 /** The 256-entry VGA palette after a 12 marker. */
 readonly palette?:Uint8Array;
}
/** PCX RLE per scanline: runs of up to 63, literal bytes below 0xc0. */
export function pcxRle(line:Uint8Array):number[]{
 const out:number[]=[];
 for(let i=0;i<line.length;){
  let run=1;while(i+run<line.length&&run<63&&line[i+run]===line[i])run++;
  if(run>1||line[i]!>=0xc0)out.push(0xc0|run);
  out.push(line[i]!);i+=run;
 }
 return out;
}
export function writePcx(spec:PcxSpec):Uint8Array{
 const header=new Uint8Array(128),xmin=spec.xmin??0,ymin=spec.ymin??0;
 header.set([10,spec.version??5,spec.compressed===false?0:1,spec.bitsPerPixel,...le16(xmin),...le16(ymin),...le16(xmin+spec.width-1),...le16(ymin+spec.height-1),...le16(spec.hdpi??72),...le16(spec.vdpi??72)]);
 if(spec.headerPalette)header.set(spec.headerPalette.subarray(0,48),16);
 header[65]=spec.planes;header.set(le16(spec.bytesPerLine),66);
 if(spec.reservedByte)header[100]=spec.reservedByte;
 const line=spec.planes*spec.bytesPerLine,body:number[]=[];
 for(let y=0;y<spec.height;y++){const row=spec.scanlines.subarray(y*line,(y+1)*line);if(spec.compressed===false)body.push(...row);else body.push(...pcxRle(row));}
 return Uint8Array.from([...header,...body,...(spec.palette?[12,...spec.palette]:[])]);
}
