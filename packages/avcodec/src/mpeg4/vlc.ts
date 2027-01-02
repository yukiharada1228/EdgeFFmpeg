// SPDX-License-Identifier: LGPL-2.1-or-later
// The MPEG-4 Part 2 / H.263 decoding VLCs of the pinned FFmpeg 9.0.2 (946fcce07b6dcd0331c8cc609192aeff5e1924f8) mpeg4
// decoder, adapted from libavcodec/ituh263dec.c (h263_decode_init_vlc: ff_h263_intra_MCBPC_vlc, ff_h263_inter_MCBPC_vlc,
// ff_h263_cbpy_vlc, ff_h263_mv_vlc, ff_h263_rl_inter), libavcodec/mpeg4videodec.c (mpeg4_init_static: dc_lum and
// dc_chrom over the first 10 of the 13 DC size codes, mb_type_b_vlc with mb_type_b_map, ff_mpeg4_rl_intra) and
// libavcodec/rl.c (ff_rl_init: max_level/max_run per `last`; ff_rl_init_vlc: run + 1, + 192 for the last-coefficient
// codes, the escape as run 66 / level 0 and illegal codes as run 66 / level MAX_LEVEL). The RL tables are flattened to one
// lookup over the next 12 bits, the longest code. Copyright (c) 2000-2004 Fabrice Bellard, Michael Niedermayer.
// See ../../NOTICE-MPEG4-DECODER.
import {FlatVlc} from '../mpeg12/vlc.js';
import type {BitReader} from '../mpeg12/vlc.js';
import {dcTabChrom,dcTabLum,h263CbpyTab,h263InterMcbpcBits,h263InterMcbpcCode,h263IntraMcbpcBits,h263IntraMcbpcCode,interLevel,interRun,interVlc,intraLevel,intraRun,intraVlc,mvTab} from './tables.js';

export const MB_TYPE_INTRA=1,MB_TYPE_16x16=1<<3,MB_TYPE_16x8=1<<4,MB_TYPE_8x8=1<<6,MB_TYPE_INTERLACED=1<<7,MB_TYPE_DIRECT2=1<<8,MB_TYPE_FORWARD_MV=1<<12,MB_TYPE_BACKWARD_MV=1<<13,MB_TYPE_BIDIR_MV=MB_TYPE_FORWARD_MV|MB_TYPE_BACKWARD_MV,MB_TYPE_SKIP=1<<17,MB_TYPE_ACPRED=1<<18;

const pairs=(flat:ArrayLike<number>,count:number)=>{
 const codes=new Uint32Array(count),lengths=new Uint8Array(count);
 for(let i=0;i<count;i++){codes[i]=flat[2*i]!;lengths[i]=flat[2*i+1]!;}
 return {codes,lengths};
};
const cbpy=pairs(h263CbpyTab,16),mv=pairs(mvTab,33),dcl=pairs(dcTabLum,10),dcc=pairs(dcTabChrom,10);
/** ff_h263_intra_MCBPC_vlc (INTRA_MCBPC_VLC_BITS 6, depth 2): symbol 8 is the stuffing code. */
export const intraMcbpcVlc=new FlatVlc(9,h263IntraMcbpcCode,h263IntraMcbpcBits);
/** ff_h263_inter_MCBPC_vlc: symbol 20 is the stuffing code; entries of length 0 are not codes. */
export const interMcbpcVlc=new FlatVlc(13,h263InterMcbpcCode,h263InterMcbpcBits);
export const cbpyVlc=new FlatVlc(6,cbpy.codes,cbpy.lengths);
export const mvVlc=new FlatVlc(13,mv.codes,mv.lengths);
export const dcLumVlc=new FlatVlc(11,dcl.codes,dcl.lengths);
export const dcChromVlc=new FlatVlc(12,dcc.codes,dcc.lengths);
/** mb_type_b_vlc over ff_mb_type_b_tab {1,1},{1,2},{1,3},{1,4} with mb_type_b_map. */
export const mbTypeBVlc=new FlatVlc(4,Uint32Array.of(1,1,1,1),Uint8Array.of(1,2,3,4),Int32Array.of(MB_TYPE_DIRECT2|MB_TYPE_BIDIR_MV,MB_TYPE_BIDIR_MV|MB_TYPE_16x16,MB_TYPE_BACKWARD_MV|MB_TYPE_16x16,MB_TYPE_FORWARD_MV|MB_TYPE_16x16));

/** An RL_VLC_ELEM before the qmul/qadd scaling: `run` as ff_rl_init_vlc stores it, the unscaled level, the code length. */
export const RL_ESCAPE=-1,RL_ILLEGAL=-2;
export class Mpeg4RlTable {
 private readonly runs:Int16Array;private readonly levels:Int16Array;private readonly lens:Uint8Array;
 /** max_level[last][run] and max_run[last][level] (MAX_RUN 64, MAX_LEVEL 64). */
 readonly maxLevel:[Int8Array,Int8Array];readonly maxRun:[Int8Array,Int8Array];
 /** Set by decode(): the code's run (with + 1 and + 192 for last) and unscaled level; level is RL_ESCAPE or RL_ILLEGAL for those codes. */
 run=0;level=0;
 constructor(vlc:ArrayLike<number>,run:ArrayLike<number>,level:ArrayLike<number>,last:number){
  const n=run.length;
  this.maxLevel=[new Int8Array(65),new Int8Array(65)];this.maxRun=[new Int8Array(65),new Int8Array(65)];
  for(let l=0;l<2;l++){
   const start=l?last:0,end=l?n:last,maxLevel=this.maxLevel[l]!,maxRun=this.maxRun[l]!;
   for(let i=start;i<end;i++){const r=run[i]!,v=level[i]!;if(v>maxLevel[r]!)maxLevel[r]=v;if(r>maxRun[v]!)maxRun[v]=r;}
  }
  this.runs=new Int16Array(4096).fill(66);this.levels=new Int16Array(4096).fill(RL_ILLEGAL);this.lens=new Uint8Array(4096);
  for(let i=0;i<=n;i++){
   const code=vlc[2*i]!,len=vlc[2*i+1]!,first=code<<(12-len),count=1<<(12-len);
   const r=i===n?66:run[i]!+1+(i>=last?192:0),v=i===n?RL_ESCAPE:level[i]!;
   for(let k=0;k<count;k++){this.runs[first+k]=r;this.levels[first+k]=v;this.lens[first+k]=len;}
  }
 }
 /** GET_RL_VLC: consumes the code (nothing for an illegal one) and sets run/level. */
 decode(gb:BitReader):void{
  const index=gb.peek(12);
  this.run=this.runs[index]!;this.level=this.levels[index]!;gb.skip(this.lens[index]!);
 }
}
/** ff_mpeg4_rl_intra (intra blocks, qmul 1) and ff_h263_rl_inter. */
export const mpeg4RlIntra=new Mpeg4RlTable(intraVlc,intraRun,intraLevel,67);
export const h263RlInter=new Mpeg4RlTable(interVlc,interRun,interLevel,58);
