// A minimal WebP lossless (VP8L) writer for tests: simple (one or two symbol) prefix codes only, no color cache or
// backward references. It reaches transform orders libwebp's encoder does not choose, such as a predictor transform
// that runs on colour-index-packed pixels with top-right predictors in the last packed column.

/** Bits written least significant first, as the VP8L reader consumes them. */
export class Vp8lBitWriter{
  private readonly bits:number[]=[];
  put(value:number,count:number):this{for(let i=0;i<count;i++)this.bits.push((value>>>i)&1);return this;}
  bytes():Uint8Array{const out=new Uint8Array((this.bits.length+7)>>3);this.bits.forEach((bit,i)=>{out[i>>3]=out[i>>3]!|(bit<<(i&7));});return out;}
}

/** An ARGB pixel as [a, r, g, b] bytes. */
export type Argb=readonly [number,number,number,number];

/** A simple prefix code over the one or two values a channel takes. */
function simpleCode(writer:Vp8lBitWriter,values:readonly number[]):(value:number)=>void{
  const symbols=[...new Set(values)].sort((a,b)=>a-b);
  if(symbols.length>2)throw new Error('the test writer codes at most two values per channel');
  writer.put(1,1).put(symbols.length-1,1).put(1,1).put(symbols[0]!,8);
  if(symbols.length===2)writer.put(symbols[1]!,8);
  return value=>{if(symbols.length===2)writer.put(value===symbols[0]?0:1,1);};
}
/** An entropy-coded image: no colour cache, (ARGB role) no meta prefix codes, five simple codes, literal pixels. */
export function writeEntropyImage(writer:Vp8lBitWriter,pixels:readonly Argb[],primary:boolean):void{
  writer.put(0,1);
  if(primary)writer.put(0,1);
  const green=simpleCode(writer,pixels.map(p=>p[2])),red=simpleCode(writer,pixels.map(p=>p[1])),blue=simpleCode(writer,pixels.map(p=>p[3])),alpha=simpleCode(writer,pixels.map(p=>p[0]));
  simpleCode(writer,[0]);
  for(const p of pixels){green(p[2]);red(p[1]);blue(p[3]);alpha(p[0]);}
}
export interface Vp8lTransform {readonly type:'predictor'|'color-indexing';readonly blockBits?:number;readonly image:readonly Argb[]}
/** A VP8L bitstream (signature and header included) with the given transforms, in bitstream order. */
export function writeVp8l(width:number,height:number,transforms:readonly Vp8lTransform[],primary:readonly Argb[]):Uint8Array{
  const writer=new Vp8lBitWriter();
  writer.put(0x2f,8).put(width-1,14).put(height-1,14).put(1,1).put(0,3);
  for(const transform of transforms){
    writer.put(1,1);
    if(transform.type==='predictor'){writer.put(0,2).put((transform.blockBits??2)-2,3);writeEntropyImage(writer,transform.image,false);}
    else{writer.put(3,2).put(transform.image.length-1,8);writeEntropyImage(writer,transform.image,false);}
  }
  writer.put(0,1);
  writeEntropyImage(writer,primary,true);
  return writer.bytes();
}
/** A simple-format RIFF/WEBP file around one VP8L chunk. */
export function vp8lFile(bitstream:Uint8Array):Uint8Array{
  const pad=bitstream.length&1,out=new Uint8Array(20+bitstream.length+pad),view=new DataView(out.buffer);
  out.set([0x52,0x49,0x46,0x46],0);view.setUint32(4,12+bitstream.length+pad,true);out.set([0x57,0x45,0x42,0x50,0x56,0x50,0x38,0x4c],8);
  view.setUint32(16,bitstream.length,true);out.set(bitstream,20);
  return out;
}
/**
 * Two colours packed eight pixels per byte, then a predictor transform (applied first, on the packed pixels) whose
 * every block uses `mode`. With mode 3, 5, 9 or 10 the last packed column of every row after the first reads the
 * pixel past the packed width, which FFmpeg's frame buffer never wrote.
 */
export function packedPredictorFile(width:number,height:number,mode:number):Uint8Array{
  const reduced=(width+7)>>3,blocks=((reduced+3)>>2)*((height+3)>>2);
  const palette:Argb[]=[[255,16,32,48],[0,0x90,0x90,0x90]];
  const predictor:Argb[]=Array.from({length:blocks},()=>[0,0,mode,0] as const);
  const primary:Argb[]=Array.from({length:reduced*height},(_,i)=>[0,0,(i*37)%3===0?0x5a:0,0] as const);
  return vp8lFile(writeVp8l(width,height,[{type:'color-indexing',image:palette},{type:'predictor',image:predictor}],primary));
}
