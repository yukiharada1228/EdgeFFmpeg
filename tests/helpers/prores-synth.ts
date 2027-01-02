// ProRes streams built from chosen coefficients, for tests: the bitstream writer restates the ProRes frame, picture and
// slice syntax (frame header with optional matrices, picture header and slice index, slice headers with implicit or
// explicit V size) and the entropy coding the decoder reads (Rice/exp-Golomb codewords with the adaptive DC, run and
// level codebooks), independently of packages/avcodec/src/prores. writeProresMov wraps frames in a minimal QuickTime
// file (one video track, a chosen sample entry fourcc). reconstructProres restates the decoder's output for known
// coefficients with a matrix-form transform.

/** MSB-first bit writer. */
class BitWriter{
  private bytes:number[]=[];private acc=0;private used=0;
  put(value:number,bits:number):void{for(let i=bits-1;i>=0;i--){this.acc=(this.acc<<1)|(Math.floor(value/2**i)&1);if(++this.used===8){this.bytes.push(this.acc);this.acc=0;this.used=0;}}}
  finish():Uint8Array{if(this.used){this.bytes.push(this.acc<<(8-this.used));this.acc=0;this.used=0;}return Uint8Array.from(this.bytes);}
}

/** The codeword of `value` in `codebook` (switch bits in 0-1, exp-Golomb order in 2-4, Rice order in 5-7). */
function putCodeword(writer:BitWriter,codebook:number,value:number):void{
  const switchBits=codebook&3,rice=codebook>>5,exp=(codebook>>2)&7;
  const riceLimit=(switchBits+1)*2**rice;
  if(value<riceLimit){
    const q=Math.floor(value/2**rice);
    writer.put(0,q);writer.put(1,1);
    if(rice)writer.put(value%2**rice,rice);
    return;
  }
  const n=value-riceLimit+2**exp,length=Math.floor(Math.log2(n))+1;
  const zeros=length-exp+switchBits;
  writer.put(0,zeros);writer.put(n,length);
}

const FIRST_DC=0xb8,DC_CB=[0x04,0x28,0x28,0x4d,0x4d,0x70,0x70],RUN_CB=[0x06,0x06,0x05,0x05,0x04,0x29,0x29,0x29,0x29,0x28,0x28,0x28,0x28,0x28,0x28,0x4c],LEVEL_CB=[0x04,0x0a,0x05,0x06,0x04,0x28,0x28,0x28,0x28,0x4c];
export const PROGRESSIVE_SCAN=[0,1,8,9,2,3,10,11,16,17,24,25,18,19,26,27,4,5,12,20,13,6,7,14,21,28,29,22,15,23,30,31,32,33,40,48,41,34,35,42,49,56,57,50,43,36,37,44,51,58,59,52,45,38,39,46,53,60,61,54,47,55,62,63];
export const INTERLACED_SCAN=[0,8,1,9,16,24,17,25,2,10,3,11,18,26,19,27,32,40,33,34,41,48,56,49,42,35,43,50,57,58,51,59,4,12,5,6,13,20,28,21,14,7,15,22,29,36,44,37,30,23,31,38,45,52,60,53,46,39,47,54,61,62,55,63];

/** One plane of a slice: `blocks` coefficient blocks of 64 values in raster (not scan) order. */
export function encodePlane(coefficients:readonly number[],blocks:number,scan:readonly number[]):Uint8Array{
  const writer=new BitWriter();
  // DC: the first value signed-folded, then differences whose sign is carried by the codeword parity.
  let previous=coefficients[0]!;
  putCodeword(writer,FIRST_DC,previous>=0?previous*2:-previous*2-1);
  let code=5,sign=0;
  for(let b=1;b<blocks;b++){
    const delta=coefficients[b*64]!-previous;previous=coefficients[b*64]!;
    let next:number;
    if(delta===0){next=0;sign=0;}
    else{const wanted=delta<0?-1:0;next=wanted===sign?Math.abs(delta)*2:Math.abs(delta)*2-1;if(next&1)sign=~sign;}
    putCodeword(writer,DC_CB[Math.min(code,6)]!,next);code=next;
  }
  // AC: coefficient i of every block in turn (positions i * blocks + b), as runs of zeros and signed levels.
  let run=4,level=2,last=blocks-1;
  for(let i=1;i<64;i++)for(let b=0;b<blocks;b++){
    const value=coefficients[b*64+scan[i]!]!;
    if(!value)continue;
    const position=i*blocks+b,zeros=position-last-1;last=position;
    putCodeword(writer,RUN_CB[Math.min(run,15)]!,zeros);run=zeros;
    const magnitude=Math.abs(value);
    putCodeword(writer,LEVEL_CB[Math.min(level,9)]!,magnitude-1);level=magnitude;
    writer.put(value<0?1:0,1);
  }
  return writer.finish();
}

export interface SynthSlice {
  /** The slice header's quantiser byte (the decoder clips it to 1..224 and expands values above 128). */
  readonly qscale:number;
  /** Y, U and V coefficients (raster order, 64 per block, in the decoder's block order). */
  readonly planes:readonly [readonly number[],readonly number[],readonly number[]];
  /** Write the 8-byte slice header with an explicit V size (default 6 bytes). */
  readonly explicitV?:boolean;
  /** Replace a plane's coded bytes (for instance an empty chroma scan). */
  readonly override?:readonly [Uint8Array|null,Uint8Array|null,Uint8Array|null];
}
export interface SynthFrame {
  readonly width:number;readonly height:number;readonly chroma444:boolean;
  /** 0 progressive, 1 top field first, 2 bottom field first. */
  readonly frameType:number;
  readonly version?:number;
  /** 0-3: log2 of the slice width in macroblocks. */
  readonly log2SliceWidth:number;
  readonly lumaMatrix?:readonly number[];readonly chromaMatrix?:readonly number[];
  readonly colour?:readonly [number,number,number];
  /** The alpha_info nibble (non-zero streams are refused by the port). */
  readonly alphaInfo?:number;
  /** One list of slices per field picture (one for progressive frames). */
  readonly pictures:readonly (readonly SynthSlice[])[];
}

/** The slice layout decode_picture_header derives: macroblock counts per slice, row by row. */
export function sliceLayout(width:number,height:number,frameType:number,log2SliceWidth:number):{readonly mbWidth:number;readonly mbHeight:number;readonly slices:readonly {readonly mbX:number;readonly mbY:number;readonly count:number}[]}{
  const mbWidth=Math.ceil(width/16),mbHeight=frameType?Math.ceil(height/32):Math.ceil(height/16);
  const slices:{mbX:number;mbY:number;count:number}[]=[];
  for(let y=0;y<mbHeight;y++){
    let x=0,size=1<<log2SliceWidth;
    while(x<mbWidth){while(size>mbWidth-x)size>>=1;slices.push({mbX:x,mbY:y,count:size});x+=size;}
  }
  return {mbWidth,mbHeight,slices};
}

/** The packet of one frame: frame size, 'icpf', the frame header, then each picture. */
export function buildProresFrame(frame:SynthFrame):Uint8Array{
  const header:number[]=[];
  const flags=(frame.lumaMatrix?2:0)|(frame.chromaMatrix?1:0);
  const headerSize=20+(frame.lumaMatrix?64:0)+(frame.chromaMatrix?64:0);
  header.push(headerSize>>8,headerSize&255,0,frame.version??0,...'test'.split('').map(c=>c.charCodeAt(0)),frame.width>>8,frame.width&255,frame.height>>8,frame.height&255);
  header.push((frame.chroma444?0xc0:0x80)|(frame.frameType<<2),0,...(frame.colour??[2,2,2]),frame.alphaInfo??0,0,flags);
  if(frame.lumaMatrix)header.push(...frame.lumaMatrix);
  if(frame.chromaMatrix)header.push(...frame.chromaMatrix);
  const parts:Uint8Array[]=[Uint8Array.from(header)];
  const layout=sliceLayout(frame.width,frame.height,frame.frameType,frame.log2SliceWidth);
  const scan=frame.frameType?INTERLACED_SCAN:PROGRESSIVE_SCAN;
  for(const picture of frame.pictures){
    if(picture.length!==layout.slices.length)throw new Error(`picture needs ${layout.slices.length} slices`);
    const slices=picture.map((slice,i)=>{
      const count=layout.slices[i]!.count,blocks=[count*4,count*(frame.chroma444?4:2),count*(frame.chroma444?4:2)];
      const coded=slice.planes.map((plane,p)=>slice.override?.[p]??encodePlane(plane,blocks[p]!,scan));
      const size=slice.explicitV?8:6;
      const head=[size<<3,slice.qscale,coded[0]!.length>>8,coded[0]!.length&255,coded[1]!.length>>8,coded[1]!.length&255];
      if(slice.explicitV)head.push(coded[2]!.length>>8,coded[2]!.length&255);
      const bytes=new Uint8Array(size+coded[0]!.length+coded[1]!.length+coded[2]!.length);
      bytes.set(head);let at=size;for(const plane of coded){bytes.set(plane,at);at+=plane.length;}
      return bytes;
    });
    const indexSize=slices.length*2,total=8+indexSize+slices.reduce((sum,slice)=>sum+slice.length,0);
    const picture8=Uint8Array.from([8<<3,total>>>24,(total>>16)&255,(total>>8)&255,total&255,slices.length>>8,slices.length&255,frame.log2SliceWidth<<4]);
    const index=new Uint8Array(indexSize);slices.forEach((slice,i)=>{index[i*2]=slice.length>>8;index[i*2+1]=slice.length&255;});
    parts.push(picture8,index,...slices);
  }
  const size=8+parts.reduce((sum,part)=>sum+part.length,0),out=new Uint8Array(size);
  new DataView(out.buffer).setUint32(0,size);out.set([0x69,0x63,0x70,0x66],4);
  let at=8;for(const part of parts){out.set(part,at);at+=part.length;}
  return out;
}

/** Deterministic pseudo-random numbers (xorshift32). */
export function rng(seed:number):()=>number{let s=seed>>>0||1;return ()=>{s^=s<<13;s>>>=0;s^=s>>>17;s^=s<<5;s>>>=0;return s/4294967296;};}

/** Random coefficients for one plane: a DC walk and sparse AC values up to `maxLevel`. */
export function randomPlane(random:()=>number,blocks:number,options:{readonly density:number;readonly maxLevel:number;readonly maxDc:number}):number[]{
  const out=new Array<number>(blocks*64).fill(0);
  for(let b=0;b<blocks;b++){
    out[b*64]=Math.round((random()*2-1)*options.maxDc);
    for(let k=1;k<64;k++)if(random()<options.density)out[b*64+k]=(random()<0.5?-1:1)*(1+Math.floor(random()**3*options.maxLevel));
  }
  return out;
}

/** A frame of random slices. */
export function randomFrame(random:()=>number,base:Omit<SynthFrame,'pictures'>,slice:(index:number,field:number)=>{readonly qscale:number;readonly density:number;readonly maxLevel:number;readonly maxDc:number;readonly explicitV?:boolean}):SynthFrame{
  const layout=sliceLayout(base.width,base.height,base.frameType,base.log2SliceWidth),chroma=base.chroma444?4:2;
  const pictures=Array.from({length:base.frameType?2:1},(_,field)=>layout.slices.map((entry,i)=>{
    const s=slice(i,field);
    return {qscale:s.qscale,...(s.explicitV?{explicitV:true}:{}),planes:[randomPlane(random,entry.count*4,s),randomPlane(random,entry.count*chroma,s),randomPlane(random,entry.count*chroma,s)] as const};
  }));
  return {...base,pictures};
}

// ---- the restated reconstruction ----

const profiles={
  10:{w:[16384,22725,21407,19265,16384,12873,8867,4520],rowShift:13+2,colShift:18,max:1019},
  12:{w:[32767,45451,42813,38531,32767,25746,17734,9041],rowShift:16,colShift:17,max:4091},
} as const;
/** The transform matrix: entry (k, j) is the table weight of cos(j(2k+1)pi/16) with its sign; column 0 uses W4. */
function matrix(w:readonly number[]):number[][]{
  return Array.from({length:8},(_,k)=>Array.from({length:8},(_,j)=>{
    if(j===0)return w[4]!;
    let m=(j*(2*k+1))%32,sign=1;
    if(m>16)m=32-m;
    if(m>8){m=16-m;sign=-1;}
    return m===8?0:sign*w[m]!;
  }));
}
const wrap16=(v:number)=>((v%65536)+65536+32768)%65536-32768;
/** The (int) of an unsigned 32-bit sum: the exact sum reduced modulo 2^32 (the order of wrapping additions does not matter). */
const wrap32=(v:number)=>{const m=((v%4294967296)+4294967296)%4294967296;return m>=2147483648?m-4294967296:m;};
/** The dequantised, transformed and clipped 8x8 block for known coefficients. */
export function reconstructBlock(coefficients:readonly number[],qmat:readonly number[],depth:10|12):number[]{
  const p=profiles[depth],m=matrix(p.w);
  const block=coefficients.map((c,i)=>wrap16(c*wrap16(qmat[i]!)));
  for(let r=0;r<8;r++){
    const row=block.slice(r*8,r*8+8);
    if(row.slice(1).every(v=>v===0)){
      // The DC-only shortcut of idctRowCondDC: (dc + 1) >> 1 for both depths.
      const dc=wrap16((row[0]!+1)>>1);for(let j=0;j<8;j++)block[r*8+j]=dc;continue;
    }
    for(let k=0;k<8;k++){let sum=2**(p.rowShift-1);for(let j=0;j<8;j++)sum+=m[k]![j]!*row[j]!;block[r*8+k]=wrap16(Math.floor(wrap32(sum)/2**p.rowShift));}
  }
  for(let c=0;c<8;c++)block[c]=wrap16(block[c]!+8192);
  const bias=Math.trunc(2**(p.colShift-1)/p.w[4]!)*p.w[4]!;
  const out=new Array<number>(64);
  for(let c=0;c<8;c++){
    const col=Array.from({length:8},(_,r)=>block[r*8+c]!);
    for(let k=0;k<8;k++){let sum=bias;for(let j=0;j<8;j++)sum+=m[k]![j]!*col[j]!;out[k*8+c]=Math.min(p.max,Math.max(4,wrap16(Math.floor(wrap32(sum)/2**p.colShift))));}
  }
  return out;
}

/** The decoded picture of a synthesized frame, restated: every block placed in its macroblock and field, then cropped. */
export function reconstructProres(frame:SynthFrame,depth:10|12):{readonly planes:readonly number[][];readonly chromaWidth:number}{
  const layout=sliceLayout(frame.width,frame.height,frame.frameType,frame.log2SliceWidth);
  const lumaW=layout.mbWidth*16,chromaW=frame.chroma444?lumaW:lumaW/2,rows=layout.mbHeight*16*(frame.frameType?2:1);
  const full=[new Array<number>(lumaW*rows).fill(0),new Array<number>(chromaW*rows).fill(0),new Array<number>(chromaW*rows).fill(0)];
  const luma=frame.lumaMatrix??new Array<number>(64).fill(4),chroma=frame.chromaMatrix??luma;
  frame.pictures.forEach((picture,field)=>{
    // Field pictures: the first goes to the top rows for top field first (frame type 1), the bottom rows otherwise.
    const rowOffset=frame.frameType?((field===0)===(frame.frameType===1)?0:1):0,step=frame.frameType?2:1;
    picture.forEach((slice,i)=>{
      const entry=layout.slices[i]!;
      let q=Math.min(224,Math.max(1,slice.qscale));if(q>128)q=(q-96)*4;
      const qLuma=luma.map(v=>v*q),qChroma=chroma.map(v=>v*q);
      const place=(plane:number,width:number,x0:number,y0:number,block:number[])=>{for(let y=0;y<8;y++)for(let x=0;x<8;x++)full[plane]![((y0+y)*step+rowOffset)*width+x0+x]=block[y*8+x]!;};
      for(let mb=0;mb<entry.count;mb++){
        const x=(entry.mbX+mb)*16,y=entry.mbY*16;
        for(let b=0;b<4;b++)place(0,lumaW,x+(b&1)*8,y+(b>>1)*8,reconstructBlock(slice.planes[0].slice((mb*4+b)*64,(mb*4+b+1)*64),qLuma,depth));
        const per=frame.chroma444?4:2,cx=frame.chroma444?x:x/2;
        for(let plane=1;plane<3;plane++)for(let b=0;b<per;b++){
          // Chroma blocks run down each 8-wide column pair: (0,0), (0,8), then (8,0), (8,8) for 4:4:4.
          place(plane,chromaW,cx+(b>>1)*8,y+(b&1)*8,reconstructBlock(slice.planes[plane as 1|2].slice((mb*per+b)*64,(mb*per+b+1)*64),qChroma,depth));
        }
      }
    });
  });
  const cw=frame.chroma444?frame.width:Math.ceil(frame.width/2);
  const crop=(plane:number[],stride:number,w:number)=>{const out:number[]=[];for(let y=0;y<frame.height;y++)out.push(...plane.slice(y*stride,y*stride+w));return out;};
  return {planes:[crop(full[0]!,lumaW,frame.width),crop(full[1]!,chromaW,cw),crop(full[2]!,chromaW,cw)],chromaWidth:cw};
}

// ---- a minimal QuickTime file ----

const u32=(v:number)=>[v>>>24,(v>>>16)&255,(v>>>8)&255,v&255],u16=(v:number)=>[(v>>8)&255,v&255];
const fourcc=(s:string)=>s.split('').map(c=>c.charCodeAt(0));
const box=(type:string,...body:(readonly number[])[]):number[]=>{const flat=body.flat();return [...u32(flat.length+8),...fourcc(type),...flat];};
const identity=[0x10000,0,0,0,0x10000,0,0,0,0x40000000].flatMap(u32);

/** One video track of `frames` (each `duration` ticks of `timescale`), the sample entry `tag`, optional pasp spacing. */
export function writeProresMov(frames:readonly Uint8Array[],options:{readonly tag:string;readonly width:number;readonly height:number;readonly timescale:number;readonly duration:number;readonly pasp?:readonly [number,number]}):Uint8Array{
  const ftyp=box('ftyp',fourcc('qt  '),u32(0x200),fourcc('qt  '));
  const payload=frames.reduce((sum,frame)=>sum+frame.length,0),mdatStart=ftyp.length+8;
  const total=frames.length*options.duration;
  const entry=box(options.tag,[0,0,0,0,0,0],u16(1),u16(0),u16(0),fourcc('test'),u32(0),u32(0),u16(options.width),u16(options.height),u32(0x480000),u32(0x480000),u32(0),u16(1),new Array<number>(32).fill(0),u16(24),u16(0xffff),options.pasp?box('pasp',u32(options.pasp[0]),u32(options.pasp[1])):[]);
  const offsets:number[]=[];let at=mdatStart;for(const frame of frames){offsets.push(at);at+=frame.length;}
  const stbl=box('stbl',box('stsd',u32(0),u32(1),entry),box('stts',u32(0),u32(1),u32(frames.length),u32(options.duration)),box('stsc',u32(0),u32(1),u32(1),u32(1),u32(1)),
    box('stsz',u32(0),u32(0),u32(frames.length),frames.flatMap(frame=>u32(frame.length))),box('stco',u32(0),u32(frames.length),offsets.flatMap(u32)));
  const minf=box('minf',box('vmhd',u32(1),u16(0),u16(0),u16(0),u16(0)),box('dinf',box('dref',u32(0),u32(1),box('url ',u32(1)))),stbl);
  const mdia=box('mdia',box('mdhd',u32(0),u32(0),u32(0),u32(options.timescale),u32(total),u16(0x55c4),u16(0)),box('hdlr',u32(0),fourcc('mhlr'),fourcc('vide'),u32(0),u32(0),u32(0),[0]),minf);
  const tkhd=box('tkhd',u32(3),u32(0),u32(0),u32(1),u32(0),u32(total),u32(0),u32(0),u16(0),u16(0),u16(0),u16(0),identity,u32(options.width*65536),u32(options.height*65536));
  const moov=box('moov',box('mvhd',u32(0),u32(0),u32(0),u32(options.timescale),u32(total),u32(0x10000),u16(0x100),new Array<number>(10).fill(0),identity,new Array<number>(24).fill(0),u32(2)),box('trak',tkhd,mdia));
  const out=new Uint8Array(ftyp.length+8+payload+moov.length);
  out.set(ftyp);out.set([...u32(payload+8),...fourcc('mdat')],ftyp.length);
  at=mdatStart;for(const frame of frames){out.set(frame,at);at+=frame.length;}
  out.set(moov,at);
  return out;
}
