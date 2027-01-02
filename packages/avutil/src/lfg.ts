/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Scoped pinned FFmpeg 9.0.2 libavutil/lfg.{c,h} and md5.c adaptation: av_lfg_init (MD5-chained seeding of
 * state[8..63], the 16-byte scratch buffer carried from one round to the next) and av_lfg_get. Shared by the AC-3
 * decoder dither (avcodec) and the noise filter tables (avfilter). See ../NOTICE and ../LICENSES/LGPL-2.1-or-later.txt.
 */
const S=[7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
const T=[0xd76aa478,0xe8c7b756,0x242070db,0xc1bdceee,0xf57c0faf,0x4787c62a,0xa8304613,0xfd469501,0x698098d8,0x8b44f7af,0xffff5bb1,0x895cd7be,0x6b901122,0xfd987193,0xa679438e,0x49b40821,0xf61e2562,0xc040b340,0x265e5a51,0xe9b6c7aa,0xd62f105d,0x02441453,0xd8a1e681,0xe7d3fbc8,0x21e1cde6,0xc33707d6,0xf4d50d87,0x455a14ed,0xa9e3e905,0xfcefa3f8,0x676f02d9,0x8d2a4c8a,0xfffa3942,0x8771f681,0x6d9d6122,0xfde5380c,0xa4beea44,0x4bdecfa9,0xf6bb4b60,0xbebfbc70,0x289b7ec6,0xeaa127fa,0xd4ef3085,0x04881d05,0xd9d4d039,0xe6db99e5,0x1fa27cf8,0xc4ac5665,0xf4292244,0x432aff97,0xab9423a7,0xfc93a039,0x655b59c3,0x8f0ccc92,0xffeff47d,0x85845dd1,0x6fa87e4f,0xfe2ce6e0,0xa3014314,0x4e0811a1,0xf7537e82,0xbd3af235,0x2ad7d2bb,0xeb86d391];
/** av_md5_sum of exactly 16 bytes (one padded block), written back little-endian. */
function md5Of16(bytes:Uint8Array):void{
 const x=new Uint32Array(16),view=new DataView(bytes.buffer,bytes.byteOffset,16);
 for(let i=0;i<4;i++)x[i]=view.getUint32(i*4,true);
 x[4]=0x80;x[14]=128;
 let a=0x67452301,b=0xefcdab89,c=0x98badcfe,d=0x10325476;
 for(let i=0;i<64;i++){
  let f:number,g:number;
  if(i<16){f=(b&c)|(~b&d);g=i;}else if(i<32){f=(d&b)|(~d&c);g=(5*i+1)&15;}else if(i<48){f=b^c^d;g=(3*i+5)&15;}else{f=c^(b|~d);g=(7*i)&15;}
  const t=d;d=c;c=b;const sum=(a+f+T[i]!+x[g]!)>>>0;b=(b+((sum<<S[i]!)|(sum>>>(32-S[i]!))))>>>0;a=t;
 }
 view.setUint32(0,(a+0x67452301)>>>0,true);view.setUint32(4,(b+0xefcdab89)>>>0,true);view.setUint32(8,(c+0x98badcfe)>>>0,true);view.setUint32(12,(d+0x10325476)>>>0,true);
}
/** AVLFG: the additive lagged Fibonacci generator state[i] = state[i-24] + state[i-55] over 64 words. */
export class Lfg {
 private readonly state=new Uint32Array(64);
 private index=0;
 constructor(seed=0){this.init(seed);}
 init(seed:number):void{
  const tmp=new Uint8Array(16),view=new DataView(tmp.buffer);this.state.fill(0);
  for(let i=8;i<64;i+=4){
   view.setUint32(0,seed>>>0,true);tmp[4]=i;md5Of16(tmp);
   for(let k=0;k<4;k++)this.state[i+k]=view.getUint32(k*4,true);
  }
  this.index=0;
 }
 next():number{const s=this.state,i=this.index,a=(s[(i-24)&63]!+s[(i-55)&63]!)>>>0;s[i&63]=a;this.index=(i+1)>>>0;return a;}
}
