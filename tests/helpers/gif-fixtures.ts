/** Hand-crafted GIF fixtures. The LZW stream is an independent fixed-width
 * encoder (a clear code before the table would widen), so fixtures do not
 * depend on the decoder under test or on Native's encoder. */
export interface GifFixtureFrame {
 readonly left?:number;readonly top?:number;readonly width:number;readonly height:number;
 /** Color indices in display order, width*height. */
 readonly indices:ArrayLike<number>;
 readonly localPalette?:readonly (readonly [number,number,number])[];
 readonly interlace?:boolean;
 readonly gce?:{readonly disposal?:number;readonly transparent?:number;readonly delay?:number;readonly blockSize?:number};
 readonly minCodeSize?:number;
 /** Raw bytes placed before this frame's extensions (comments, app blocks, garbage). */
 readonly prefix?:ArrayLike<number>;
 /** Truncate the image data sub-block stream after this many LZW bytes. */
 readonly truncateLzw?:number;
 /** Declared descriptor size when it differs from the raster (overhang tests). */
 readonly declaredWidth?:number;readonly declaredHeight?:number;
}
export interface GifFixture {
 readonly width:number;readonly height:number;readonly version?:'87a'|'89a';
 readonly globalPalette?:readonly (readonly [number,number,number])[];
 readonly background?:number;readonly aspect?:number;
 readonly loop?:number;readonly comment?:string;
 readonly frames:readonly GifFixtureFrame[];
 readonly trailer?:boolean;readonly suffix?:ArrayLike<number>;
}
const bitsFor=(entries:number)=>{let bits=1;while((1<<bits)<entries)bits++;return bits;};
function subBlocks(bytes:readonly number[],out:number[]){for(let at=0;at<bytes.length;at+=255){const part=bytes.slice(at,at+255);out.push(part.length,...part);}out.push(0);}
/** Fixed-width LZW: every index is a literal; clears keep the code width constant. */
export function encodeLzwLiterals(indices:ArrayLike<number>,minCodeSize:number):number[]{
 const clear=1<<minCodeSize,end=clear+1,width=minCodeSize+1,perClear=(1<<minCodeSize)-2,bytes:number[]=[];let buffer=0,bits=0;
 const put=(code:number)=>{buffer|=code<<bits;bits+=width;while(bits>=8){bytes.push(buffer&255);buffer>>>=8;bits-=8;}};
 for(let i=0;i<indices.length;i++){if(i%perClear===0)put(clear);put(indices[i]!);}
 put(end);if(bits)bytes.push(buffer&255);return bytes;
}
const interlaceOrder=(height:number)=>{const rows:number[]=[];for(const [start,step] of [[0,8],[4,8],[2,4],[1,2]] as const)for(let y=start;y<height;y+=step)rows.push(y);return rows;};
export function buildGif(spec:GifFixture):Uint8Array{
 const out:number[]=[...'GIF'+(spec.version??'89a')].map(c=>c.charCodeAt(0));
 const palette=spec.globalPalette,paletteBits=palette?bitsFor(Math.max(2,palette.length)):1;
 out.push(spec.width&255,spec.width>>8,spec.height&255,spec.height>>8,(palette?0x80:0)|0x70|(paletteBits-1),spec.background??0,spec.aspect??0);
 if(palette)for(let i=0;i<1<<paletteBits;i++)out.push(...(palette[i]??[0,0,0]));
 if(spec.loop!==undefined)out.push(0x21,0xff,11,...[...'NETSCAPE2.0'].map(c=>c.charCodeAt(0)),3,1,spec.loop&255,spec.loop>>8,0);
 if(spec.comment!==undefined){out.push(0x21,0xfe);subBlocks([...spec.comment].map(c=>c.charCodeAt(0)),out);}
 for(const frame of spec.frames){
  if(frame.prefix)out.push(...Array.from(frame.prefix));
  if(frame.gce){const g=frame.gce,size=g.blockSize??4;out.push(0x21,0xf9,size,((g.disposal??0)<<2)|(g.transparent!==undefined?1:0),(g.delay??0)&255,(g.delay??0)>>8,g.transparent??0);for(let i=4;i<size;i++)out.push(0);out.push(0);}
  const local=frame.localPalette,localBits=local?bitsFor(Math.max(2,local.length)):0,w=frame.declaredWidth??frame.width,h=frame.declaredHeight??frame.height;
  out.push(0x2c,(frame.left??0)&255,(frame.left??0)>>8,(frame.top??0)&255,(frame.top??0)>>8,w&255,w>>8,h&255,h>>8,(local?0x80|(localBits-1):0)|(frame.interlace?0x40:0));
  if(local)for(let i=0;i<1<<localBits;i++)out.push(...(local[i]??[0,0,0]));
  const rows=frame.interlace?interlaceOrder(frame.height):Array.from({length:frame.height},(_,y)=>y),ordered:number[]=[];
  for(const y of rows)for(let x=0;x<frame.width;x++)ordered.push(frame.indices[y*frame.width+x]!);
  const minCodeSize=frame.minCodeSize??Math.max(2,local?localBits:paletteBits);out.push(minCodeSize);
  let lzw=encodeLzwLiterals(ordered,minCodeSize);if(frame.truncateLzw!==undefined)lzw=lzw.slice(0,frame.truncateLzw);
  if(frame.truncateLzw!==undefined){for(let at=0;at<lzw.length;at+=255){const part=lzw.slice(at,at+255);out.push(part.length,...part);}}else subBlocks(lzw,out);
 }
 if(spec.trailer!==false)out.push(0x3b);
 if(spec.suffix)out.push(...Array.from(spec.suffix));
 return Uint8Array.from(out);
}
/** A deterministic index raster. */
export function indexPattern(width:number,height:number,colors:number,salt=0):Uint8Array{
 return Uint8Array.from({length:width*height},(_,i)=>((i%width)*3+Math.floor(i/width)*5+salt*7+((i*2654435761)>>>28))%colors);
}
