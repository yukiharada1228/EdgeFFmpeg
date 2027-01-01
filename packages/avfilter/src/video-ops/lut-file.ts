// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_lut3d.c (skip_line, fget_next_word, NEXT_LINE, allocate_3dlut, parse_dat,
// parse_cube, parse_3dl, parse_m3d, nearest_sample_index, parse_cinespace, set_identity_matrix, parse_cinespace_1d,
// parse_cube_1d, set_identity_matrix_1d, lut3d_init and lut1d_init) and the %f/%d conversions of libavutil/avsscanf.c
// (musl-derived fffloatscan, decfloat, hexfloat, scanexp and ffintscan). See ../../NOTICE-LUT3D.
import {fma32} from '@edge-ffmpeg/swresample';
import {VideoFilterInitError} from './descriptor.js';
const f=Math.fround;
/** FLT_MAX, exactly representable in float32. */
export const FLT_MAX=f(3.4028234663852886e38);
const MAX_LEVEL=256,PRELUT_SIZE=65536,MAX_1D_LEVEL=65536,MAX_LINE_SIZE=512;
/** AVERROR values of the init failures and the ffmpeg exit status they give (the low byte of the negative code). */
const EINVAL=234,ENOMEM=244,INVALIDDATA=183,PATCHWELCOME=176;
const failure=(message:string,exitCode:number)=>new VideoFilterInitError(message,exitCode);
const invalidData=(message='Invalid data found when processing input')=>failure(message,INVALIDDATA);
/** A parsed 3D LUT: lutsize^3 entries of (r,g,b) float32 in lut3d->lut order, the input scale and the optional 1D prelut
 * of a cineSpace file. The tables are private so that steps holding a table stay cheap to log or serialise. */
export class Lut3dTable {
 readonly #lut:Float32Array;readonly #scale:readonly [number,number,number];readonly #prelut:Lut3dPrelut|null;
 constructor(readonly size:number,lut:Float32Array,scale:readonly [number,number,number],prelut:Lut3dPrelut|null){
  if(!Number.isSafeInteger(size)||size<2||size>MAX_LEVEL||lut.length!==size*size*size*3)throw new Error('Invalid 3D LUT table');
  this.#lut=lut;this.#scale=Object.freeze([...scale]) as readonly [number,number,number];this.#prelut=prelut;
 }
 get lut():Float32Array{return this.#lut;}
 get scale():readonly [number,number,number]{return this.#scale;}
 get prelut():Lut3dPrelut|null{return this.#prelut;}
 /** Payload bytes held by the table. */
 get bytes():number{return this.#lut.byteLength+(this.#prelut?3*4*PRELUT_SIZE:0);}
 toJSON(){return {size:this.size};}
}
/** Lut3DPreLut: PRELUT_SIZE entries per channel with their min, max and scale. */
export interface Lut3dPrelut {readonly size:number;readonly min:readonly number[];readonly max:readonly number[];readonly scale:readonly number[];readonly lut:readonly Float32Array[]}
/** A parsed 1D LUT: lutsize entries per channel and the input scale. */
export class Lut1dTable {
 readonly #lut:readonly Float32Array[];readonly #scale:readonly [number,number,number];
 constructor(readonly size:number,lut:readonly Float32Array[],scale:readonly [number,number,number]){
  if(!Number.isSafeInteger(size)||size<2||size>MAX_1D_LEVEL||lut.length!==3||lut.some(channel=>channel.length<size))throw new Error('Invalid 1D LUT table');
  this.#lut=Object.freeze([...lut]);this.#scale=Object.freeze([...scale]) as readonly [number,number,number];
 }
 get lut():readonly Float32Array[]{return this.#lut;}
 get scale():readonly [number,number,number]{return this.#scale;}
 get bytes():number{return 3*4*this.size;}
 toJSON(){return {size:this.size};}
}
const isSpace=(c:number)=>c===32||(c>=9&&c<=13);
/** The stdio view of a LUT file held in memory: fgets into the persistent char line[MAX_LINE_SIZE] of the parse function
 * (at most 511 bytes, through the newline, NUL-terminated; the buffer keeps older bytes past the terminator and is left
 * untouched at EOF) and fgetc. */
class LutFile {
 readonly line=new Uint8Array(MAX_LINE_SIZE);#position=0;#reads=0;
 constructor(readonly data:Uint8Array,readonly signal?:AbortSignal){}
 fgets():boolean{
  if(this.#position>=this.data.length)return false;
  if((++this.#reads&4095)===0)this.signal?.throwIfAborted();
  let count=0;
  while(count<MAX_LINE_SIZE-1&&this.#position<this.data.length){const c=this.data[this.#position++]!;this.line[count++]=c;if(c===10)break;}
  this.line[count]=0;return true;
 }
 fgetc():number{return this.#position<this.data.length?this.data[this.#position++]!:-1;}
 /** The C string at line+offset: bytes up to the first NUL (the buffer end bounds it). */
 text(offset=0):Uint8Array{let end=offset;while(end<MAX_LINE_SIZE&&this.line[end]!==0)end++;return this.line.subarray(Math.min(offset,MAX_LINE_SIZE),end);}
 /** strncmp(line + offset, literal, literal.length) == 0. */
 startsWith(literal:string,offset=0):boolean{for(let index=0;index<literal.length;index++)if(this.line[offset+index]!==literal.charCodeAt(index))return false;return true;}
 /** skip_line(line): only whitespace, or a '#' comment after it. */
 skipLine():boolean{let index=0;while(index<MAX_LINE_SIZE&&this.line[index]!==0&&isSpace(this.line[index]!))index++;return index>=MAX_LINE_SIZE||this.line[index]===0||this.line[index]===35;}
 /** NEXT_LINE(loop_cond): fgets until the condition is false; EOF is "Unexpected EOF" with AVERROR_INVALIDDATA. */
 nextLine(skip:boolean):void{do{if(!this.fgets())throw invalidData('Unexpected EOF');}while(skip&&this.skipLine());}
 /** fget_next_word(line, sizeof(line), f): the next whitespace-delimited word of at most 511 bytes, or null at EOF. */
 nextWord():Uint8Array|null{
  let c:number,length=0;const max=MAX_LINE_SIZE-1;
  while((c=this.fgetc())!==-1){if(isSpace(c))continue;this.line[length++]=c;break;}
  for(let left=max-length;left>0;left--){if((c=this.fgetc())===-1)break;if(isSpace(c))break;this.line[length++]=c;}
  this.line[length]=0;return length===0?null:this.line.subarray(0,length);
 }
}
/** Lexing cursor over a C string for the avsscanf conversions: get() is shgetc (-1 past the end), unget() is shunget. */
class Scan {position=0;constructor(readonly text:Uint8Array){}get():number{return this.position<this.text.length?this.text[this.position++]!:(this.position++,-1);}unget():void{this.position--;}}
const digit=(c:number)=>c>=48&&c<=57;
const hexValue=(c:number)=>digit(c)?c-48:(c|32)>=97&&(c|32)<=102?(c|32)-87:-1;
/** scanexp(f, 0): an optional sign and decimal digits; null when no digit follows (LLONG_MIN, a match failure with pok=0).
 * The value saturates far beyond any exponent that changes the result. */
function scanExponent(scan:Scan):bigint|null{
 let c=scan.get(),negative=false;
 if(c===43||c===45){negative=c===45;c=scan.get();}
 if(!digit(c)){scan.unget();return null;}
 let value=0n;for(;digit(c);c=scan.get())if(value<10n**18n)value=value*10n+BigInt(c-48);
 scan.unget();return negative?-value:value;
}
const pow10=(n:number)=>10n**BigInt(n);
const bits32=new Float32Array(1),int32=new Int32Array(bits32.buffer);
/** True when the positive binary64 value lies exactly halfway between float32 rounded and its neighbour on value's side. */
function isFloat32Midpoint(value:number,rounded:number):boolean{
 if(!Number.isFinite(rounded)||rounded===0)return true;
 bits32[0]=rounded;int32[0]=int32[0]!+(value>rounded?1:-1);const neighbour=bits32[0]!;
 return !Number.isFinite(neighbour)||(rounded+neighbour)/2===value;
}
/** The float32 nearest to num/den * 2^exponent2 (ties to even), with float32 subnormals and overflow to infinity. */
function roundRational(negative:boolean,num:bigint,den:bigint,exponent2:number):number{
 if(num===0n)return negative?-0:0;
 // Normalise so that 2^23 <= num/den * 2^-shift < 2^24.
 const bits=num.toString(2).length-den.toString(2).length;
 let shift=bits-24+exponent2;
 const quotient=(s:number)=>{const n=s>exponent2?num:num<<BigInt(exponent2-s),d=s>exponent2?den<<BigInt(s-exponent2):den;return {q:n/d,r:n%d,d};};
 let part=quotient(shift);
 while(part.q>=1n<<24n){shift++;part=quotient(shift);}
 while(part.q<1n<<23n){shift--;part=quotient(shift);}
 // Subnormals: the quantum never drops below 2^-149.
 if(shift< -149){shift=-149;part=quotient(shift);}
 let {q}=part;const twice=2n*part.r;
 if(twice>part.d||(twice===part.d&&(q&1n)===1n))q++;
 const value=Number(q)*2**shift;
 if(value>FLT_MAX)return negative?-Infinity:Infinity;
 const result=f(value);return negative?-result:result;
}
/** fffloatscan(f, SIZE_def, 0) then the (float) store: the longest float prefix after whitespace (inf/infinity, nan with an
 * optional (n-char-sequence), 0x hex floats, decimal floats) correctly rounded to binary32 as musl's decfloat/hexfloat with
 * bits = 24 give it. null is a match failure (no digits, an exponent marker without digits, a partial inf/nan). */
function scanFloat(scan:Scan):number|null{
 let c:number,sign=1;
 while(isSpace(c=scan.get()));
 if(c===43||c===45){sign=c===45?-1:1;c=scan.get();}
 let i=0;for(;i<8&&(c|32)==='infinity'.charCodeAt(i);i++)if(i<7)c=scan.get();
 if(i===3||i===8){if(i!==8)scan.unget();return sign*Infinity;}
 if(!i)for(i=0;i<3&&(c|32)==='nan'.charCodeAt(i);i++)if(i<2)c=scan.get();
 if(i===3){
  if(scan.get()!==40){scan.unget();return NaN;}
  for(;;){c=scan.get();if(digit(c)||(c>=65&&c<=90)||(c>=97&&c<=122)||c===95)continue;if(c===41)return NaN;return null;}
 }
 if(i)return null;
 const negative=sign<0;
 if(c===48){c=scan.get();if((c|32)===120)return scanHexFloat(scan,negative);scan.unget();c=48;}
 // decfloat: leading zeros, the radix point, significant digits (the first 1125 kept exactly, the rest as a sticky digit).
 let gotDigit=false,gotRadix=false,lrp=0,dc=0,digits='',sticky=false;
 for(;c===48;c=scan.get())gotDigit=true;
 if(c===46){gotRadix=true;for(c=scan.get();c===48;c=scan.get()){gotDigit=true;lrp--;}}
 for(;digit(c)||c===46;c=scan.get()){
  if(c===46){if(gotRadix)break;gotRadix=true;lrp=dc;}
  else{dc++;gotDigit=true;if(digits.length<1125)digits+=String.fromCharCode(c);else if(c!==48)sticky=true;}
 }
 if(!gotRadix)lrp=dc;
 let exponent=0n;
 if(gotDigit&&(c|32)===101){const e10=scanExponent(scan);if(e10===null)return null;exponent=e10;}
 else if(c>=0)scan.unget();
 if(!gotDigit)return null;
 if(!/[1-9]/.test(digits)&&!sticky)return negative?-0:0;
 const point=BigInt(lrp)+exponent;
 // The first counted digit is nonzero: the value lies in [10^(point-1), 10^point).
 if(point>74n)return negative?-Infinity:Infinity;
 if(point< -255n)return negative?-0:0;
 const significand=digits+(sticky?'1':''),scale=Number(point)-significand.length;
 // Fast path: an exact significand and power of ten give a correctly rounded binary64 quotient, whose float32 rounding is
 // single unless it lands exactly on a float32 midpoint.
 if(significand.length<=15&&scale>=-22&&scale<=22){
  const value=scale>=0?Number(significand)*10**scale:Number(significand)/10**-scale,rounded=f(value);
  if(rounded===value||!isFloat32Midpoint(value,rounded))return negative?-rounded:rounded;
 }
 const mantissa=BigInt(significand);
 return scale>=0?roundRational(negative,mantissa*pow10(scale),1n,0):roundRational(negative,mantissa,pow10(-scale),0);
}
/** hexfloat(f, 24, -149, sign, 0) after "0x": hex digits with an optional radix point and a binary p exponent. */
function scanHexFloat(scan:Scan,negative:boolean):number|null{
 let c=scan.get(),gotDigit=false,gotRadix=false,rp=0,dc=0,mantissa=0n,sticky=false;
 for(;c===48;c=scan.get())gotDigit=true;
 if(c===46){gotRadix=true;c=scan.get();for(rp=0;c===48;c=scan.get(),rp--)gotDigit=true;}
 for(;hexValue(c)>=0||c===46;c=scan.get()){
  if(c===46){if(gotRadix)break;rp=dc;gotRadix=true;}
  else{gotDigit=true;const d=hexValue(c);if(dc<30)mantissa=mantissa*16n+BigInt(d);else if(d)sticky=true;dc++;}
 }
 if(!gotDigit)return null;
 if(!gotRadix)rp=dc;
 let exponent=0n;
 if((c|32)===112){const e2=scanExponent(scan);if(e2===null)return null;exponent=e2;}
 else scan.unget();
 if(mantissa===0n&&!sticky)return negative?-0:0;
 const kept=Math.min(dc,30);let e2=exponent+BigInt(4*rp-4*kept);
 if(sticky){mantissa=mantissa*2n+1n;e2-=1n;}
 if(e2>200n)return negative?-Infinity:Infinity;
 if(e2< -400n)return negative?-0:0;
 const shift=Number(e2);return shift>=0?roundRational(negative,mantissa<<BigInt(shift),1n,0):roundRational(negative,mantissa,1n<<BigInt(-shift),0);
}
/** ffintscan(f, 10, 0, ULLONG_MAX) stored as int: whitespace, sign, decimal digits (saturating at 2^64-1, where the sign is
 * dropped), the two's complement negation, then the 32-bit truncation of store_int. */
function scanInt(scan:Scan):number|null{
 let c:number,negative=false;
 while(isSpace(c=scan.get()));
 if(c===43||c===45){negative=c===45;c=scan.get();}
 if(!digit(c)){scan.unget();return null;}
 let value=0n;const limit=(1n<<64n)-1n;let overflow=false;
 for(;digit(c);c=scan.get()){if(!overflow){value=value*10n+BigInt(c-48);if(value>limit)overflow=true;}}
 scan.unget();
 if(overflow){value=limit;negative=false;}
 return Number(BigInt.asIntN(32,negative?-value:value));
}
/** av_sscanf(text, "%f %f ..." or "%d %d %d"): the number of conversions stored before the first failure (-1 when the
 * input ends before the first one), and their values. */
export function avScan(text:Uint8Array,conversion:'f'|'d',count:number):{readonly matches:number;readonly values:readonly number[]}{
 const scan=new Scan(text),values:number[]=[];
 for(let index=0;index<count;index++){
  // The whitespace directive of the format, then the conversion's own skip; input_fail when nothing is left.
  let c:number;while(isSpace(c=scan.get()));scan.unget();
  if(c<0)return {matches:values.length?values.length:-1,values};
  const value=conversion==='f'?scanFloat(scan):scanInt(scan);
  if(value===null)return {matches:values.length,values};
  values.push(value);
 }
 return {matches:values.length,values};
}
/** strtol(text, NULL, 0) of the darwin libc narrowed to int: whitespace, sign, 0x hex, leading-0 octal or decimal,
 * saturated to the LP64 long range, then truncated to 32 bits by the int assignment. */
export function strtolBase0(text:Uint8Array):number{
 let index=0;const at=(i:number)=>i<text.length?text[i]!:-1;
 while(isSpace(at(index)))index++;
 let negative=false;if(at(index)===43||at(index)===45){negative=at(index)===45;index++;}
 let base=10;
 if(at(index)===48&&(at(index+1)|32)===120&&hexValue(at(index+2))>=0){base=16;index+=2;}
 else if(at(index)===48)base=8;
 let value=0n,any=false;
 for(;;index++){const c=at(index),d=base===16?hexValue(c):digit(c)?c-48:-1;if(d<0||d>=base)break;any=true;if(value<=(1n<<64n))value=value*BigInt(base)+BigInt(d);}
 if(!any)return 0;
 const signed=negative?-value:value,clamped=signed>(1n<<63n)-1n?(1n<<63n)-1n:signed< -(1n<<63n)?-(1n<<63n):signed;
 return Number(BigInt.asIntN(32,clamped));
}
const scanFloats=(text:Uint8Array,count:number)=>avScan(text,'f',count);
/** av_clipf(a, amin, amax) = FFMIN(FFMAX(a, amin), amax): NaN yields amin. */
const clipf=(a:number,min:number,max:number)=>{const low=a>min?a:min;return low>max?max:low;};
/** lerpf(v0, v1, f) = v0 + (v1 - v0) * f, contracted to fmadd by the reference build. */
export const lerpf=(v0:number,v1:number,amount:number)=>fma32(f(v1-v0),amount,v0);
/** sanitizef(): NaN -> 0, -inf -> -FLT_MAX, +inf -> FLT_MAX. */
export const sanitizef=(value:number)=>Number.isNaN(value)?0:value===Infinity?FLT_MAX:value===-Infinity?-FLT_MAX:value;
/** 1. / (max - min) clipped to [0, 1]: the float difference, the division rounded once to float32. */
const inverseRange=(max:number,min:number)=>clipf(f(1/f(max-min)),0,1);
/** allocate_3dlut(): the size check ("Too large or invalid 3D LUT size", EINVAL). Entries are collected in file order and
 * placed at complete(); the capacity is bounded by the entries the file can hold (each takes a line of at least five bytes),
 * so a declared size past the file's content allocates no more than the file could fill before NEXT_LINE fails. */
function allocate3d(size:number,data:Uint8Array):{readonly lut:Float32Array;readonly capacity:number;count:number}{
 if(size<2||size>MAX_LEVEL)throw failure('Too large or invalid 3D LUT size',EINVAL);
 const capacity=Math.min(size*size*size,Math.floor(data.length/2)+1);
 return {lut:new Float32Array(3*capacity),capacity,count:0};
}
/** Appends the next entry in file order. */
const store=(table:{readonly lut:Float32Array;readonly capacity:number;count:number},r:number,g:number,b:number)=>{const index=table.count++;if(index>=table.capacity)throw new Error('3D LUT entry past the file capacity');table.lut[3*index]=r;table.lut[3*index+1]=g;table.lut[3*index+2]=b;};
/** The filled table in lut3d->lut order: file order n = k*size2 + j*size + i (i fastest) is lut[k*size2 + j*size + i], or
 * lut[i*size2 + j*size + k] for the cube and cineSpace layouts (transposed). */
function complete(table:{readonly lut:Float32Array;readonly capacity:number;count:number},size:number,transposed:boolean):Float32Array{
 if(table.count!==size*size*size)throw new Error('Incomplete 3D LUT table');
 if(!transposed)return table.lut;
 const lut=new Float32Array(table.lut.length),size2=size*size;
 for(let k=0,n=0;k<size;k++)for(let j=0;j<size;j++)for(let i=0;i<size;i++,n++){const target=3*(i*size2+j*size+k);lut[target]=table.lut[3*n]!;lut[target+1]=table.lut[3*n+1]!;lut[target+2]=table.lut[3*n+2]!;}
 return lut;
}
interface Parsed3d {size:number;lut:Float32Array|null;scale:[number,number,number];prelut:Lut3dPrelut|null}
/** parse_dat(): an optional 3DLUTSIZE line, then one "r g b" line per entry, r fastest. */
function parseDat(file:LutFile,result:Parsed3d):void{
 let size=33;result.size=size;
 file.nextLine(true);
 if(file.startsWith('3DLUTSIZE ')){size=strtolBase0(file.text(10));file.nextLine(true);}
 const table=allocate3d(size,file.data);result.size=size;
 for(let k=0;k<size;k++)for(let j=0;j<size;j++)for(let i=0;i<size;i++){
  if(k!==0||j!==0||i!==0)file.nextLine(true);
  const {matches,values}=scanFloats(file.text(),3);if(matches!==3)throw invalidData();
  store(table,values[0]!,values[1]!,values[2]!);
 }
 result.lut=complete(table,size,false);
}
/** parse_cube() (Iridas): lines before LUT_3D_SIZE are skipped; inside the table DOMAIN_MIN/DOMAIN_MAX and TITLE lines
 * are read between entries, blank and comment lines skipped; entries are stored with the blue index fastest-varying in
 * memory (lut[i*size2 + j*size + k], r fastest in the file). */
function parseCube(file:LutFile,result:Parsed3d):void{
 const min=[0,0,0],max=[1,1,1];
 while(file.fgets()){
  if(!file.startsWith('LUT_3D_SIZE'))continue;
  const size=strtolBase0(file.text(12)),table=allocate3d(size,file.data);result.size=size;
  for(let k=0;k<size;k++)for(let j=0;j<size;j++)for(let i=0;i<size;i++){
   for(;;){
    file.nextLine(false);
    if(file.startsWith('DOMAIN_')){
     const values=file.startsWith('MIN ',7)?min:file.startsWith('MAX ',7)?max:null;if(!values)throw invalidData();
     const scanned=scanFloats(file.text(11),3);if(scanned.matches!==3)throw invalidData();
     values[0]=scanned.values[0]!;values[1]=scanned.values[1]!;values[2]=scanned.values[2]!;continue;
    }
    if(file.startsWith('TITLE'))continue;
    if(!file.skipLine())break;
   }
   const {matches,values}=scanFloats(file.text(),3);if(matches!==3)throw invalidData();
   store(table,values[0]!,values[1]!,values[2]!);
  }
  result.lut=complete(table,size,true);
  break;
 }
 result.scale=[inverseRange(max[0]!,min[0]!),inverseRange(max[1]!,min[1]!),inverseRange(max[2]!,min[2]!)];
}
/** parse_3dl(): a 17-point table of integers scaled by 1/4096, after a first non-blank line. */
function parse3dl(file:LutFile,result:Parsed3d):void{
 const size=17;result.size=size;const table=allocate3d(size,file.data);
 file.nextLine(true);
 for(let k=0;k<size;k++)for(let j=0;j<size;j++)for(let i=0;i<size;i++){
  file.nextLine(true);
  const {matches,values}=avScan(file.text(),'d',3);if(matches!==3)throw invalidData();
  store(table,f(f(values[0]!)/4096),f(f(values[1]!)/4096),f(f(values[2]!)/4096));
 }
 result.lut=complete(table,size,false);
}
/** parse_m3d() (Pandora): in/out counts and the values channel order before the table; entries scaled by 1/(out-1). */
function parseM3d(file:LutFile,result:Parsed3d):void{
 let input=-1,output=-1;const map=[0,1,2];
 while(file.fgets()){
  if(file.startsWith('in'))input=strtolBase0(file.text(2));
  else if(file.startsWith('out'))output=strtolBase0(file.text(3));
  else if(file.startsWith('values')){
   const line=file.line;let p=6;
   for(let id=0;id<3;id++){
    while(p<MAX_LINE_SIZE&&isSpace(line[p]!))p++;
    const c=line[p];if(c===114)map[id]=0;else if(c===103)map[id]=1;else if(c===98)map[id]=2;
    while(p<MAX_LINE_SIZE&&line[p]!==0&&!isSpace(line[p]!))p++;
   }
   break;
  }
 }
 if(input===-1||output===-1)throw invalidData('in and out must be defined');
 if(input<2||output<2||input>MAX_LEVEL*MAX_LEVEL*MAX_LEVEL||output>MAX_LEVEL*MAX_LEVEL*MAX_LEVEL)throw invalidData(`invalid in (${input}) or out (${output})`);
 let size=1;while(size*size*size<input)size++;result.size=size;
 const table=allocate3d(size,file.data),scale=f(1/(output-1));
 for(let k=0;k<size;k++)for(let j=0;j<size;j++)for(let i=0;i<size;i++){
  file.nextLine(false);
  const {matches,values}=scanFloats(file.text(),3);if(matches!==3)throw invalidData();
  store(table,f(values[map[0]!]!*scale),f(values[map[1]!]!*scale),f(values[map[2]!]!*scale));
 }
 result.lut=complete(table,size,false);
}
/** nearest_sample_index(): binary search of the last sample at or below x (clamped to the ends). */
function nearestSampleIndex(data:Float32Array,x:number,low:number,high:number):number{
 if(x<data[low]!)return low;
 if(x>data[high]!)return high;
 for(;;){
  if(!(x>=data[low]!&&x<=data[high]!&&high-low>0))throw new Error('nearest_sample_index assertion');
  if(high-low===1)return low;
  const mid=Math.trunc((low+high)/2);
  if(x<data[mid]!)high=mid;else low=mid;
 }
}
/** NEXT_FLOAT_OR_GOTO: the next word as one %f conversion; a missing or unparsable word is AVERROR_INVALIDDATA. */
const nextFloat=(file:LutFile):number=>{const word=file.nextWord();if(!word)throw invalidData();const {matches,values}=scanFloats(word,1);if(matches!==1)throw invalidData();return values[0]!;};
/** parse_cinespace(): the CSPLUTV100 and 3D headers, optional metadata blocks, per-channel preluts (two points: an input
 * and output range; more: sampled curves resampled into a PRELUT_SIZE table), the cube size and r-fastest entries scaled by
 * the output range. */
function parseCinespace(file:LutFile,result:Parsed3d):void{
 const inMin=[0,0,0],inMax=[1,1,1],outMin=[0,0,0],outMax=[1,1,1],prelutSizes=[0,0,0];
 const inPrelut:(Float32Array|null)[]=[null,null,null],outPrelut:(Float32Array|null)[]=[null,null,null];
 let insideMetadata=false,prelut=false;
 file.nextLine(true);
 if(!file.startsWith('CSPLUTV100'))throw failure('Not cineSpace LUT format',EINVAL);
 file.nextLine(true);
 if(!file.startsWith('3D'))throw failure('Not 3D LUT format',EINVAL);
 for(;;){
  file.nextLine(true);
  if(file.startsWith('BEGIN METADATA')){insideMetadata=true;continue;}
  if(file.startsWith('END METADATA')){insideMetadata=false;continue;}
  if(insideMetadata)continue;
  for(let i=0;i<3;i++){
   const points=strtolBase0(file.text());
   if(points>2){
    if(points>PRELUT_SIZE)throw invalidData('Prelut size too large.');
    if(inPrelut[i]||outPrelut[i])throw invalidData('Invalid file has multiple preluts.');
    const inputs=new Float32Array(points),outputs=new Float32Array(points);inPrelut[i]=inputs;outPrelut[i]=outputs;
    prelutSizes[i]=points;inMin[i]=FLT_MAX;inMax[i]=-FLT_MAX;outMin[i]=FLT_MAX;outMax[i]=-FLT_MAX;
    let last=0;
    for(let j=0;j<points;j++){
     const v=nextFloat(file);
     inMin[i]=inMin[i]!>v?v:inMin[i]!;inMax[i]=inMax[i]!>v?inMax[i]!:v;inputs[j]=v;
     // AVERROR(ENOMEM) in native, with the log line below.
     if(j>0&&v<last)throw failure('Invalid file, non increasing prelut.',ENOMEM);
     last=v;
    }
    for(let j=0;j<points;j++){const v=nextFloat(file);outMin[i]=outMin[i]!>v?v:outMin[i]!;outMax[i]=outMax[i]!>v?outMax[i]!:v;outputs[j]=v;}
   }else if(points===2){
    file.nextLine(true);
    let scanned=scanFloats(file.text(),2);if(scanned.matches!==2)throw invalidData();inMin[i]=scanned.values[0]!;inMax[i]=scanned.values[1]!;
    file.nextLine(true);
    scanned=scanFloats(file.text(),2);if(scanned.matches!==2)throw invalidData();outMin[i]=scanned.values[0]!;outMax[i]=scanned.values[1]!;
   }else throw failure('Unsupported number of pre-lut points.',PATCHWELCOME);
   file.nextLine(true);
  }
  const sizes=avScan(file.text(),'d',3);
  if(sizes.matches!==3)throw failure('Invalid argument',EINVAL);
  const [sizeR,sizeG,sizeB]=sizes.values as [number,number,number];
  if(sizeR!==sizeG||sizeR!==sizeB)throw failure(`Unsupported size combination: ${sizeR}x${sizeG}x${sizeB}.`,PATCHWELCOME);
  const size=sizeR;
  if(prelutSizes[0]&&prelutSizes[1]&&prelutSizes[2])prelut=true;
  const table=allocate3d(size,file.data);result.size=size;
  const rangeR=f(outMax[0]!-outMin[0]!),rangeG=f(outMax[1]!-outMin[1]!),rangeB=f(outMax[2]!-outMin[2]!);
  for(let k=0;k<size;k++)for(let j=0;j<size;j++)for(let i=0;i<size;i++){
   file.nextLine(true);
   const {matches,values}=scanFloats(file.text(),3);if(matches!==3)throw invalidData();
   store(table,f(values[0]!*rangeR),f(values[1]!*rangeG),f(values[2]!*rangeB));
  }
  result.lut=complete(table,size,true);
  break;
 }
 if(prelut){
  const lut=[new Float32Array(PRELUT_SIZE),new Float32Array(PRELUT_SIZE),new Float32Array(PRELUT_SIZE)],scale=[0,0,0];
  for(let c=0;c<3;c++){
   scale[c]=f(f(1/f(inMax[c]!-inMin[c]!))*(PRELUT_SIZE-1));
   const inputs=inPrelut[c]!,outputs=outPrelut[c]!;
   for(let i=0;i<PRELUT_SIZE;i++){
    let mix=f(i/(PRELUT_SIZE-1));const x=lerpf(inMin[c]!,inMax[c]!,mix);
    const index=nearestSampleIndex(inputs,x,0,prelutSizes[c]!-1);
    if(!(index+1<prelutSizes[c]!))throw new Error('parse_cinespace prelut index assertion');
    const a=outputs[index]!,b=outputs[index+1]!;mix=f(x-inputs[index]!);
    lut[c]![i]=sanitizef(lerpf(a,b,mix));
   }
  }
  result.prelut=Object.freeze({size:PRELUT_SIZE,min:Object.freeze([...inMin]),max:Object.freeze([...inMax]),scale:Object.freeze(scale),lut:Object.freeze(lut)});
  result.scale=[1,1,1];
 }else result.scale=[inverseRange(inMax[0]!,inMin[0]!),inverseRange(inMax[1]!,inMin[1]!),inverseRange(inMax[2]!,inMin[2]!)];
}
/** set_identity_matrix(ctx, size): lut[k*size2 + j*size + i] = (k, j, i) / (size - 1). */
export function identityLut3d(size:number):Lut3dTable{
 const lut=new Float32Array(size*size*size*3),c=f(1/(size-1));
 for(let k=0;k<size;k++)for(let j=0;j<size;j++)for(let i=0;i<size;i++){const index=3*(k*size*size+j*size+i);lut[index]=f(k*c);lut[index+1]=f(j*c);lut[index+2]=f(i*c);}
 return new Lut3dTable(size,lut,[1,1,1],null);
}
/** The file extension after the last '.', or null (strrchr). */
const extension=(path:string)=>{const dot=path.lastIndexOf('.');return dot<0?null:path.slice(dot+1);};
/** av_strcasecmp: ASCII case folding only. */
const sameAscii=(a:string,b:string)=>a.replace(/[A-Z]/g,c=>c.toLowerCase())===b;
/** lut3d_init() after the file opened: the extension picks the parser; "3D LUT is empty" when no table was read. */
export function parseLut3dFile(path:string,data:Uint8Array,signal?:AbortSignal):Lut3dTable{
 const ext=extension(path);
 if(ext===null)throw invalidData('Unable to guess the format from the extension');
 const result:Parsed3d={size:0,lut:null,scale:[1,1,1],prelut:null},file=new LutFile(data,signal);
 if(sameAscii(ext,'dat'))parseDat(file,result);
 else if(sameAscii(ext,'3dl'))parse3dl(file,result);
 else if(sameAscii(ext,'cube'))parseCube(file,result);
 else if(sameAscii(ext,'m3d'))parseM3d(file,result);
 else if(sameAscii(ext,'csp'))parseCinespace(file,result);
 else throw failure(`Unrecognized '.${ext}' file type`,EINVAL);
 if(!result.size||!result.lut)throw invalidData('3D LUT is empty');
 return new Lut3dTable(result.size,result.lut,result.scale,result.prelut);
}
interface Parsed1d {size:number;lut:Float32Array[];scale:[number,number,number]}
/** parse_cinespace_1d(): two-point preluts only, then lutsize entries scaled by the output range. */
function parseCinespace1d(file:LutFile,result:Parsed1d):void{
 const inMin=[0,0,0],inMax=[1,1,1],outMin=[0,0,0],outMax=[1,1,1];let insideMetadata=false;
 file.nextLine(true);
 if(!file.startsWith('CSPLUTV100'))throw failure('Not cineSpace LUT format',EINVAL);
 file.nextLine(true);
 if(!file.startsWith('1D'))throw failure('Not 1D LUT format',EINVAL);
 for(;;){
  file.nextLine(true);
  if(file.startsWith('BEGIN METADATA')){insideMetadata=true;continue;}
  if(file.startsWith('END METADATA')){insideMetadata=false;continue;}
  if(insideMetadata)continue;
  for(let i=0;i<3;i++){
   if(strtolBase0(file.text())!==2)throw failure('Unsupported number of pre-lut points.',PATCHWELCOME);
   file.nextLine(true);
   let scanned=scanFloats(file.text(),2);if(scanned.matches!==2)throw invalidData();inMin[i]=scanned.values[0]!;inMax[i]=scanned.values[1]!;
   file.nextLine(true);
   scanned=scanFloats(file.text(),2);if(scanned.matches!==2)throw invalidData();outMin[i]=scanned.values[0]!;outMax[i]=scanned.values[1]!;
   file.nextLine(true);
  }
  const size=strtolBase0(file.text());
  if(size<2||size>MAX_1D_LEVEL)throw failure('Too large or invalid 1D LUT size',EINVAL);
  result.size=size;allocate1d(result,size,file.data);
  const rangeR=f(outMax[0]!-outMin[0]!),rangeG=f(outMax[1]!-outMin[1]!),rangeB=f(outMax[2]!-outMin[2]!);
  for(let i=0;i<size;i++){
   file.nextLine(true);
   const {matches,values}=scanFloats(file.text(),3);if(matches!==3)throw invalidData();
   result.lut[0]![i]=f(values[0]!*rangeR);result.lut[1]![i]=f(values[1]!*rangeG);result.lut[2]![i]=f(values[2]!*rangeB);
  }
  break;
 }
 result.scale=[inverseRange(inMax[0]!,inMin[0]!),inverseRange(inMax[1]!,inMin[1]!),inverseRange(inMax[2]!,inMin[2]!)];
}
/** The 1D tables, bounded like allocate3d by the entries the file can hold (LUT1DContext holds MAX_1D_LEVEL in place). */
function allocate1d(result:Parsed1d,size:number,data:Uint8Array):void{const capacity=Math.min(size,Math.floor(data.length/2)+1);result.lut=[new Float32Array(capacity),new Float32Array(capacity),new Float32Array(capacity)];}
/** parse_cube_1d(): LUT_1D_SIZE, then entries with DOMAIN_MIN/DOMAIN_MAX, LUT_1D_INPUT_RANGE and TITLE lines between them. */
function parseCube1d(file:LutFile,result:Parsed1d):void{
 const min=[0,0,0],max=[1,1,1];
 while(file.fgets()){
  if(!file.startsWith('LUT_1D_SIZE'))continue;
  const size=strtolBase0(file.text(12));
  if(size<2||size>MAX_1D_LEVEL)throw failure('Too large or invalid 1D LUT size',EINVAL);
  result.size=size;allocate1d(result,size,file.data);
  for(let i=0;i<size;i++){
   for(;;){
    file.nextLine(false);
    if(file.startsWith('DOMAIN_')){
     const values=file.startsWith('MIN ',7)?min:file.startsWith('MAX ',7)?max:null;if(!values)throw invalidData();
     const scanned=scanFloats(file.text(11),3);if(scanned.matches!==3)throw invalidData();
     values[0]=scanned.values[0]!;values[1]=scanned.values[1]!;values[2]=scanned.values[2]!;continue;
    }
    if(file.startsWith('LUT_1D_INPUT_RANGE ')){
     const scanned=scanFloats(file.text(19),2);if(scanned.matches!==2)throw invalidData();
     min[0]=scanned.values[0]!;max[0]=scanned.values[1]!;min[1]=min[2]=min[0]!;max[1]=max[2]=max[0]!;continue;
    }
    if(file.startsWith('TITLE'))continue;
    if(!file.skipLine())break;
   }
   const {matches,values}=scanFloats(file.text(),3);if(matches!==3)throw invalidData();
   if(i>=result.lut[0]!.length)throw new Error('1D LUT entry past the file capacity');
   result.lut[0]![i]=values[0]!;result.lut[1]![i]=values[1]!;result.lut[2]![i]=values[2]!;
  }
  break;
 }
 result.scale=[inverseRange(max[0]!,min[0]!),inverseRange(max[1]!,min[1]!),inverseRange(max[2]!,min[2]!)];
}
/** set_identity_matrix_1d(lut1d, size). */
export function identityLut1d(size:number):Lut1dTable{
 const c=f(1/(size-1)),lut=[new Float32Array(size),new Float32Array(size),new Float32Array(size)];
 for(let i=0;i<size;i++){const v=f(i*c);lut[0]![i]=v;lut[1]![i]=v;lut[2]![i]=v;}
 return new Lut1dTable(size,lut,[1,1,1]);
}
/** lut1d_init() after the file opened: .cube/.1dlut or .csp; "1D LUT is empty" when no table was read. */
export function parseLut1dFile(path:string,data:Uint8Array,signal?:AbortSignal):Lut1dTable{
 const ext=extension(path);
 if(ext===null)throw invalidData('Unable to guess the format from the extension');
 const result:Parsed1d={size:0,lut:[],scale:[1,1,1]},file=new LutFile(data,signal);
 if(sameAscii(ext,'cube')||sameAscii(ext,'1dlut'))parseCube1d(file,result);
 else if(sameAscii(ext,'csp'))parseCinespace1d(file,result);
 else throw failure(`Unrecognized '.${ext}' file type`,EINVAL);
 if(!result.size)throw invalidData('1D LUT is empty');
 if(result.lut[0]!.length!==result.size)throw new Error('Incomplete 1D LUT table');
 return new Lut1dTable(result.size,result.lut,result.scale);
}
