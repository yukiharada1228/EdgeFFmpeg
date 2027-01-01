// A small, deterministic Vorbis I test-stream writer for the decoder fixtures. The pinned reference's own vorbis
// encoder only writes stereo with one 2048-sample block size, so this writer produces the rest of the scoped subset:
// mono, 5.1 and 7.1 layouts, short/long block transitions and block sizes 64 .. 8192, residue types 0, 1 and 2,
// several submaps and coupling steps, floor 1 multipliers 1 .. 4 with subclass books, codebooks in ordered, sparse and
// dense form with lookup types 0 and 1 (sequence_p included), single-entry and 26-bit codebooks, the libvorbis
// residue-length quirk and truncated (overread) packets. Streams are spec-valid; their audio quality is irrelevant
// (the floors follow a naive MDCT envelope of the input, residues are coarse quantizations). Ogg pages are written
// here (RFC 3533 with the Vorbis granule rules). Not part of the port: fixture generation only.

/** LSB-first bit writer (the Vorbis bit packing the little-endian reader reads). */
export class BitWriter {
 constructor(){this.bytes=[];this.bit=0;}
 put(n,value){for(let i=0;i<n;i++){const b=Math.floor(value/2**i)%2;if(this.bit===0)this.bytes.push(0);if(b)this.bytes[this.bytes.length-1]|=1<<this.bit;this.bit=(this.bit+1)&7;}return this;}
 get bits(){return this.bytes.length*8-(this.bit?8-this.bit:0);}
 finish(){return Uint8Array.from(this.bytes);}
}
const ilog=i=>{const v=(2*i)>>>0;return v?31-Math.clz32(v):0;};
const nthRoot=(x,n)=>{let ret=0,j;do{++ret;j=ret;for(let i=0;i<n-1;i++)j=Math.imul(j,ret)>>>0;}while(j<=x);return ret-1;};
/** ff_vorbis_len2vlc (the canonical Vorbis codeword assignment); throws for an invalid length set. */
export function lengthsToCodes(bits){
 const codes=new Array(bits.length).fill(null),exit=new Array(33).fill(0);exit[0]=404;
 let p=0;for(;p<bits.length&&!bits[p];++p);
 if(p===bits.length)return codes;
 codes[p]=0;for(let i=0;i<bits[p];++i)exit[i+1]=2**i;
 for(++p;p<bits.length;++p){
  if(!bits[p])continue;
  let i=bits[p];for(;i>0;--i)if(exit[i])break;
  if(!i)throw new Error('overspecified codebook');
  const code=exit[i];exit[i]=0;
  for(let j=i+1;j<=bits[p];++j)exit[j]=code+2**(j-1);
  codes[p]=code;
 }
 if(bits.filter(Boolean).length>1&&exit.slice(1).some(Boolean))throw new Error('underspecified codebook');
 return codes;
}
/** Vorbis float32 packing of an integer: mantissa |v|, exponent 788. */
const packFloat=v=>((v<0?0x80000000:0)+((v===0?0:788)*2**21)+Math.abs(v))>>>0;

/**
 * A codebook: dimensions, per-entry lengths (0 = unused), the header form ('dense' | 'sparse' | 'ordered') and for
 * lookup type 1 the integer minimum, delta, value count and sequence_p flag.
 */
export function codebook({dimensions,lengths,form='dense',lookup=0,minimum=0,delta=1,values=0,sequence=false}){
 const codes=lengthsToCodes(lengths),used=[];
 for(let i=0;i<lengths.length;i++)if(lengths[i])used.push(i);
 const book={dimensions,lengths,form,lookup,minimum,delta,values,sequence,codes,used,entries:lengths.length};
 if(lookup===1){
  if(values**dimensions!==lengths.length&&nthRoot(lengths.length,dimensions)!==values)throw new Error('lookup values');
  // symbol (compacted index) -> entry, and the entry's vector.
  book.vector=entry=>{let last=0,offset=entry;const out=[];for(let k=0;k<dimensions;k++){const v=(offset%values)*delta+minimum+last;out.push(v);if(sequence)last=v;offset=Math.floor(offset/values);}return out;};
  book.lookupVector=new Map();for(const entry of used)book.lookupVector.set(book.vector(entry).join(','),entry);
 }
 return book;
}
function writeCodebook(w,book){
 w.put(24,0x564342).put(16,book.dimensions).put(24,book.entries);
 if(book.form==='ordered'){
  w.put(1,1);
  let current=0,length=book.lengths[0];w.put(5,length-1);
  while(current<book.entries){
   let count=0;while(current+count<book.entries&&book.lengths[current+count]===length)count++;
   w.put(ilog(book.entries-current),count);current+=count;length++;
  }
 }else{
  w.put(1,0);w.put(1,book.form==='sparse'?1:0);
  for(const len of book.lengths){if(book.form==='sparse'){w.put(1,len?1:0);if(len)w.put(5,len-1);}else w.put(5,len-1);}
 }
 w.put(4,book.lookup);
 if(book.lookup===1||book.lookup===2){
  w.put(32,packFloat(book.minimum)).put(32,packFloat(book.delta));
  const valueBits=Math.max(1,ilog(book.values-1)),count=book.lookup===1?book.values:book.entries*book.dimensions;w.put(4,valueBits-1).put(1,book.sequence?1:0);
  for(let i=0;i<count;i++)w.put(valueBits,i%book.values);
 }
}
/** Write the codeword of entry `entry` (the compacted symbol for lookup type 1, the entry otherwise). */
function writeEntry(w,book,entry){if(!book.lengths[entry])throw new Error(`unused entry ${entry}`);w.put(book.lengths[entry],book.codes[entry]);}

/** A complete length set for n entries using lengths a and a+1 (n between 2^a and 2^(a+1)). */
export function completeLengths(n){
 let a=0;while(2**(a+1)<=n)a++;
 if(2**a===n)return new Array(n).fill(a||1);
 const x=2**(a+1)-n;return [...new Array(x).fill(a),...new Array(n-x).fill(a+1)];
}

// ---- floor 1 ----
const renderPoint=(x0,y0,x1,y1,x)=>{const dy=y1-y0,adx=x1-x0,ady=Math.abs(dy),err=ady*(x-x0),off=Math.trunc(err/adx);return dy<0?y0-off:y0+off;};
/** The decoder's floor reconstruction (vorbis_floor1_decode after the reads, ff_vorbis_floor1_render_list). */
function floorCurve(floor,finals,flags,table,samples){
 const out=new Float64Array(samples),mult=floor.multiplier;
 const line=(x0,y0,x1,y1)=>{
  const clip=y=>table[Math.max(0,Math.min(255,y))];
  const dy=y1-y0,adx=x1-x0;let ady=Math.abs(dy);const sy=dy<0?-1:1;
  if(x0<samples)out[x0]=clip(y0);
  if(ady*2<=adx){let err=-adx,x=x0-(x1-1);const base=x1-1;let y=y0;
   while(++x<0){err+=ady;if(err>=0){err+=ady-adx;y+=sy;if(base+x<samples)out[base+x]=clip(y);x++;}if(base+x<samples)out[base+x]=clip(y);}
   if(x<=0){if(err+ady>=0)y+=sy;if(base+x<samples)out[base+x]=clip(y);}
  }else{const b=Math.trunc(dy/adx);let x=x0,y=y0,err=-adx;ady-=Math.abs(b)*adx;while(++x<x1){y+=b;err+=ady;if(err>=0){err-=adx;y+=sy;}if(x<samples)out[x]=clip(y);}}
 };
 let lx=0,ly=finals[0]*mult;const limit=floor.list[1].x;
 for(let i=1;i<floor.list.length;i++){const pos=floor.order[i];if(flags[pos]){const x1=floor.list[pos].x,y1=finals[pos]*mult;if(lx<limit)line(lx,ly,Math.min(x1,limit),y1);lx=x1;ly=y1;}if(lx>=limit)break;}
 if(lx<limit)line(lx,ly,limit,ly);
 return out;
}
/** The coded values for the desired posts (the inverse of the decoder's amplitude computation). */
function codePosts(floor,posts){
 const range=[256,128,86,64][floor.multiplier-1],vals=[posts[0],posts[1]],finals=[posts[0],posts[1]],flags=[1,1];
 for(let i=2;i<floor.list.length;i++){
  const {low,high,x}=floor.list[i],predicted=renderPoint(floor.list[low].x,finals[low],floor.list[high].x,finals[high],x);
  const highroom=range-predicted,lowroom=predicted,room=2*Math.min(highroom,lowroom),d=posts[i]-predicted;
  let val=0;
  if(d>0)val=2*d<room?2*d:d+lowroom;
  else if(d<0)val=-2*d-1<room?-2*d-1:-d+highroom-1;
  // Check against the decoder's rule.
  let final=predicted;
  if(val){flags[low]=1;flags[high]=1;flags[i]=1;if(val>=room)final=highroom>lowroom?val-lowroom+predicted:predicted-val+highroom-1;else final=val&1?predicted-(val+1)/2:predicted+val/2;}
  else flags[i]=flags[i]??0;
  if(final!==posts[i])throw new Error('floor post coding');
  vals.push(val);finals.push(final);
 }
 return {vals,finals,flags:floor.list.map((_,i)=>flags[i]?1:0)};
}
function writeFloorHeader(w,floor,bookIndex){
 w.put(16,1).put(5,floor.partitionClasses.length);
 for(const c of floor.partitionClasses)w.put(4,c);
 const maximum=Math.max(-1,...floor.partitionClasses);
 for(let c=0;c<=maximum;c++){
  const cls=floor.classes[c];w.put(3,cls.dim-1).put(2,cls.subclasses);
  if(cls.subclasses)w.put(8,bookIndex(cls.masterbook));
  for(let k=0;k<1<<cls.subclasses;k++)w.put(8,cls.books[k]===null?0:bookIndex(cls.books[k])+1);
 }
 w.put(2,floor.multiplier-1).put(4,floor.rangebits);
 for(let i=2;i<floor.list.length;i++)w.put(floor.rangebits,floor.list[i].x);
}
/** Write one channel's floor; returns the reconstructed curve. */
function writeFloor(w,floor,posts,table,samples){
 const range=[256,128,86,64][floor.multiplier-1];
 w.put(1,1).put(ilog(range-1),posts[0]).put(ilog(range-1),posts[1]);
 const coded=codePosts(floor,posts);let offset=2;
 for(const c of floor.partitionClasses){
  const cls=floor.classes[c],csub=(1<<cls.subclasses)-1,choices=[];
  for(let j=0;j<cls.dim;j++){
   const v=coded.vals[offset+j];
   // The subclass books that can carry v; zeros alternate between the "no book" form and a single-entry book.
   const candidates=[];
   for(let k=0;k<=csub;k++){const book=cls.books[k];if(book===null?v===0:v<book.entries&&book.lengths[v])candidates.push(k);}
   if(!candidates.length)throw new Error(`floor value ${v} has no book`);
   const size=k=>cls.books[k]===null?0:cls.books[k].entries;
   candidates.sort((a,b)=>size(a)-size(b));
   let pick=candidates[0];
   if(v===0&&(offset+j)%2){const single=candidates.find(k=>size(k)===1);if(single!==undefined)pick=single;}
   choices.push(pick);
  }
  if(cls.subclasses){let cval=0;for(let j=cls.dim-1;j>=0;j--)cval=cval*(csub+1)+choices[j];writeEntry(w,cls.masterbook,cval);}
  for(let j=0;j<cls.dim;j++){const book=cls.books[choices[j]];if(book!==null)writeEntry(w,book,coded.vals[offset+j]);}
  offset+=cls.dim;
 }
 return floorCurve(floor,coded.finals,coded.flags,table,samples);
}
/** Desired posts from a spectrum: the inverse-dB index just below a third of the local peak. */
function postsFor(floor,spectrum,table){
 const range=[256,128,86,64][floor.multiplier-1];
 return floor.list.map(({x})=>{
  let peak=0;for(let k=Math.max(0,x-3);k<=Math.min(spectrum.length-1,x+3);k++)peak=Math.max(peak,Math.abs(spectrum[k]));
  let index=0;for(let i=0;i<256;i++)if(table[i]<=peak/3)index=i;
  return Math.max(1,Math.min(range-1,Math.floor(index/floor.multiplier)));
 });
}

// ---- residue ----
/**
 * Write a residue for the submap's channels following vorbis_residue_decode_internal's read order. `vectors` are the
 * integer targets per channel (length vlen), `decode[j]` false for channels the decoder skips.
 */
function writeResidue(w,res,vectors,decode,vlen,chLeft,overrun){
 const ch=vectors.length;let chUsed=ch,maxOutput=(ch-1)*vlen,ptns=Math.floor((res.end-res.begin)/res.partitionSize),bug=false;
 let targets=vectors,active=decode.slice();
 if(res.type===2){
  if(active.every(flag=>!flag))return;
  chUsed=1;maxOutput+=Math.floor(res.end/ch);
  const interleaved=new Array(ch*vlen).fill(0);for(let j=0;j<ch;j++)for(let i=0;i<vlen;i++)interleaved[i*ch+j]=vectors[j][i];
  targets=[interleaved];active=[true];
 }else maxOutput+=res.end;
 if(maxOutput>chLeft*vlen){if(maxOutput<=chLeft*vlen+Math.floor(res.partitionSize*chUsed/ch)){ptns--;bug=true;}else throw new Error('residue does not fit');}
 const cpc=res.classbook.dimensions,C=res.classes.length,step=book=>res.partitionSize/book.dimensions;
 // Classify every partition: the first class whose pass books can represent the partition (class 0 is silence).
 const remainders=targets.map(t=>t.slice());
 const classify=(j,p)=>{
  const at=res.begin+p*res.partitionSize,part=targets[j].slice(at,at+res.partitionSize);
  if(part.every(v=>v===0))return 0;
  for(let c=1;c<C;c++){if(res.classes[c].fits(part))return c;}
  throw new Error('partition has no class');
 };
 const classes=targets.map((_,j)=>Array.from({length:ptns},(_,p)=>active[j]?classify(j,p):0));
 for(let pass=0;pass<=res.maxpass;pass++){
  for(let p=0;p<ptns;){
   if(pass===0)for(let j=0;j<chUsed;j++){if(!active[j])continue;let word=0;for(let i=0;i<cpc;i++)word=word*C+(p+i<ptns?classes[j][p+i]:0);writeEntry(w,res.classbook,word);}
   for(let i=0;i<cpc&&p<ptns;i++,p++){
    for(let j=0;j<chUsed;j++){
     if(!active[j])continue;
     const book=res.classes[classes[j][p]].books[pass];
     if(!book||!book.lookup)continue;
     if(overrun&&w.bits>=overrun)return 'overrun';
     const at=res.begin+p*res.partitionSize,s=step(book);
     for(let k=0;k<s;k++){
      const positions=[];for(let l=0;l<book.dimensions;l++)positions.push(res.type===0?at+k+l*s:at+k*book.dimensions+l);
      const wanted=positions.map(position=>remainders[j][position]);
      const vector=res.classes[classes[j][p]].take(pass,wanted);
      const entry=book.lookupVector.get(vector.join(','));
      if(entry===undefined)throw new Error(`vector ${vector} not in book`);
      writeEntry(w,book,entry);
      positions.forEach((position,l)=>{remainders[j][position]-=vector[l];});
     }
    }
   }
  }
  if(bug&&pass===0)for(let j=0;j<chUsed;j++)if(active[j])writeEntry(w,res.classbook,0);
 }
}

// ---- stream ----
const windowValue=(n,N)=>Math.sin(Math.PI/2*Math.sin((n+0.5)/N*Math.PI)**2);
function mdct(signal,start,N){
 const half=N/2,out=new Float64Array(half),input=new Float64Array(N);
 for(let n=0;n<N;n++)input[n]=(signal[start+n]??0)*windowValue(n,N);
 for(let k=0;k<half;k++){let sum=0;const f=2*Math.PI/N*(k+0.5);for(let n=0;n<N;n++)sum+=input[n]*Math.cos(f*(n+0.5+N/4));out[k]=sum*2/N;}
 return out;
}

/**
 * Encode a stream. `config`: rate, channels, bl0, bl1, codebooks (array), floors, residues, mappings ({submaps:
 * [{floor, residue}], mux, coupling: [[mag, ang]]}), modes ([{blockflag, mapping}]), pattern (mode numbers per packet,
 * -1 for a packet with an invalid mode number),
 * silent(channel, packet) (floor unused), overrun (packet index -> residue bit budget) and the signal per channel.
 */
export function encodeStream(config,table){
 const books=config.codebooks,bookIndex=book=>{const i=books.indexOf(book);if(i<0)throw new Error('unknown book');return i;};
 const id=new BitWriter();id.put(8,1);for(const c of 'vorbis')id.put(8,c.charCodeAt(0));
 id.put(32,0).put(8,config.channels).put(32,config.rate).put(32,0).put(32,config.nominal??0).put(32,0).put(4,config.bl0).put(4,config.bl1).put(1,1);
 const comment=new BitWriter();comment.put(8,3);for(const c of 'vorbis')comment.put(8,c.charCodeAt(0));
 const vendor='EdgeFFmpeg Vorbis test writer';comment.put(32,vendor.length);for(const c of vendor)comment.put(8,c.charCodeAt(0));
 const tags=config.tags??[];comment.put(32,tags.length);for(const tag of tags){comment.put(32,tag.length);for(const c of tag)comment.put(8,c.charCodeAt(0));}comment.put(1,1);
 const setup=new BitWriter();setup.put(8,5);for(const c of 'vorbis')setup.put(8,c.charCodeAt(0));
 setup.put(8,books.length-1);for(const book of books)writeCodebook(setup,book);
 setup.put(6,0).put(16,0);
 setup.put(6,config.floors.length-1);for(const floor of config.floors){if(floor.type===0){setup.put(16,0).put(8,8).put(16,22050).put(16,256).put(6,12).put(8,100).put(4,0).put(8,0);}else writeFloorHeader(setup,floor,bookIndex);}
 setup.put(6,config.residues.length-1);
 for(const res of config.residues){
  setup.put(16,res.type).put(24,res.begin).put(24,res.end).put(24,res.partitionSize-1).put(6,res.classes.length-1).put(8,bookIndex(res.classbook));
  const cascades=res.classes.map(cls=>cls.books.reduce((mask,book,pass)=>book?mask|(1<<pass):mask,0));
  for(const cascade of cascades){setup.put(3,cascade&7);if(cascade>>3){setup.put(1,1).put(5,cascade>>3);}else setup.put(1,0);}
  for(const cls of res.classes)cls.books.forEach(book=>{if(book)setup.put(8,bookIndex(book));});
 }
 setup.put(6,config.mappings.length-1);
 for(const mapping of config.mappings){
  setup.put(16,0);
  if(mapping.submaps.length>1)setup.put(1,1).put(4,mapping.submaps.length-1);else setup.put(1,0);
  if(mapping.coupling.length){setup.put(1,1).put(8,mapping.coupling.length-1);for(const [m,a] of mapping.coupling)setup.put(ilog(config.channels-1),m).put(ilog(config.channels-1),a);}else setup.put(1,0);
  setup.put(2,0);
  if(mapping.submaps.length>1)for(let c=0;c<config.channels;c++)setup.put(4,mapping.mux[c]);
  for(const submap of mapping.submaps)setup.put(8,0).put(8,config.floors.indexOf(submap.floor)).put(8,config.residues.indexOf(submap.residue));
 }
 setup.put(6,config.modes.length-1);
 for(const mode of config.modes)setup.put(1,mode.blockflag).put(16,0).put(16,0).put(8,config.mappings.indexOf(mode.mapping));
 setup.put(1,1);
 const headers=[id.finish(),comment.finish(),setup.finish()];
 // Audio packets.
 const sizes=[1<<config.bl0,1<<config.bl1],packets=[],durations=[];
 let center=0,previous=null;
 config.pattern.forEach((modeNumber,index)=>{
  if(modeNumber<0){
   // An out-of-range mode number (the mode count must not be a power of two): the decoder rejects the packet.
   const w=new BitWriter();w.put(1,0).put(ilog(config.modes.length-1),config.modes.length).put(8,0x5a);
   packets.push(w.finish());durations.push(0);return;
  }
  const mode=config.modes[modeNumber],mapping=mode.mapping,N=sizes[mode.blockflag],vlen=N/2;
  if(previous!==null)center+=sizes[previous]/4+N/4;
  const w=new BitWriter();w.put(1,0);
  if(config.modes.length>1)w.put(ilog(config.modes.length-1),modeNumber);
  if(mode.blockflag){const next=config.pattern.slice(index+1).find(m=>m>=0);w.put(1,previous===null||previous?1:0).put(1,next===undefined||config.modes[next].blockflag?1:0);}
  const spectra=[],floors=[],used=[];
  for(let c=0;c<config.channels;c++){
   const submap=mapping.submaps[mapping.submaps.length>1?mapping.mux[c]:0],floor=submap.floor;
   const spectrum=mdct(config.signal[c],center-N/2,N);spectra.push(spectrum);
   if(config.silent?.(c,index)){w.put(1,0);floors.push(null);used.push(false);continue;}
   floors.push(writeFloor(w,floor,postsFor(floor,spectrum,table),table,vlen));used.push(true);
  }
  const decode=used.slice();
  for(let i=mapping.coupling.length-1;i>=0;i--){const [m,a]=mapping.coupling[i];if(decode[m]||decode[a]){decode[m]=true;decode[a]=true;}}
  // Residue targets: spectrum / floor, coupled like vorbisenc, quantized by each residue's classes.
  const targets=spectra.map((spectrum,c)=>Array.from({length:vlen},(_,k)=>floors[c]?spectrum[k]/Math.max(floors[c][k],1e-9):0));
  for(const [m,a] of mapping.coupling){for(let k=0;k<vlen;k++){const mag=targets[m][k];let ang=targets[a][k];const orig=ang;ang-=mag;if(mag>0)ang=-ang;if(ang<0)targets[m][k]=orig;targets[a][k]=ang;}}
  let chLeft=config.channels;
  for(let s=0;s<mapping.submaps.length;s++){
   const channels=[];for(let c=0;c<config.channels;c++)if(mapping.submaps.length===1||mapping.mux[c]===s)channels.push(c);
   const res=mapping.submaps[s].residue,limit=res.limit;
   const vectors=channels.map(c=>targets[c].map((v,k)=>k<res.end?Math.max(-limit,Math.min(limit,Math.round(v*res.gain))):0).map(v=>res.quantize(v)));
   const result=writeResidue(w,res,vectors,channels.map(c=>decode[c]),vlen,chLeft,config.overrun?.(index));
   chLeft-=channels.length;
   if(result==='overrun')break;
  }
  packets.push(w.finish());
  durations.push(previous===null?0:sizes[previous]/4+N/4);
  previous=mode.blockflag;
 });
 return {headers,packets,durations};
}

// ---- Ogg ----
const CRC=(()=>{const t=new Uint32Array(256);for(let i=0;i<256;i++){let c=i<<24;for(let j=0;j<8;j++)c=c&0x80000000?(c<<1)^0x04c11db7:c<<1;t[i]=c>>>0;}return t;})();
const crc=data=>{let v=0;for(const b of data)v=((v<<8)^CRC[((v>>>24)^b)&255])>>>0;return v;};
function page(serial,sequence,flags,granule,packets){
 const lacing=[];for(const p of packets){let n=p.length;while(n>=255){lacing.push(255);n-=255;}lacing.push(n);}
 if(lacing.length>255)throw new Error('page too large');
 const body=packets.reduce((s,p)=>s+p.length,0),out=new Uint8Array(27+lacing.length+body),view=new DataView(out.buffer);
 out.set([0x4f,0x67,0x67,0x53,0,flags]);view.setBigUint64(6,BigInt.asUintN(64,granule),true);view.setUint32(14,serial,true);view.setUint32(18,sequence,true);
 out[26]=lacing.length;out.set(lacing,27);let at=27+lacing.length;for(const p of packets){out.set(p,at);at+=p.length;}
 view.setUint32(22,crc(out),true);return out;
}
/**
 * Ogg pages: the identification header alone, comment and setup together, then `perPage` audio packets per page with
 * the granule of the last packet (`granuleOffset` added; `finalGranule` overrides the last page for end trimming;
 * `omitSetup` drops the setup header).
 */
export function oggStream({headers,packets,durations},{serial=0x5eed,perPage=4,granuleOffset=0n,finalGranule=null,omitSetup=false}={}){
 const pages=[page(serial,0,2,0n,[headers[0]]),page(serial,1,0,0n,omitSetup?[headers[1]]:[headers[1],headers[2]])];
 let granule=granuleOffset,sequence=2;
 for(let i=0;i<packets.length;i+=perPage){
  const chunk=packets.slice(i,i+perPage);for(let k=i;k<i+chunk.length;k++)granule+=BigInt(durations[k]);
  const last=i+perPage>=packets.length;
  pages.push(page(serial,sequence++,last?4:0,last&&finalGranule!==null?finalGranule:granule,chunk));
 }
 const total=pages.reduce((s,p)=>s+p.length,0),out=new Uint8Array(total);let at=0;for(const p of pages){out.set(p,at);at+=p.length;}
 return out;
}
