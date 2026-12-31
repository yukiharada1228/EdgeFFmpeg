// Deterministic Netpbm (P2/P3/P5/P6/P7, pgmyuv) fixtures for unit and differential tests.
const encoder=new TextEncoder();
/** xorshift32 byte source; every fixture is reproducible from its seed. */
export function bytes(length:number,seed:number,limit=256):Uint8Array{let x=seed>>>0||1;const out=new Uint8Array(length);for(let i=0;i<length;i++){x^=x<<13;x>>>=0;x^=x>>>17;x^=x<<5;x>>>=0;out[i]=x%limit;}return out;}
function samples(count:number,seed:number,maxval:number):number[]{let x=seed>>>0||1;const out:number[]=[];for(let i=0;i<count;i++){x^=x<<13;x>>>=0;x^=x>>>17;x^=x<<5;x>>>=0;out.push(x%(maxval+1));}return out;}
export const concat=(...parts:Uint8Array[])=>{const out=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;};
const text=(value:string)=>encoder.encode(value);
/** Binary raster of samples at maxval (one byte below 256, big-endian pairs otherwise). */
function raster(values:readonly number[],maxval:number):Uint8Array{if(maxval<256)return Uint8Array.from(values);const out=new Uint8Array(values.length*2);values.forEach((value,i)=>{out[2*i]=value>>8;out[2*i+1]=value&255;});return out;}
/** P5 (gray) or P6 (rgb) binary image. */
export function binaryPnm(type:5|6,width:number,height:number,maxval:number,seed:number,header?:string):Uint8Array{
 const values=samples(width*height*(type===6?3:1),seed,maxval);
 return concat(text(header??`P${type}\n${width} ${height}\n${maxval}\n`),raster(values,maxval));
}
/** P2/P3 ASCII image with a comment, uneven whitespace and line breaks. */
export function asciiPnm(type:2|3,width:number,height:number,maxval:number,seed:number):Uint8Array{
 const values=samples(width*height*(type===3?3:1),seed,maxval);
 let body='';values.forEach((value,i)=>{body+=String(value)+(i%7===6?'\n':i%3===0?'  ':' ');});
 return text(`P${type}\n# ascii fixture\n${width} ${height}\n${maxval}\n${body}\n`);
}
/** P7 with the given depth, maxval and tuple keyword (TUPLTYPE or the legacy TUPLETYPE). */
export function pam(width:number,height:number,depth:number,maxval:number,seed:number,tuple='GRAYSCALE',keyword='TUPLTYPE'):Uint8Array{
 const values=maxval===1?samples(width*height,seed,1):samples(width*height*depth,seed,maxval);
 return concat(text(`P7\nWIDTH ${width}\nHEIGHT ${height}\n# comment\nDEPTH ${depth}\nMAXVAL ${maxval}\n${keyword} ${tuple}\nENDHDR\n`),raster(values,maxval));
}
/** pgmyuv: P5 whose height stacks the luma plane over interleaved half-width U/V rows. */
export function pgmyuv(width:number,height:number,maxval:number,seed:number):Uint8Array{
 const values=samples(width*height*3/2,seed,maxval);
 return concat(text(`P5\n${width} ${height*3/2}\n${maxval}\n`),raster(values,maxval));
}
export interface NetpbmFixture {readonly name:string;readonly codec:'pgm'|'ppm'|'pgmyuv'|'pam';readonly data:Uint8Array}
/** The decoder matrix: every decoded pixel format and every maxval scaling branch of pnmdec.c. */
export function decoderFixtures():NetpbmFixture[]{
 const f=(name:string,codec:NetpbmFixture['codec'],...frames:Uint8Array[]):NetpbmFixture=>({name,codec,data:concat(...frames)});
 return [
  f('p5-255','pgm',binaryPnm(5,7,5,255,1),binaryPnm(5,7,5,255,2)),
  f('p5-100','pgm',binaryPnm(5,6,4,100,3)),
  f('p5-1','pgm',binaryPnm(5,9,3,1,4)),
  f('p5-300','pgm',binaryPnm(5,5,4,300,5)),
  f('p5-1000','pgm',binaryPnm(5,8,3,1000,6),binaryPnm(5,8,3,1000,7)),
  f('p5-65535','pgm',binaryPnm(5,6,5,65535,8)),
  f('p6-255','ppm',binaryPnm(6,7,5,255,9),binaryPnm(6,7,5,255,10),binaryPnm(6,7,5,255,11)),
  f('p6-7','ppm',binaryPnm(6,6,4,7,12)),
  f('p6-4095','ppm',binaryPnm(6,5,3,4095,13)),
  f('p6-65535','ppm',binaryPnm(6,4,4,65535,14)),
  f('p2-255','pgm',asciiPnm(2,7,5,255,15),asciiPnm(2,7,5,255,16)),
  f('p2-15','pgm',asciiPnm(2,6,3,15,17)),
  f('p2-1000','pgm',asciiPnm(2,5,4,1000,18)),
  f('p2-65535','pgm',asciiPnm(2,4,3,65535,19)),
  f('p3-255','ppm',asciiPnm(3,5,4,255,20),asciiPnm(3,5,4,255,21)),
  f('p3-3','ppm',asciiPnm(3,4,4,3,22)),
  f('p3-65535','ppm',asciiPnm(3,3,3,65535,23)),
  f('p7-mono','pam',pam(11,4,1,1,24,'BLACKANDWHITE'),pam(11,4,1,1,25,'BLACKANDWHITE')),
  f('p7-gray-255','pam',pam(7,5,1,255,26)),
  f('p7-gray-100','pam',pam(6,4,1,100,27)),
  f('p7-gray-65535','pam',pam(5,3,1,65535,28)),
  f('p7-gray-300','pam',pam(5,3,1,300,29)),
  f('p7-ya-255','pam',pam(6,4,2,255,30,'GRAYSCALE_ALPHA')),
  f('p7-ya-50','pam',pam(6,4,2,50,31,'GRAYSCALE_ALPHA')),
  f('p7-ya-65535','pam',pam(4,3,2,65535,32,'GRAYSCALE_ALPHA')),
  f('p7-ya-1000','pam',pam(4,3,2,1000,33,'GRAYSCALE_ALPHA')),
  f('p7-rgb-255','pam',pam(5,4,3,255,34,'RGB'),pam(5,4,3,255,35,'RGB','TUPLETYPE')),
  f('p7-rgb-7','pam',pam(5,4,3,7,36,'RGB')),
  f('p7-rgb-65535','pam',pam(3,3,3,65535,37,'RGB')),
  f('p7-rgb-2000','pam',pam(3,3,3,2000,38,'RGB')),
  f('p7-rgba-255','pam',pam(4,4,4,255,39,'RGB_ALPHA')),
  f('p7-rgba-100','pam',pam(4,4,4,100,40,'RGB_ALPHA')),
  f('p7-rgba-65535','pam',pam(3,2,4,65535,41,'RGB_ALPHA')),
  f('p7-rgba-1000','pam',pam(3,2,4,1000,42,'RGB_ALPHA')),
  f('pgmyuv-255','pgmyuv',pgmyuv(8,6,255,43),pgmyuv(8,6,255,44)),
  f('pgmyuv-300','pgmyuv',pgmyuv(6,4,300,45)),
  f('pgmyuv-1000','pgmyuv',pgmyuv(6,4,1000,46)),
  f('pgmyuv-65535','pgmyuv',pgmyuv(4,4,65535,47)),
  f('pgmyuv-5000','pgmyuv',pgmyuv(4,4,5000,48)),
  f('pgmyuv-ascii','pgmyuv',asciiPnm(2,6,6,255,49)),
 ];
}
