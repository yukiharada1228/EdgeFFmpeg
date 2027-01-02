// TIFF files assembled entry by entry for tests: layouts libtiff's tiffcp does not write (2/4-bit palettes and grey,
// WhiteIsZero, 12-bit grey, planar 16-bit, broken and short strips, SubIFD thumbnails, odd tag orders and types).
// The compressors are naive restatements of the TIFF 6.0 specification, independent of the port.
export const BYTE=1,ASCII=2,SHORT=3,LONG=4,RATIONAL=5;
export type TiffValue=readonly number[]|{readonly bytes:Uint8Array}|{readonly ifd:number};
export interface TiffEntry {readonly tag:number;readonly type:number;readonly value:TiffValue;readonly count?:number}
export interface TiffIfd {
 readonly entries:readonly TiffEntry[];
 /** Strip (or tile) payloads; their offsets and sizes are written as StripOffsets/StripByteCounts unless `stripTags` is false. */
 readonly strips?:readonly Uint8Array[];
 readonly stripTags?:false|{readonly offsets:number;readonly sizes:number;readonly type?:number};
 /** Keep the entries in the given order (the decoder requires increasing tags). */
 readonly unsorted?:boolean;
 /** Index of the IFD the next-IFD field points to. */
 readonly next?:number;
}
const typeSize=[0,1,1,2,4,8,1,1,2,4,8,4,8,4];
/** A classic TIFF with the given IFDs (the first is IFD0), strips first, then out-of-line values, then the directories. */
export function writeTiff(le:boolean,ifds:readonly TiffIfd[]):Uint8Array{
 const chunks:number[]=[];
 const put16=(at:number,v:number)=>{if(le){chunks[at]=v&255;chunks[at+1]=(v>>8)&255;}else{chunks[at]=(v>>8)&255;chunks[at+1]=v&255;}};
 const put32=(at:number,v:number)=>{v>>>=0;if(le){chunks[at]=v&255;chunks[at+1]=(v>>>8)&255;chunks[at+2]=(v>>>16)&255;chunks[at+3]=v>>>24;}else{chunks[at]=v>>>24;chunks[at+1]=(v>>>16)&255;chunks[at+2]=(v>>>8)&255;chunks[at+3]=v&255;}};
 const append=(bytes:ArrayLike<number>)=>{const at=chunks.length;for(let i=0;i<bytes.length;i++)chunks.push(bytes[i]!);return at;};
 append(le?[0x49,0x49,42,0,0,0,0,0]:[0x4d,0x4d,0,42,0,0,0,0]);
 const stripOffsets=ifds.map(ifd=>(ifd.strips??[]).map(strip=>append(strip)));
 const encode=(type:number,values:readonly number[])=>{const out:number[]=[];const size=typeSize[type]!;for(const v of values){const at=out.length;for(let i=0;i<size;i++)out.push(0);const w=(o:number,x:number,n:number)=>{for(let i=0;i<n;i++)out[at+o+(le?i:n-1-i)]=Math.floor(x/2**(8*i))&255;};if(type===RATIONAL)w(0,v,4);else w(0,v>>>0,size);}return out;};
 // RATIONAL values are given as numerator/denominator pairs.
 const encodeValues=(type:number,values:readonly number[])=>type===RATIONAL?encode(LONG,values):encode(type,values);
 const directories:number[]=[],pending:{at:number;ifd:number}[]=[],nextFields:{at:number;ifd:number}[]=[];
 const completed=ifds.map((ifd,index)=>{
  const entries=[...ifd.entries];
  if(ifd.strips&&ifd.stripTags!==false){
   const tags=ifd.stripTags??{offsets:0x111,sizes:0x117},type=tags.type??LONG;
   entries.push({tag:tags.offsets,type,value:stripOffsets[index]!},{tag:tags.sizes,type,value:ifd.strips.map(strip=>strip.length)});
  }
  if(!ifd.unsorted)entries.sort((a,b)=>a.tag-b.tag);
  return entries.map(entry=>{
   let bytes:number[]=[],count=entry.count;
   if('bytes' in entry.value){bytes=[...entry.value.bytes];count??=entry.type===RATIONAL?bytes.length/8:bytes.length/Math.max(1,typeSize[entry.type]!);}
   else if('ifd' in entry.value){bytes=[0,0,0,0];count??=1;}
   else{const values=entry.value as readonly number[];bytes=encodeValues(entry.type,values);count??=entry.type===RATIONAL?values.length/2:values.length;}
   const inline=bytes.length<=4;
   return {entry,bytes,count,inline,offset:inline?0:append(bytes)};
  });
 });
 completed.forEach((entries,index)=>{
  const at=append(new Array(2+entries.length*12+4).fill(0));directories.push(at);
  put16(at,entries.length);
  entries.forEach(({entry,bytes,count,inline,offset},n)=>{
   const e=at+2+n*12;put16(e,entry.tag);put16(e+2,entry.type);put32(e+4,count!);
   if('ifd' in entry.value)pending.push({at:e+8,ifd:entry.value.ifd});
   else if(inline)for(let i=0;i<4;i++)chunks[e+8+i]=bytes[i]??0;
   else put32(e+8,offset);
  });
  if(ifds[index]!.next!==undefined)nextFields.push({at:at+2+entries.length*12,ifd:ifds[index]!.next!});
 });
 put32(4,directories[0]!);
 for(const {at,ifd} of [...pending,...nextFields])put32(at,directories[ifd]!);
 return Uint8Array.from(chunks);
}
/** The common baseline entries of one strip-organised image. */
export function baseline(options:{readonly width:number;readonly height:number;readonly bits:readonly number[];readonly photometric?:number;readonly compression?:number;readonly rowsPerStrip?:number;readonly planar?:boolean;readonly predictor?:number;readonly fillOrder?:number;readonly palette?:readonly number[];readonly extra?:readonly TiffEntry[]}):TiffEntry[]{
 const entries:TiffEntry[]=[
  {tag:0x100,type:LONG,value:[options.width]},{tag:0x101,type:LONG,value:[options.height]},
  {tag:0x102,type:SHORT,value:options.bits},{tag:0x103,type:SHORT,value:[options.compression??1]},
  {tag:0x115,type:SHORT,value:[options.bits.length]},
 ];
 if(options.photometric!==undefined)entries.push({tag:0x106,type:SHORT,value:[options.photometric]});
 if(options.rowsPerStrip!==undefined)entries.push({tag:0x116,type:LONG,value:[options.rowsPerStrip]});
 if(options.planar)entries.push({tag:0x11c,type:SHORT,value:[2]});
 if(options.predictor!==undefined)entries.push({tag:0x13d,type:SHORT,value:[options.predictor]});
 if(options.fillOrder!==undefined)entries.push({tag:0x10a,type:SHORT,value:[options.fillOrder]});
 if(options.palette)entries.push({tag:0x140,type:SHORT,value:options.palette});
 return [...entries,...(options.extra??[])];
}
/** PackBits (TIFF 6.0 section 9): runs of 2..128 equal bytes as 1 - n, literals of up to 128 bytes as n - 1, per row. */
export function packBits(data:Uint8Array,rowBytes:number):Uint8Array{
 const out:number[]=[];
 for(let row=0;row<data.length;row+=rowBytes){
  let i=row;const end=row+rowBytes;
  while(i<end){
   let run=1;while(i+run<end&&run<128&&data[i+run]===data[i])run++;
   if(run>=2){out.push((257-run)&255,data[i]!);i+=run;continue;}
   let lit=1;while(i+lit<end&&lit<128&&!(i+lit+1<end&&data[i+lit]===data[i+lit+1]))lit++;
   out.push(lit-1);for(let k=0;k<lit;k++)out.push(data[i+k]!);i+=lit;
  }
 }
 return Uint8Array.from(out);
}
/** TIFF LZW (section 13): MSB-first codes, 258 first free code, the code width grows one code before 2^n entries (the decoder switches when its table reaches 2^n - 1, one entry behind). */
export function lzwTiff(data:Uint8Array):Uint8Array{
 const out:number[]=[];let acc=0,bits=0,width=9;
 const emit=(code:number)=>{acc=(acc*2**width)+code;bits+=width;while(bits>=8){bits-=8;out.push(Math.floor(acc/2**bits)&255);}acc%=2**bits;};
 let table=new Map<string,number>(),next=258;
 const reset=()=>{table=new Map();next=258;width=9;};
 emit(256);reset();
 let w='';
 for(const byte of data){
  const key=w+','+byte;
  if(w===''){w=String(byte);continue;}
  if(table.has(key)){w=key;continue;}
  emit(w.includes(',')?table.get(w)!:Number(w));
  table.set(key,next++);
  if(next===1<<width&&width<12)width++;
  if(next>=4094){emit(256);reset();}
  w=String(byte);
 }
 if(w!=='')emit(w.includes(',')?table.get(w)!:Number(w));
 emit(257);
 if(bits>0)out.push(Math.floor(acc*2**(8-bits))&255);
 return Uint8Array.from(out);
}
/** Deterministic bytes. */
export function noise(length:number,seed:number):Uint8Array{const b=new Uint8Array(length);let x=seed>>>0||1;for(let i=0;i<length;i++){x^=x<<13;x>>>=0;x^=x>>>17;x^=x<<5;x>>>=0;b[i]=x&255;}return b;}
