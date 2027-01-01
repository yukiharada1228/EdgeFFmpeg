// Independent baseline JPEG writer for test inputs the pinned mjpeg encoder cannot produce: gray and 4:1:1/4:4:0
// layouts, arbitrary restart intervals, non-interleaved scans, 16-bit quantizers, extreme coefficient levels and
// hand-made Huffman tables. Coefficients are given as quantized levels in zigzag order; the writer performs the
// DC prediction, run-length coding and byte stuffing of ITU-T T.81 F.1.2. It shares no code with the decoder.

export interface JpegComponent {readonly id:number;readonly h:number;readonly v:number;readonly tq:number}
export interface JpegScan {readonly components:readonly number[];readonly dc?:readonly number[];readonly ac?:readonly number[]}
export interface JpegWriterOptions {
 readonly width:number;readonly height:number;
 readonly components:readonly JpegComponent[];
 /** Quantizer tables in zigzag order: index, 8- or 16-bit precision and 64 values. */
 readonly quant:readonly {readonly index:number;readonly precision?:0|1;readonly values:readonly number[]}[];
 /** Levels (zigzag order) of the block at (bx, by) of component c, in that component's block grid. */
 readonly levels:(component:number,bx:number,by:number)=>readonly number[];
 readonly scans?:readonly JpegScan[];
 readonly restartInterval?:number;
 /** Extra 0xFF fill bytes before every RST marker. */
 readonly fillBeforeRestart?:number;
 /** Segments (marker, payload without length) placed after SOI. */
 readonly segments?:readonly {readonly marker:number;readonly payload:Uint8Array}[];
 /** Leave DHT out and rely on the decoder's default (Annex K) tables. */
 readonly omitHuffmanTables?:boolean;
 readonly sof?:number;
 /** Drop bytes from the end of the entropy-coded data of the last scan. */
 readonly truncateScan?:number;
 readonly omitEoi?:boolean;
}
export const standardLuminanceQuant=[16,11,12,14,12,10,16,14,13,14,18,17,16,19,24,40,26,24,22,22,24,49,35,37,29,40,58,51,61,60,57,51,56,55,64,72,92,78,64,68,87,69,55,56,80,109,81,87,95,98,103,104,103,62,77,113,121,112,100,120,92,101,103,99];
const segment=(marker:number,payload:Uint8Array)=>{const out=new Uint8Array(4+payload.length);out[0]=0xff;out[1]=marker;out[2]=(payload.length+2)>>8;out[3]=(payload.length+2)&255;out.set(payload,4);return out;};
const category=(value:number)=>{let magnitude=Math.abs(value),bits=0;while(magnitude){bits++;magnitude>>=1;}return bits;};
class BitWriter {
 bytes:number[]=[];private acc=0;private count=0;
 put(value:number,length:number){for(let i=length-1;i>=0;i--){this.acc=(this.acc<<1)|((value>>>i)&1);if(++this.count===8)this.flushByte();}}
 private flushByte(){const byte=this.acc&255;this.bytes.push(byte);if(byte===0xff)this.bytes.push(0);this.acc=0;this.count=0;}
 align(){while(this.count)this.put(1,1);}
}
/** A Huffman table (bits[1..16], values) giving every symbol used a 9-bit code (or 8 bits for up to 256). */
function tableFor(symbols:Set<number>):{bits:number[];values:number[];codes:Map<number,{code:number;length:number}>}{
 const values=[...symbols].sort((a,b)=>a-b);if(!values.length)values.push(0);
 const length=values.length<=255?8:9,bits=new Array(17).fill(0);bits[length]=values.length;
 const codes=new Map<number,{code:number;length:number}>();values.forEach((value,index)=>codes.set(value,{code:index,length}));
 return {bits,values,codes};
}
/** Annex K luminance tables as (bits, values), for streams that rely on the decoder defaults. */
const K3DC={bits:[0,0,1,5,1,1,1,1,1,1,0,0,0,0,0,0,0],values:[0,1,2,3,4,5,6,7,8,9,10,11]};
const K3AC={bits:[0,0,2,1,3,3,2,4,3,5,5,4,4,0,0,1,0x7d],values:[1,2,3,0,4,0x11,5,0x12,0x21,0x31,0x41,6,0x13,0x51,0x61,7,0x22,0x71,0x14,0x32,0x81,0x91,0xa1,8,0x23,0x42,0xb1,0xc1,0x15,0x52,0xd1,0xf0,0x24,0x33,0x62,0x72,0x82,9,0xa,0x16,0x17,0x18,0x19,0x1a,0x25,0x26,0x27,0x28,0x29,0x2a,0x34,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,0x49,0x4a,0x53,0x54,0x55,0x56,0x57,0x58,0x59,0x5a,0x63,0x64,0x65,0x66,0x67,0x68,0x69,0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x83,0x84,0x85,0x86,0x87,0x88,0x89,0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,0xa6,0xa7,0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xc2,0xc3,0xc4,0xc5,0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,0xe1,0xe2,0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf1,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,0xf9,0xfa]};
function canonical(bits:readonly number[],values:readonly number[]){const codes=new Map<number,{code:number;length:number}>();let code=0,k=0;for(let length=1;length<=16;length++){for(let n=0;n<bits[length]!;n++)codes.set(values[k++]!,{code:code++,length});code<<=1;}return codes;}

export function writeJpeg(options:JpegWriterOptions):Uint8Array{
 const {width,height,components}=options,hMax=Math.max(...components.map(c=>c.h)),vMax=Math.max(...components.map(c=>c.v));
 const scans=options.scans??[{components:components.map((_,i)=>i)}];
 const parts:Uint8Array[]=[Uint8Array.of(0xff,0xd8)];
 for(const extra of options.segments??[])parts.push(segment(extra.marker,extra.payload));
 for(const table of options.quant){const precision=table.precision??0,payload=new Uint8Array(1+64*(1+precision));payload[0]=(precision<<4)|table.index;table.values.forEach((value,i)=>{if(precision){payload[1+2*i]=value>>8;payload[2+2*i]=value&255;}else payload[1+i]=value;});parts.push(segment(0xdb,payload));}
 const sof=new Uint8Array(6+3*components.length);sof[0]=8;sof[1]=height>>8;sof[2]=height&255;sof[3]=width>>8;sof[4]=width&255;sof[5]=components.length;
 components.forEach((c,i)=>{sof[6+3*i]=c.id;sof[7+3*i]=(c.h<<4)|c.v;sof[8+3*i]=c.tq;});
 parts.push(segment(options.sof??0xc0,sof));
 if(options.restartInterval!==undefined)parts.push(segment(0xdd,Uint8Array.of(options.restartInterval>>8,options.restartInterval&255)));
 scans.forEach((scan,scanIndex)=>{
  // MCU geometry of this scan (A.2): interleaved scans use hMax/vMax, single-component scans one block per MCU.
  const interleaved=scan.components.length>1,mcuX=interleaved?Math.ceil(width/(8*hMax)):Math.ceil(Math.ceil(width*components[scan.components[0]!]!.h/hMax)/8);
  const mcuY=interleaved?Math.ceil(height/(8*vMax)):Math.ceil(Math.ceil(height*components[scan.components[0]!]!.v/vMax)/8);
  const blocksOf=(ci:number)=>{const c=components[ci]!;return interleaved?{h:c.h,v:c.v}:{h:1,v:1};};
  const units:{ci:number;slot:number;levels:readonly number[]}[][]=[];
  for(let my=0;my<mcuY;my++)for(let mx=0;mx<mcuX;mx++){const mcu:{ci:number;slot:number;levels:readonly number[]}[]=[];scan.components.forEach((ci,slot)=>{const {h,v}=blocksOf(ci);for(let y=0;y<v;y++)for(let x=0;x<h;x++)mcu.push({ci,slot,levels:options.levels(ci,mx*h+x,my*v+y)});});units.push(mcu);}
  // Symbols per table slot (one DC and one AC table per scan component here).
  const dcSymbols=scan.components.map(()=>new Set<number>()),acSymbols=scan.components.map(()=>new Set<number>());
  const visit=(emit:(slot:number,kind:'dc'|'ac',symbol:number,value:number,size:number)=>void,restart:(index:number)=>void)=>{
   const predictors=scan.components.map(()=>0);
   units.forEach((mcu,index)=>{
    if(options.restartInterval&&index&&index%options.restartInterval===0){predictors.fill(0);restart(index/options.restartInterval-1);}
    for(const unit of mcu){
     const diff=unit.levels[0]!-predictors[unit.slot]!;predictors[unit.slot]=unit.levels[0]!;
     const size=category(diff);emit(unit.slot,'dc',size,diff,size);
     let run=0;let last=63;while(last>0&&!unit.levels[last])last--;
     for(let k=1;k<=last;k++){const level=unit.levels[k]!;if(!level){run++;continue;}while(run>15){emit(unit.slot,'ac',0xf0,0,0);run-=16;}const s=category(level);emit(unit.slot,'ac',(run<<4)|s,level,s);run=0;}
     if(last<63)emit(unit.slot,'ac',0,0,0);
    }
   });
  };
  visit((slot,kind,symbol)=>(kind==='dc'?dcSymbols:acSymbols)[slot]!.add(symbol),()=>{});
  const dcTables=scan.components.map((_,slot)=>options.omitHuffmanTables?{bits:K3DC.bits,values:K3DC.values,codes:canonical(K3DC.bits,K3DC.values)}:tableFor(dcSymbols[slot]!));
  const acTables=scan.components.map((_,slot)=>options.omitHuffmanTables?{bits:K3AC.bits,values:K3AC.values,codes:canonical(K3AC.bits,K3AC.values)}:tableFor(acSymbols[slot]!));
  const dcIds=scan.dc??scan.components.map((_,slot)=>options.omitHuffmanTables?0:slot),acIds=scan.ac??scan.components.map((_,slot)=>options.omitHuffmanTables?0:slot);
  if(!options.omitHuffmanTables)scan.components.forEach((_,slot)=>{
   for(const [klass,table,id] of [[0,dcTables[slot]!,dcIds[slot]!],[1,acTables[slot]!,acIds[slot]!]] as const){
    const payload=new Uint8Array(17+table.values.length);payload[0]=(klass<<4)|id;for(let i=1;i<=16;i++)payload[i]=table.bits[i]!;payload.set(table.values,17);parts.push(segment(0xc4,payload));
   }
  });
  const header=new Uint8Array(1+2*scan.components.length+3);header[0]=scan.components.length;
  scan.components.forEach((ci,slot)=>{header[1+2*slot]=components[ci]!.id;header[2+2*slot]=(dcIds[slot]!<<4)|acIds[slot]!;});
  header[header.length-3]=0;header[header.length-2]=63;header[header.length-1]=0;
  parts.push(segment(0xda,header));
  let writer=new BitWriter();const data:number[]=[];
  visit((slot,kind,symbol,value,size)=>{
   const code=(kind==='dc'?dcTables:acTables)[slot]!.codes.get(symbol)!;writer.put(code.code,code.length);
   if(size)writer.put(value>0?value:value+(1<<size)-1,size);
  },index=>{writer.align();data.push(...writer.bytes);for(let i=0;i<(options.fillBeforeRestart??0);i++)data.push(0xff);data.push(0xff,0xd0+(index&7));writer=new BitWriter();});
  writer.align();data.push(...writer.bytes);
  if(scanIndex===scans.length-1&&options.truncateScan)data.length=Math.max(0,data.length-options.truncateScan);
  parts.push(Uint8Array.from(data));
 });
 if(!options.omitEoi)parts.push(Uint8Array.of(0xff,0xd9));
 const total=parts.reduce((sum,part)=>sum+part.length,0),out=new Uint8Array(total);let at=0;for(const part of parts){out.set(part,at);at+=part.length;}
 return out;
}
/** Deterministic pseudo-random levels: a DC walk and a few AC terms, scaled by amplitude. */
export function noiseLevels(seed:number,amplitude=40,acCount=12):(component:number,bx:number,by:number)=>number[]{
 return (component,bx,by)=>{
  let state=(seed*2654435761+component*40503+bx*9973+by*7919)>>>0;const next=()=>{state=(Math.imul(state,1103515245)+12345)>>>0;return state/4294967296;};
  const levels=new Array(64).fill(0);levels[0]=Math.round((next()*2-1)*amplitude);
  for(let n=0;n<acCount;n++)levels[1+Math.floor(next()*63)]=Math.round((next()*2-1)*amplitude/2);
  return levels;
 };
}
