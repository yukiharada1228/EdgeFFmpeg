// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_colorspace.c, libavfilter/colorspace.c, libavfilter/colorspacedsp.c,
// libavfilter/colorspacedsp_template.c, libavfilter/colorspacedsp_yuv2yuv_template.c and the tables of libavutil/csp.c
// and libavutil/pixdesc.c. See ../../NOTICE-COLORSPACE.
import {fusedMultiplyAdd} from '@edge-ffmpeg/swresample';
import {pixelLayout} from '@edge-ffmpeg/avutil';
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
import type {FilterToken} from '../filter-topology.js';
import {VideoFilterInitError,VideoFilterParseError,defineVideoOperator,singlePad} from './descriptor.js';
import type {VideoFrameOptions,VideoShape,VideoValidateContext} from './descriptor.js';
import {finishNativeOptions,llrint,nativeBoolOption,nativeIntOption,optionRefusal,scanNativeOptions} from './native-option-values.js';

/** The AVOption values of colorspace_options; enums keep their libavutil numbers (user_all is enum Colorspace). */
export interface ColorspaceStep {
 readonly name:'colorspace';
 readonly all:number;readonly space:number;readonly range:number;readonly primaries:number;readonly trc:number;
 /** Output pixel format (frame storage name) or null for AV_PIX_FMT_NONE (the input format). */
 readonly format:ColorspaceFormat|null;
 readonly fast:boolean;readonly dither:0|1;readonly wpadapt:0|1|2;readonly clipgamut:0|1;
 readonly iall:number;readonly ispace:number;readonly irange:number;readonly iprimaries:number;readonly itrc:number;
}
export type ColorspaceFormat='yuv420p'|'yuv422p'|'yuv444p'|'yuv420p10le'|'yuv422p10le'|'yuv444p10le'|'yuv420p12le'|'yuv422p12le'|'yuv444p12le';

// enum Colorspace: CS_UNSPECIFIED .. CS_BT2020, CS_NB = 9.
const CS_NB=9;
const SPC_UNSPECIFIED=2,PRI_UNSPECIFIED=2,TRC_UNSPECIFIED=2,RANGE_UNSPECIFIED=0,RANGE_MPEG=1,RANGE_JPEG=2;
const TRC_BT2020_10=14,TRC_BT2020_12=15;
/** default_trc[], default_prm[] and default_csp[] indexed by enum Colorspace (CS_NB last). */
const defaultTrc=[2,4,5,6,6,1,6,7,14,2] as const;
const defaultPrm=[2,4,5,6,5,1,6,7,9,2] as const;
const defaultCsp=[2,6,5,6,5,1,6,7,9,2] as const;
const allUnit=new Map([['bt470m',1],['bt470bg',2],['bt601-6-525',3],['bt601-6-625',4],['bt709',5],['smpte170m',6],['smpte240m',7],['bt2020',8]]);
const cspUnit=new Map([['bt709',1],['fcc',4],['bt470bg',5],['smpte170m',6],['smpte240m',7],['ycgco',8],['gbr',0],['bt2020nc',9],['bt2020ncl',9]]);
const rngUnit=new Map([['tv',1],['mpeg',1],['pc',2],['jpeg',2]]);
const prmUnit=new Map([['bt709',1],['bt470m',4],['bt470bg',5],['smpte170m',6],['smpte240m',7],['smpte428',10],['film',8],['smpte431',11],['smpte432',12],['bt2020',9],['jedec-p22',22],['ebu3213',22],['vgamut',256]]);
const trcUnit=new Map([['bt709',1],['bt470m',4],['gamma22',4],['bt470bg',5],['gamma28',5],['smpte170m',6],['smpte240m',7],['linear',8],['srgb',13],['iec61966-2-1',13],['xvycc',11],['iec61966-2-4',11],['bt2020-10',14],['bt2020-12',15],['vlog',256]]);
/** The fmt unit: AVPixelFormat numbers of the pinned build (native-endian = little-endian names). */
const fmtUnit=new Map([['yuv420p',0],['yuv420p10',62],['yuv420p12',123],['yuv422p',4],['yuv422p10',64],['yuv422p12',127],['yuv444p',5],['yuv444p10',68],['yuv444p12',131]]);
const fmtStorage=new Map<number,ColorspaceFormat>([[0,'yuv420p'],[4,'yuv422p'],[5,'yuv444p'],[62,'yuv420p10le'],[64,'yuv422p10le'],[68,'yuv444p10le'],[123,'yuv420p12le'],[127,'yuv422p12le'],[131,'yuv444p12le']]);
/** query_formats' pix_fmts in declared order. */
export const colorspacePixelFormats:readonly string[]=Object.freeze(['yuv420p','yuv422p','yuv444p','yuv420p10le','yuv422p10le','yuv444p10le','yuv420p12le','yuv422p12le','yuv444p12le','yuvj420p','yuvj422p','yuvj444p']);
/** The formats with frame storage and a kernel here: eight- and ten-bit 4:2:0/4:2:2/4:4:4 (yuvj links store the planar
 * eight-bit layout with full range). Twelve-bit links have no frame storage in this runtime. */
const executable=new Set(['yuv420p','yuv422p','yuv444p','yuv420p10le','yuv422p10le','yuv444p10le']);
const shape=(format:string)=>{
 const base=format.replace(/^yuvj/,'yuv'),depth=base.endsWith('10le')?10:base.endsWith('12le')?12:8,ss=base.slice(3,6);
 return {depth,ssw:ss==='444'?0:1,ssh:ss==='420'?1:0,base};
};
/** av_get_pix_fmt_name of the listed formats (native-endian names). */
const pixFmtNumber=new Map([['yuv420p',0],['yuv422p',4],['yuv444p',5],['yuvj420p',12],['yuvj422p',13],['yuvj444p',14],['yuv420p10le',62],['yuv422p10le',64],['yuv444p10le',68],['yuv420p12le',123],['yuv422p12le',127],['yuv444p12le',131]]);

/**
 * colorspace_options through ff_filter_opt_parse: shorthand in declared order, AV_OPT_TYPE_INT values with their unit
 * constants and ranges, fast as AV_OPT_TYPE_BOOL. enable= (TIMELINE_GENERIC) is refused. init() then fails when the output
 * colorspace has no luma coefficients, with Native's message and EINVAL. format values outside the nine named formats
 * (any AVPixelFormat number up to gbrap12le is accepted by Native) are refused.
 */
export function parseColorspaceOptions(args:string|null):ColorspaceStep{
 const names=['all','space','range','primaries','trc','format','fast','dither','wpadapt','clipgamut','iall','ispace','irange','iprimaries','itrc'];
 const scan=scanNativeOptions('colorspace',args,names);
 const v={all:0,space:SPC_UNSPECIFIED,range:RANGE_UNSPECIFIED,primaries:PRI_UNSPECIFIED,trc:TRC_UNSPECIFIED,format:-1,fast:false,dither:0,wpadapt:0,clipgamut:0,iall:0,ispace:SPC_UNSPECIFIED,irange:RANGE_UNSPECIFIED,iprimaries:PRI_UNSPECIFIED,itrc:TRC_UNSPECIFIED};
 const int=(name:string,text:string,min:number,max:number,fallback:number,unit:ReadonlyMap<string,number>)=>nativeIntOption('colorspace',name,text,min,max,fallback,unit);
 for(const {name,value}of scan.options){
  switch(name){
   case 'all':v.all=int(name,value,0,CS_NB-1,0,allUnit);break;
   case 'space':v.space=int(name,value,0,17,SPC_UNSPECIFIED,cspUnit);break;
   case 'range':v.range=int(name,value,0,2,RANGE_UNSPECIFIED,rngUnit);break;
   case 'primaries':v.primaries=int(name,value,0,256,PRI_UNSPECIFIED,prmUnit);break;
   case 'trc':v.trc=int(name,value,0,256,TRC_UNSPECIFIED,trcUnit);break;
   case 'format':v.format=int(name,value,-1,161,-1,fmtUnit);break;
   case 'fast':v.fast=nativeBoolOption('colorspace',name,value);break;
   case 'dither':v.dither=int(name,value,0,1,0,new Map([['none',0],['fsb',1]]));break;
   case 'wpadapt':v.wpadapt=int(name,value,0,2,0,new Map([['bradford',0],['vonkries',1],['identity',2]]));break;
   case 'clipgamut':v.clipgamut=int(name,value,0,1,0,new Map([['none',0],['rgb',1]]));break;
   case 'iall':v.iall=int(name,value,0,CS_NB-1,0,allUnit);break;
   // ispace's bounds are AVCOL_PRI_RESERVED0 .. AVCOL_PRI_NB - 1 in the pinned table.
   case 'ispace':v.ispace=int(name,value,0,22,SPC_UNSPECIFIED,cspUnit);break;
   case 'irange':v.irange=int(name,value,0,2,RANGE_UNSPECIFIED,rngUnit);break;
   case 'iprimaries':v.iprimaries=int(name,value,0,256,PRI_UNSPECIFIED,prmUnit);break;
   case 'itrc':v.itrc=int(name,value,0,256,TRC_UNSPECIFIED,trcUnit);break;
  }
 }
 finishNativeOptions('colorspace',scan,true);
 const format=v.format<0?null:fmtStorage.get(v.format);
 if(format===undefined)throw optionRefusal(`colorspace format=${v.format} (a pixel format outside yuv420p/422p/444p at 8, 10 and 12 bits) is not implemented`);
 const step:ColorspaceStep=Object.freeze({name:'colorspace',all:v.all,space:v.space,range:v.range,primaries:v.primaries,trc:v.trc,format,fast:v.fast,dither:v.dither as 0|1,wpadapt:v.wpadapt as 0|1|2,clipgamut:v.clipgamut as 0|1,iall:v.iall,ispace:v.ispace,irange:v.irange,iprimaries:v.iprimaries,itrc:v.itrc});
 initColorspace(step);
 return step;
}

// ---- libavutil tables ------------------------------------------------------------------------------------------------
type Q=readonly [number,number];
interface Primaries {readonly wp:readonly [Q,Q];readonly prim:readonly [Q,Q,Q,Q,Q,Q]}
const avr=(n:number):Q=>[n,100000];
const WP_D65=[avr(31270),avr(32900)] as const,WP_C=[avr(31000),avr(31600)] as const,WP_DCI=[avr(31400),avr(35100)] as const,WP_E=[[1,3],[1,3]] as const;
/** color_primaries[] and color_primaries_ext[] of libavutil/csp.c with AVR() evaluated ((int)(d * 100000 + 0.5) / 100000). */
const primariesTable:ReadonlyMap<number,Primaries>=new Map<number,Primaries>([
 [1,{wp:WP_D65,prim:[avr(64000),avr(33000),avr(30000),avr(60000),avr(15000),avr(6000)]}],
 [4,{wp:WP_C,prim:[avr(67000),avr(33000),avr(21000),avr(71000),avr(14000),avr(8000)]}],
 [5,{wp:WP_D65,prim:[avr(64000),avr(33000),avr(29000),avr(60000),avr(15000),avr(6000)]}],
 [6,{wp:WP_D65,prim:[avr(63000),avr(34000),avr(31000),avr(59500),avr(15500),avr(7000)]}],
 [7,{wp:WP_D65,prim:[avr(63000),avr(34000),avr(31000),avr(59500),avr(15500),avr(7000)]}],
 [8,{wp:WP_C,prim:[avr(68100),avr(31900),avr(24300),avr(69200),avr(14500),avr(4900)]}],
 [9,{wp:WP_D65,prim:[avr(70800),avr(29200),avr(17000),avr(79700),avr(13100),avr(4600)]}],
 [10,{wp:WP_E,prim:[avr(73500),avr(26500),avr(27400),avr(71800),avr(16700),avr(900)]}],
 [11,{wp:WP_DCI,prim:[avr(68000),avr(32000),avr(26500),avr(69000),avr(15000),avr(6000)]}],
 [12,{wp:WP_D65,prim:[avr(68000),avr(32000),avr(26500),avr(69000),avr(15000),avr(6000)]}],
 [22,{wp:WP_D65,prim:[avr(63000),avr(34000),avr(29500),avr(60500),avr(15500),avr(7700)]}],
 [256,{wp:WP_D65,prim:[avr(73000),avr(28000),avr(16500),avr(84000),avr(10000),avr(-2999)]}],
]);
/** luma_coefficients[] of libavutil/csp.c (cr, cg, cb). */
const lumaTable:ReadonlyMap<number,readonly [Q,Q,Q]>=new Map<number,readonly [Q,Q,Q]>([
 [0,[avr(100000),avr(100000),avr(100000)]],[1,[avr(21260),avr(71520),avr(7220)]],[4,[avr(30000),avr(59000),avr(11000)]],
 [5,[avr(29900),avr(58700),avr(11400)]],[6,[avr(29900),avr(58700),avr(11400)]],[7,[avr(21200),avr(70100),avr(8700)]],
 [8,[avr(25000),avr(50000),avr(25000)]],[9,[avr(26270),avr(67800),avr(5930)]],[10,[avr(26270),avr(67800),avr(5930)]],
]);
/** transfer_characteristics[] of vf_colorspace.c: alpha, beta, gamma, delta. */
const transferTable:ReadonlyMap<number,readonly [number,number,number,number]>=new Map<number,readonly [number,number,number,number]>([
 [1,[1.099,0.018,0.45,4.5]],[4,[1.0,0.0,1.0/2.2,0.0]],[5,[1.0,0.0,1.0/2.8,0.0]],[6,[1.099,0.018,0.45,4.5]],[7,[1.1115,0.0228,0.45,4.0]],
 [8,[1.0,0.0,1.0,0.0]],[13,[1.055,0.0031308,1.0/2.4,12.92]],[11,[1.099,0.018,0.45,4.5]],[14,[1.099,0.018,0.45,4.5]],[15,[1.0993,0.0181,0.45,4.5]],
]);
const primariesNames=['reserved','bt709','unknown','reserved','bt470m','bt470bg','smpte170m','smpte240m','film','bt2020','smpte428','smpte431','smpte432',,,,,,,,,,'ebu3213'];
const transferNames=['reserved','bt709','unknown','reserved','bt470m','bt470bg','smpte170m','smpte240m','linear','log100','log316','iec61966-2-4','bt1361e','iec61966-2-1','bt2020-10','bt2020-12','smpte2084','smpte428','arib-std-b67'];
const spaceNames=['gbr','bt709','unknown','reserved','fcc','bt470bg','smpte170m','smpte240m','ycgco','bt2020nc','bt2020c','smpte2085','chroma-derived-nc','chroma-derived-c','ictcp','ipt-c2','ycgco-re','ycgco-ro'];
const rangeNames=['unknown','tv','pc'];
/** av_color_*_name for av_log's %s: NULL prints as (null) on the reference libc. */
const named=(table:readonly (string|undefined)[],value:number,ext?:string)=>(value===256&&ext?ext:table[value])??'(null)';
const primariesName=(value:number)=>named(primariesNames,value,'vgamut'),transferName=(value:number)=>named(transferNames,value,'vlog');
const spaceName=(value:number)=>named(spaceNames,value),rangeName=(value:number)=>named(rangeNames,value);
const q2d=(q:Q)=>q[0]/q[1];
const sameQ=(a:readonly Q[],b:readonly Q[])=>a.every((q,i)=>q[0]===b[i]![0]&&q[1]===b[i]![1]);
const samePrimaries=(a:Primaries,b:Primaries)=>sameQ(a.wp,b.wp)&&sameQ(a.prim,b.prim);

// ---- libavfilter/colorspace.c ----------------------------------------------------------------------------------------
type M3=[[number,number,number],[number,number,number],[number,number,number]];
const fma=(a:number,b:number,c:number)=>fusedMultiplyAdd(a,b,c,53);
const m3=():M3=>[[0,0,0],[0,0,0],[0,0,0]];
/** ff_matrix_invert_3x3: each cofactor a*b - c*d contracts to one fmadd (the second product rounded), the determinant to
 * two (clang -ffp-contract=on, verified in the reference colorspace.o). */
export function matrixInvert3x3(i:readonly (readonly number[])[]):M3{
 const [m00,m01,m02]=i[0] as [number,number,number],[m10,m11,m12]=i[1] as [number,number,number],[m20,m21,m22]=i[2] as [number,number,number],out=m3();
 out[0][0]=fma(m11,m22,-(m21*m12));out[0][1]=-fma(m01,m22,-(m21*m02));out[0][2]=fma(m01,m12,-(m11*m02));
 out[1][0]=-fma(m10,m22,-(m20*m12));out[1][1]=fma(m00,m22,-(m20*m02));out[1][2]=-fma(m00,m12,-(m10*m02));
 out[2][0]=fma(m10,m21,-(m20*m11));out[2][1]=-fma(m00,m21,-(m20*m01));out[2][2]=fma(m00,m11,-(m10*m01));
 const det=1.0/fma(m20,out[0][2],fma(m00,out[0][0],m10*out[0][1]));
 for(const row of out)for(let j=0;j<3;j++)row[j]=row[j]!*det;
 return out;
}
/** ff_matrix_mul_3x3(dst, src1, src2): dst[m][n] = src2[m][0]*src1[0][n] + src2[m][1]*src1[1][n] + src2[m][2]*src1[2][n]. */
export function matrixMul3x3(src1:readonly (readonly number[])[],src2:readonly (readonly number[])[]):M3{
 const dst=m3();
 for(let m=0;m<3;m++)for(let n=0;n<3;n++)dst[m]![n]=fma(src2[m]![2]!,src1[2]![n]!,fma(src2[m]![0]!,src1[0]![n]!,src2[m]![1]!*src1[1]![n]!));
 return dst;
}
/** a0*x + a1*y + a2*z as clang contracts it: fma(a2, z, fma(a0, x, a1*y)). */
const dot3=(a:readonly number[],x:number,y:number,z:number)=>fma(a[2]!,z,fma(a[0]!,x,a[1]!*y));
/** ff_fill_rgb2xyz_table. */
export function fillRgb2xyzTable(p:Primaries):M3{
 const [rx,ry,gx,gy,bx,by]=p.prim.map(q2d) as [number,number,number,number,number,number],xw=q2d(p.wp[0]),yw=q2d(p.wp[1]);
 const table:M3=[[rx/ry,gx/gy,bx/by],[1,1,1],[(1.0-rx-ry)/ry,(1.0-gx-gy)/gy,(1.0-bx-by)/by]];
 const i=matrixInvert3x3(table),zw=1.0-xw-yw;
 const s=[dot3(i[0],xw,yw,zw),dot3(i[1],xw,yw,zw),dot3(i[2],xw,yw,zw)];
 for(const row of table)for(let j=0;j<3;j++)row[j]=row[j]!*s[j]!;
 return table;
}
/** ff_fill_rgb2yuv_table, with the exact YCgCo and GBR special cases. */
export function fillRgb2yuvTable(coeffs:readonly [Q,Q,Q]):M3{
 const cr=q2d(coeffs[0]),cg=q2d(coeffs[1]),cb=q2d(coeffs[2]);
 if(cr===0.25&&cg===0.5&&cb===0.25)return [[0.25,0.5,0.25],[-0.25,0.5,-0.25],[0.5,0,-0.5]];
 if(cr===1&&cg===1&&cb===1)return [[0,1,0],[0,-0.5,0.5],[0.5,-0.5,0]];
 const bscale=0.5/(cb-1.0),rscale=0.5/(cr-1.0);
 return [[cr,cg,cb],[bscale*cr,bscale*cg,0.5],[0.5,rscale*cg,rscale*cb]];
}
const maTable:readonly M3[]=[[[0.8951,0.2664,-0.1614],[-0.7502,1.7135,0.0367],[0.0389,-0.0685,1.0296]],[[0.40024,0.70760,-0.08081],[-0.22630,1.16532,0.04570],[0.00000,0.00000,0.91822]]];
/** fill_whitepoint_conv_table (Bradford or von Kries); the six dot products contract as dot3. */
function fillWhitepointConvTable(wpAdapt:0|1,src:readonly [Q,Q],dst:readonly [Q,Q]):M3{
 const ma=maTable[wpAdapt]!,xs=q2d(src[0]),ys=q2d(src[1]),xd=q2d(dst[0]),yd=q2d(dst[1]),zs=1.0-xs-ys,zd=1.0-xd-yd,mai=matrixInvert3x3(ma);
 const rs=dot3(ma[0],xs,ys,zs),gs=dot3(ma[1],xs,ys,zs),bs=dot3(ma[2],xs,ys,zs),rd=dot3(ma[0],xd,yd,zd),gd=dot3(ma[1],xd,yd,zd),bd=dot3(ma[2],xd,yd,zd);
 const fac:M3=[[rd/rs,0,0],[0,gd/gs,0],[0,0,bd/bs]];
 return matrixMul3x3(matrixMul3x3(ma,fac),mai);
}

// ---- vf_colorspace.c -------------------------------------------------------------------------------------------------
/** int16_t storage of an lrint result (the implementation-defined conversion wraps on the reference). */
const int16=(value:number)=>(value<<16)>>16;
const clipInt16=(value:number)=>value<-32768?-32768:value>32767?32767:value;
/** fill_gamma_table: the delinearize branches share one fmadd (-alpha*pow + (alpha-1), alpha*pow + (1-alpha)); pow is
 * the libm call (V8's Math.pow agrees with libsystem_m on every table entry of the listed transfers). */
export function fillGammaTable(input:readonly number[],output:readonly number[],clipGamut:boolean):{readonly lin:Int16Array;readonly delin:Int16Array}{
 const [inAlpha,inBeta,inGamma,inDelta]=input as [number,number,number,number],[outAlpha,outBeta,outGamma,outDelta]=output as [number,number,number,number];
 const inIalpha=1.0/inAlpha,inIgamma=1.0/inGamma,inIdelta=1.0/inDelta,lin=new Int16Array(32768),delin=new Int16Array(32768);
 const store=(value:number)=>{const rounded=llrint(value*28672.0)|0;return clipGamut?(rounded<0?0:rounded>28672?28672:rounded):clipInt16(rounded);};
 for(let n=0;n<32768;n++){
  const v=(n-2048.0)/28672.0;let d:number,l:number;
  if(v<=-outBeta)d=fma(-outAlpha,Math.pow(-v,outGamma),outAlpha-1.0);
  else if(v<outBeta)d=outDelta*v;
  else d=fma(outAlpha,Math.pow(v,outGamma),1.0-outAlpha);
  delin[n]=store(d);
  if(v<=-(inBeta*inDelta))l=-Math.pow((1.0-inAlpha-v)*inIalpha,inIgamma);
  else if(v<inBeta*inDelta)l=v*inIdelta;
  else l=Math.pow((v+inAlpha-1.0)*inIalpha,inIgamma);
  lin[n]=store(l);
 }
 return {lin,delin};
}
/** Native's per-frame configuration failures (av_log error then EINVAL from filter_frame). */
export class ColorspaceConfigurationError extends VideoFilterInitError {constructor(message:string){super(message,234);}}
/** The frame colour properties create_filtergraph reads (AVFrame fields; unspecified values are 2 and range 0). */
export interface ColorspaceProperties {readonly primaries:number;readonly trc:number;readonly space:number;readonly range:number}
/** The output frame properties filter_frame sets before create_filtergraph. */
export function colorspaceOutputProperties(step:ColorspaceStep,outputFormat:string,inputRange:number):ColorspaceProperties{
 const all=Math.min(step.all,CS_NB);let trc:number;
 if(step.trc===TRC_UNSPECIFIED){trc=defaultTrc[all]!;if(trc===TRC_BT2020_10&&shape(outputFormat).depth>=12)trc=TRC_BT2020_12;}else trc=step.trc;
 return Object.freeze({space:outputSpace(step),range:step.range===RANGE_UNSPECIFIED?inputRange:step.range,primaries:step.primaries===PRI_UNSPECIFIED?defaultPrm[all]!:step.primaries,trc});
}
const outputSpace=(step:ColorspaceStep)=>step.space===SPC_UNSPECIFIED?defaultCsp[Math.min(step.all,CS_NB)]!:step.space;
/** init(): the output colorspace must have luma coefficients. */
function initColorspace(step:ColorspaceStep):void{
 const space=outputSpace(step);if(lumaTable.has(space))return;
 if(space===SPC_UNSPECIFIED)throw new VideoFilterInitError(step.all===0?'Please specify output colorspace':`Unsupported output color property ${step.all}`,234);
 throw new VideoFilterInitError(`Unsupported output colorspace ${space} (${spaceName(space)})`,234);
}
/** A configured conversion: the coefficient tables of create_filtergraph in their int16_t storage (the [0] lane). */
export interface ColorspaceConfiguration {
 readonly output:ColorspaceProperties;
 readonly rgb2rgbPassthrough:boolean;readonly lrgb2lrgbPassthrough:boolean;readonly yuv2yuvPassthrough:boolean;readonly yuv2yuvFastmode:boolean;
 readonly yuvOffset:readonly [number,number];
 readonly yuv2rgb:Int16Array|null;readonly rgb2yuv:Int16Array|null;readonly yuv2yuv:Int16Array|null;readonly lrgb2lrgb:Int16Array|null;
 readonly lin:Int16Array|null;readonly delin:Int16Array|null;
}
const rangeOffsets=(range:number,depth:number)=>{
 if(range===RANGE_UNSPECIFIED||range===RANGE_MPEG)return {off:16<<(depth-8),y:219<<(depth-8),uv:224<<(depth-8)};
 if(range===RANGE_JPEG){const r=(256<<(depth-8))-1;return {off:0,y:r,uv:r};}
 return null;
};
const table9=(f:(m:number,n:number)=>number)=>{const t=new Int16Array(9);for(let m=0;m<3;m++)for(let n=0;n<3;n++)t[m*3+n]=int16(f(m,n));return t;};
/** The input properties create_filtergraph selects: iall defaults, then the individual i* overrides, else the frame's. */
export function colorspaceInputProperties(step:ColorspaceStep,frame:Partial<ColorspaceProperties>|null):{readonly primaries:number|null;readonly trc:number|null;readonly space:number|null;readonly range:number|null}{
 const all=Math.min(step.iall,CS_NB);
 const pick=(user:number,unspecified:number,fallback:number|undefined,framed:number|undefined)=>user!==unspecified?user:step.iall!==0&&fallback!==undefined?fallback:framed??null;
 return {primaries:pick(step.iprimaries,PRI_UNSPECIFIED,defaultPrm[all],frame?.primaries),trc:pick(step.itrc,TRC_UNSPECIFIED,defaultTrc[all],frame?.trc),space:pick(step.ispace,SPC_UNSPECIFIED,defaultCsp[all],frame?.space),range:step.irange!==RANGE_UNSPECIFIED?step.irange:frame?.range??null};
}
/**
 * create_filtergraph for one frame, in Native's check order: input and output formats, input then output primaries, input
 * then output transfer, the gamma LUT, input colorspace, then the range offsets. At plan time (frame null, or only some of its
 * properties known) the checks stop silently, returning null, at the first property that depends on an unknown frame
 * property; every failure found before it is Native's.
 */
export function configureColorspace(step:ColorspaceStep,inputFormat:string,outputFormat:string,frame:Partial<ColorspaceProperties>|null):ColorspaceConfiguration|null{
 const fail=(message:string)=>{throw new ColorspaceConfigurationError(message);};
 for(const [format,side] of [[inputFormat,'input'],[outputFormat,'output']] as const)if(!pixFmtNumber.has(format))fail(`Unsupported ${side} format (${format})`);
 const input=colorspaceInputProperties(step,frame),inShape=shape(inputFormat),outShape=shape(outputFormat);
 // out->color_range is the frame's own range (not irange) unless range= is set.
 const outputRange=step.range!==RANGE_UNSPECIFIED?step.range:frame?.range??null,output=colorspaceOutputProperties(step,outputFormat,outputRange??RANGE_UNSPECIFIED);
 if(input.primaries===null)return null;
 const inPrimaries=primariesTable.get(input.primaries);
 if(!inPrimaries)fail(`Unsupported input primaries ${input.primaries} (${primariesName(input.primaries)})`);
 const outPrimaries=primariesTable.get(output.primaries);
 if(!outPrimaries){
  if(output.primaries===PRI_UNSPECIFIED)fail(step.all===0?'Please specify output primaries':`Unsupported output color property ${step.all}`);
  fail(`Unsupported output primaries ${output.primaries} (${primariesName(output.primaries)})`);
 }
 const lrgb2lrgbPassthrough=samePrimaries(inPrimaries!,outPrimaries!);let lrgb2lrgb:Int16Array|null=null;
 if(!lrgb2lrgbPassthrough){
  const xyz2rgb=matrixInvert3x3(fillRgb2xyzTable(outPrimaries!)),rgb2xyz=fillRgb2xyzTable(inPrimaries!);
  let rgb2rgb:M3;
  if(!sameQ(inPrimaries!.wp,outPrimaries!.wp)&&step.wpadapt!==2)rgb2rgb=matrixMul3x3(matrixMul3x3(rgb2xyz,fillWhitepointConvTable(step.wpadapt,inPrimaries!.wp,outPrimaries!.wp)),xyz2rgb);
  else rgb2rgb=matrixMul3x3(rgb2xyz,xyz2rgb);
  lrgb2lrgb=table9((m,n)=>llrint(16384.0*rgb2rgb[m]![n]!));
 }
 if(input.trc===null)return null;
 const inTransfer=transferTable.get(input.trc);
 if(!inTransfer)fail(`Unsupported input transfer characteristics ${input.trc} (${transferName(input.trc)})`);
 const outTransfer=transferTable.get(output.trc);
 if(!outTransfer){
  if(output.trc===TRC_UNSPECIFIED)fail(step.all===0?'Please specify output transfer characteristics':`Unsupported output color property ${step.all}`);
  fail(`Unsupported output transfer characteristics ${output.trc} (${transferName(output.trc)})`);
 }
 const rgb2rgbPassthrough=step.fast||lrgb2lrgbPassthrough&&inTransfer!.every((value,index)=>value===outTransfer![index]);
 const lut=rgb2rgbPassthrough?null:fillGammaTable(inTransfer!,outTransfer!,step.clipgamut===1);
 if(input.space===null)return null;
 const inLuma=lumaTable.get(input.space);
 if(!inLuma)fail(`Unsupported input colorspace ${input.space} (${spaceName(input.space)})`);
 if(input.range===null||outputRange===null)return null;
 const outLuma=lumaTable.get(output.space)!;
 const fmtIdentical=inShape.ssw===outShape.ssw&&inShape.ssh===outShape.ssh,yuv2yuvFastmode=rgb2rgbPassthrough&&fmtIdentical;
 const yuv2yuvPassthrough=yuv2yuvFastmode&&input.range===output.range&&sameQ(inLuma!,outLuma)&&inShape.depth===outShape.depth;
 let yuv2rgb:Int16Array|null=null,rgb2yuv:Int16Array|null=null,yuv2yuv:Int16Array|null=null,offsets:[number,number]=[0,0];
 if(!yuv2yuvPassthrough){
  const inRange=rangeOffsets(input.range,inShape.depth);
  if(!inRange)fail(`Unsupported input color range ${input.range} (${rangeName(input.range)})`);
  const yuv2rgbDouble=matrixInvert3x3(fillRgb2yuvTable(inLuma!)),inBits=1<<(inShape.depth-1);
  yuv2rgb=table9((n,m)=>llrint(28672*inBits*yuv2rgbDouble[n]![m]!/(m===0?inRange!.y:inRange!.uv)));
  const outRange=rangeOffsets(output.range,outShape.depth);
  if(!outRange)fail(`Unsupported output color range ${output.range} (${rangeName(output.range)})`);
  const rgb2yuvDouble=fillRgb2yuvTable(outLuma),outBits=1<<(29-outShape.depth);
  rgb2yuv=table9((n,m)=>llrint(outBits*(n===0?outRange!.y:outRange!.uv)*rgb2yuvDouble[n]![m]!/28672));
  offsets=[inRange!.off,outRange!.off];
  if(yuv2yuvFastmode){
   const product=matrixMul3x3(yuv2rgbDouble,rgb2yuvDouble);
   yuv2yuv=table9((m,n)=>llrint(16384*product[m]![n]!*(m===0?outRange!.y:outRange!.uv)*(1<<inShape.depth)/((n===0?inRange!.y:inRange!.uv)*(1<<outShape.depth))));
  }
 }
 return Object.freeze({output,rgb2rgbPassthrough,lrgb2lrgbPassthrough,yuv2yuvPassthrough,yuv2yuvFastmode,yuvOffset:offsets,yuv2rgb:yuv2yuvFastmode?null:yuv2rgb,rgb2yuv:yuv2yuvFastmode?null:rgb2yuv,yuv2yuv,lrgb2lrgb,lin:lut?.lin??null,delin:lut?.delin??null});
}

// ---- colorspacedsp ---------------------------------------------------------------------------------------------------
interface Planes {readonly data:readonly Uint8Array[];readonly strides:readonly number[];readonly wide:boolean}
const sample=(p:Planes,plane:number,index:number)=>{const d=p.data[plane]!;return p.wide?d[index*2]!|d[index*2+1]!<<8:d[index]!;};
const put=(p:Planes,plane:number,index:number,value:number)=>{const d=p.data[plane]!;if(p.wide){d[index*2]=value&255;d[index*2+1]=value>>8;}else d[index]=value;};
const clipPixel=(value:number,depth:number)=>{const max=(1<<depth)-1;return value<0?0:value>max?max:value;};
/** Sample index of (x, y) in a plane, in samples: strides here are in bytes. */
const at=(p:Planes,plane:number,x:number,y:number)=>y*(p.strides[plane]!/(p.wide?2:1))+x;
/** yuv2rgb_{444,422,420}p{8,10,12}_c: chroma read at luma resolution by nearest neighbour. */
function yuv2rgb(rgb:readonly Int16Array[],stride:number,input:Planes,w:number,h:number,c:Int16Array,offset:number,depth:number,ssw:number,ssh:number){
 const cy=c[0]!,crv=c[2]!,cgu=c[4]!,cgv=c[5]!,cbu=c[7]!,sh=depth-1,rnd=1<<(sh-1),uvOffset=128<<(depth-8);
 const cw=(w+(1<<ssw)-1)>>ssw,ch=(h+(1<<ssh)-1)>>ssh;
 for(let y=0;y<ch;y++)for(let x=0;x<cw;x++){
  const u=sample(input,1,at(input,1,x,y))-uvOffset,v=sample(input,2,at(input,2,x,y))-uvOffset;
  const r=Math.imul(crv,v),g=Math.imul(cgu,u)+Math.imul(cgv,v)|0,b=Math.imul(cbu,u);
  for(let dy=0;dy<=ssh;dy++)for(let dx=0;dx<=ssw;dx++){
   const lx=(x<<ssw)+dx,ly=(y<<ssh)+dy,luma=Math.imul(sample(input,0,at(input,0,lx,ly))-offset,cy),o=ly*stride+lx;
   rgb[0]![o]=clipInt16((luma+r+rnd|0)>>sh);rgb[1]![o]=clipInt16((luma+g+rnd|0)>>sh);rgb[2]![o]=clipInt16((luma+b+rnd|0)>>sh);
  }
 }
}
/** avg() of the template: the 2x1 or 2x2 block mean with rounding, or the sample itself for 4:4:4. */
const average=(values:readonly number[])=>values.length===1?values[0]!:values.length===2?(values[0]!+values[1]!+1)>>1:(values[0]!+values[1]!+values[2]!+values[3]!+2)>>2;
/** rgb2yuv_{444,422,420}p{8,10,12}_c, int arithmetic with wrap-around as on the reference. */
function rgb2yuv(output:Planes,rgb:readonly Int16Array[],stride:number,w:number,h:number,c:Int16Array,offset:number,depth:number,ssw:number,ssh:number){
 const sh=29-depth,rnd=1<<(sh-1),uvOffset=128<<(depth-8),cw=(w+(1<<ssw)-1)>>ssw,ch=(h+(1<<ssh)-1)>>ssh;
 const [cry,cgy,cby,cru,cgu,cburv,,cgv,cbv]=c as unknown as number[] as [number,number,number,number,number,number,number,number,number];
 for(let y=0;y<ch;y++)for(let x=0;x<cw;x++){
  const rs:number[]=[],gs:number[]=[],bs:number[]=[];
  for(let dy=0;dy<=ssh;dy++)for(let dx=0;dx<=ssw;dx++){
   const lx=(x<<ssw)+dx,ly=(y<<ssh)+dy,o=ly*stride+lx,r=rgb[0]![o]!,g=rgb[1]![o]!,b=rgb[2]![o]!;rs.push(r);gs.push(g);bs.push(b);
   put(output,0,at(output,0,lx,ly),clipPixel(offset+((Math.imul(r,cry)+Math.imul(g,cgy)+Math.imul(b,cby)+rnd|0)>>sh),depth));
  }
  const r=average(rs),g=average(gs),b=average(bs);
  put(output,1,at(output,1,x,y),clipPixel(uvOffset+((Math.imul(r,cru)+Math.imul(g,cgu)+Math.imul(b,cburv)+rnd|0)>>sh),depth));
  put(output,2,at(output,2,x,y),clipPixel(uvOffset+((Math.imul(r,cburv)+Math.imul(g,cgv)+Math.imul(b,cbv)+rnd|0)>>sh),depth));
 }
}
/** rgb2yuv_fsb_*: Floyd-Steinberg error diffusion through the rnd_scratch rows (7/16 right, 3/16, 5/16 and 1/16 below),
 * every index of the template kept, including the unused writes at -1 and at the row end. */
function rgb2yuvFsb(output:Planes,rgb:readonly Int16Array[],stride:number,w:number,h:number,c:Int16Array,offset:number,depth:number,ssw:number,ssh:number){
 const sh=29-depth,rnd=1<<(sh-1),uvOffset=128<<(depth-8),mask=(1<<sh)-1,cw=(w+(1<<ssw)-1)>>ssw,ch=(h+(1<<ssh)-1)>>ssh;
 const [cry,cgy,cby,cru,cgu,cburv,,cgv,cbv]=c as unknown as number[] as [number,number,number,number,number,number,number,number,number];
 // dither_scratch[p][row] = &base[1]: index i of the template is i + 1 here.
 const scratch=[[new Int32Array(w+4),new Int32Array(w+4)],[new Int32Array(cw+4),new Int32Array(cw+4)],[new Int32Array(cw+4),new Int32Array(cw+4)]] as const;
 for(let x=0;x<w;x++)scratch[0][0][x+1]=scratch[0][1][x+1]=rnd;
 for(let x=0;x<cw;x++)scratch[1][0][x+1]=scratch[1][1][x+1]=scratch[2][0][x+1]=scratch[2][1][x+1]=rnd;
 const diffuse=(rows:readonly [Int32Array,Int32Array],row:number,x:number,value:number)=>{
  const diff=(value&mask)-rnd,cur=rows[row]!,next=rows[row^1]!;
  cur[x+2]=cur[x+2]!+((diff*7+8)>>4)|0;next[x]=next[x]!+((diff*3+8)>>4)|0;next[x+1]=next[x+1]!+((diff*5+8)>>4)|0;next[x+2]=next[x+2]!+((diff+8)>>4)|0;cur[x+1]=rnd;
 };
 for(let y=0;y<ch;y++)for(let x=0;x<cw;x++){
  const rs:number[]=[],gs:number[]=[],bs:number[]=[];
  for(let dy=0;dy<=ssh;dy++)for(let dx=0;dx<=ssw;dx++){
   const lx=(x<<ssw)+dx,ly=(y<<ssh)+dy,o=ly*stride+lx,r=rgb[0]![o]!,g=rgb[1]![o]!,b=rgb[2]![o]!;rs.push(r);gs.push(g);bs.push(b);
   // Luma scratch row: y & 1 for 4:4:4/4:2:2, the row within the 2x2 block for 4:2:0.
   const row=ssh?dy:y&1,value=Math.imul(r,cry)+Math.imul(g,cgy)+Math.imul(b,cby)+scratch[0][row]![lx+1]!|0;
   put(output,0,at(output,0,lx,ly),clipPixel(offset+(value>>sh),depth));
   diffuse(scratch[0],row,lx,value);
  }
  const r=average(rs),g=average(gs),b=average(bs),row=y&1;
  const u=Math.imul(r,cru)+Math.imul(g,cgu)+Math.imul(b,cburv)+scratch[1][row]![x+1]!|0;
  put(output,1,at(output,1,x,y),clipPixel(uvOffset+(u>>sh),depth));diffuse(scratch[1],row,x,u);
  const v=Math.imul(r,cburv)+Math.imul(g,cgv)+Math.imul(b,cbv)+scratch[2][row]![x+1]!|0;
  put(output,2,at(output,2,x,y),clipPixel(uvOffset+(v>>sh),depth));diffuse(scratch[2],row,x,v);
 }
}
/** yuv2yuv_{444,422,420}p{8,10,12}to{8,10,12}_c: the fast path when no RGB-domain step is needed. */
function yuv2yuv(output:Planes,input:Planes,w:number,h:number,c:Int16Array,offsets:readonly [number,number],inDepth:number,outDepth:number,ssw:number,ssh:number){
 const sh=14+inDepth-outDepth,rnd=1<<(sh-1),yOffIn=offsets[0],yOffOut=offsets[1]<<sh,uvOffIn=128<<(inDepth-8),uvOffOut=rnd+(128<<(outDepth-8+sh));
 const [cyy,cyu,cyv,,cuu,cuv,,cvu,cvv]=c as unknown as number[] as [number,number,number,number,number,number,number,number,number];
 const cw=(w+(1<<ssw)-1)>>ssw,ch=(h+(1<<ssh)-1)>>ssh;
 for(let y=0;y<ch;y++)for(let x=0;x<cw;x++){
  const u=sample(input,1,at(input,1,x,y))-uvOffIn,v=sample(input,2,at(input,2,x,y))-uvOffIn,uv=Math.imul(cyu,u)+Math.imul(cyv,v)+rnd+yOffOut|0;
  for(let dy=0;dy<=ssh;dy++)for(let dx=0;dx<=ssw;dx++){
   const lx=(x<<ssw)+dx,ly=(y<<ssh)+dy;
   put(output,0,at(output,0,lx,ly),clipPixel((Math.imul(cyy,sample(input,0,at(input,0,lx,ly))-yOffIn)+uv|0)>>sh,outDepth));
  }
  put(output,1,at(output,1,x,y),clipPixel((Math.imul(u,cuu)+Math.imul(v,cuv)+uvOffOut|0)>>sh,outDepth));
  put(output,2,at(output,2,x,y),clipPixel((Math.imul(u,cvu)+Math.imul(v,cvv)+uvOffOut|0)>>sh,outDepth));
 }
}
/** apply_lut over the three RGB planes: lut[av_clip_uintp2(2048 + v, 15)]. */
function applyLut(rgb:readonly Int16Array[],lut:Int16Array){for(const plane of rgb)for(let i=0;i<plane.length;i++){const index=2048+plane[i]!;plane[i]=lut[index<0?0:index>32767?32767:index]!;}}
/** multiply3x3_c with the 14-bit lrgb2lrgb coefficients. */
function multiply3x3(rgb:readonly Int16Array[],m:Int16Array){
 const [a,b,c]=rgb as [Int16Array,Int16Array,Int16Array];
 for(let i=0;i<a.length;i++){const v0=a[i]!,v1=b[i]!,v2=c[i]!;
  a[i]=clipInt16((Math.imul(m[0]!,v0)+Math.imul(m[1]!,v1)+Math.imul(m[2]!,v2)+8192|0)>>14);
  b[i]=clipInt16((Math.imul(m[3]!,v0)+Math.imul(m[4]!,v1)+Math.imul(m[5]!,v2)+8192|0)>>14);
  c[i]=clipInt16((Math.imul(m[6]!,v0)+Math.imul(m[7]!,v1)+Math.imul(m[8]!,v2)+8192|0)>>14);}
}

// ---- frame properties ------------------------------------------------------------------------------------------------
const nameIndex=(table:readonly (string|undefined)[],text:string)=>{const index=table.indexOf(text);return index<0?undefined:index;};
/** A frame colour property from VideoFrameData.metadata: the AVColor* number, or its av_color_*_name spelling. */
function frameProperty(metadata:Record<string,unknown>,key:string,fallback:number,names:readonly (string|undefined)[],ext?:string):number{
 const value=metadata[key];
 if(value===undefined||value===null)return fallback;
 if(typeof value==='number'&&Number.isInteger(value)&&value>=0&&value<=2147483647)return value;
 if(typeof value==='string'){const index=value===ext?256:nameIndex(names,value);if(index!==undefined)return index;}
 throw new Error(`Invalid colorspace input frame ${key}`);
}
/** The AVFrame colour fields of an input frame; a yuvj link is full range. */
export function colorspaceFrameProperties(frame:VideoFrameData):ColorspaceProperties{
 const metadata=frame.metadata;
 const range=frame.pixelFormat.startsWith('yuvj')?RANGE_JPEG:frameProperty(metadata,'colorRange',RANGE_UNSPECIFIED,rangeNames);
 return Object.freeze({primaries:frameProperty(metadata,'colorPrimaries',PRI_UNSPECIFIED,primariesNames,'vgamut'),trc:frameProperty(metadata,'colorTransfer',TRC_UNSPECIFIED,transferNames,'vlog'),space:frameProperty(metadata,'colorSpace',SPC_UNSPECIFIED,spaceNames),range});
}

// ---- operator --------------------------------------------------------------------------------------------------------
/** ff_filter_execute's job count for convert(): FFMIN((h + 1) >> 1, nb_threads). */
const convertJobs=(height:number,threads:number|undefined)=>Math.max(1,Math.min((height+1)>>1,threads===undefined||!Number.isSafeInteger(threads)||threads<1?16:threads));
const outputFormatOf=(step:ColorspaceStep,input:string)=>step.format??input;
/**
 * Plan-time checks on the negotiated input format and shape: the twelve-bit links without frame storage, dither=fsb over
 * more than one convert() slice (Native's slice threads share one rnd_scratch set, so the rows they diffuse race), and the
 * create_filtergraph failures that the options alone decide.
 */
export function validateColorspace(pixelFormat:string,step:ColorspaceStep,context?:VideoValidateContext):void{
 const base=pixelFormat.replace(/^yuvj/,'yuv'),output=outputFormatOf(step,pixelFormat);
 if(!executable.has(base))throw new VideoFilterParseError(`colorspace input ${pixelFormat} is not implemented`,1,'unsupported-filter');
 if(!executable.has(output.replace(/^yuvj/,'yuv')))throw new VideoFilterParseError(`colorspace output format ${output} is not implemented (no twelve-bit frame storage)`,1,'unsupported-filter');
 if(step.dither===1&&context?.input&&convertJobs(context.input.height,context.filterThreads)>1)throw new VideoFilterParseError('colorspace dither=fsb over more than one slice thread is not implemented (Native shares the error-diffusion rows between its slice jobs); use -filter_threads 1 (-filter_complex_threads 1 for -filter_complex)',1,'unsupported-filter');
 configureColorspace(step,pixelFormat,output,null);
}
/** config_props: odd sizes fail with AVERROR_PATCHWELCOME. */
export function colorspaceGeometry(input:VideoShape):{readonly width:number;readonly height:number}{
 if(input.width%2||input.height%2)throw new VideoFilterInitError(`Invalid odd size (${input.width}x${input.height})`,176);
 return {width:input.width,height:input.height};
}
/**
 * A yuvj link converted by format= to the planar format of the same depth and subsampling: when create_filtergraph selects
 * yuv2yuv_passthrough, filter_frame's av_frame_copy fails with EINVAL because the two frame formats differ (Native logs only
 * "Error while filtering"). Frames here store both links alike and cannot tell them apart, so this is refused at plan time
 * unless the options alone (with the yuvj frame's full range) rule the pass-through out.
 */
export function checkColorspaceLink(step:ColorspaceStep,input:VideoShape):void{
 const link=input.negotiatedFormat??input.format;
 if(!link.startsWith('yuvj')||step.format!==link.replace(/^yuvj/,'yuv'))return;
 const configuration=configureColorspace(step,link,step.format,{range:RANGE_JPEG});
 if(configuration===null||configuration.yuv2yuvPassthrough)throw new VideoFilterParseError(`colorspace format=${step.format.slice(0,7)} on a ${link} input is not implemented (where Native passes the frame through, av_frame_copy between ${link} and ${step.format} fails)`,1,'unsupported-filter');
}
const checkPlanes=(frame:VideoFrameData,format:string,maxFrameBytes:number)=>{
 const layout=pixelLayout(format,frame.width,frame.height);
 if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1||layout.bytes>maxFrameBytes)throw new Error('Colorspace frame exceeds allocation limit');
 if(frame.planes.length!==3||frame.linesizes.length!==3)throw new Error('Invalid colorspace plane count');
 layout.planes.forEach((plane,index)=>{const data=frame.planes[index]!,stride=frame.linesizes[index]!;
  if(!(data instanceof Uint8Array)||!Number.isSafeInteger(stride)||stride<plane.rowBytes||stride>2147483647||(layout.pixelFormat.endsWith('le')&&stride%2)||data.length<stride*(plane.height-1)+plane.rowBytes)throw new Error('Invalid colorspace plane stride or storage');});
 if(frame.pts&&(frame.pts.timeBase.num<=0n||frame.pts.timeBase.den<=0n))throw new Error('Invalid colorspace timestamp time base');
 return layout;
};
/** create_filtergraph's cache: the tables (the gamma LUTs above all) are rebuilt only when the formats or the frame properties
 * change. Bounded per configured step; the tables are read-only. */
const configurations=new WeakMap<ColorspaceStep,Map<string,ColorspaceConfiguration>>();
function cachedConfiguration(step:ColorspaceStep,inputFormat:string,outputFormat:string,properties:ColorspaceProperties):ColorspaceConfiguration{
 let entries=configurations.get(step);if(!entries){entries=new Map();configurations.set(step,entries);}
 const key=`${inputFormat}|${outputFormat}|${properties.primaries},${properties.trc},${properties.space},${properties.range}`,cached=entries.get(key);if(cached)return cached;
 const configuration=configureColorspace(step,inputFormat,outputFormat,properties)!;if(entries.size>=8)entries.clear();entries.set(key,configuration);return configuration;
}
/** filter_frame: the output frame properties, create_filtergraph, then av_frame_copy (passthrough) or convert(). */
export function colorspaceVideoFrame(frame:VideoFrameData,step:ColorspaceStep,options:VideoFrameOptions):VideoFrameData{
 options.signal?.throwIfAborted();
 const inputFormat=frame.pixelFormat.replace(/^yuvj/,'yuv');
 if(!executable.has(inputFormat))throw new Error('Colorspace pixel format is not supported');
 const {width:w,height:h}=frame;colorspaceGeometry({format:inputFormat,width:w,height:h});
 const layout=checkPlanes(frame,inputFormat,options.maxFrameBytes),outputFormat=outputFormatOf(step,inputFormat);
 if(step.dither===1&&convertJobs(h,options.filterThreads)>1)throw new Error('colorspace dither=fsb over more than one slice thread is not implemented');
 const properties=colorspaceFrameProperties(frame),configuration=cachedConfiguration(step,inputFormat,outputFormat,properties);
 const outLayout=pixelLayout(outputFormat,w,h);
 if(outLayout.bytes>options.maxFrameBytes)throw new Error('Colorspace frame exceeds allocation limit');
 const out=new Uint8Array(outLayout.bytes);
 const inShape=shape(inputFormat),outShape=shape(outputFormat);
 const input:Planes={data:frame.planes,strides:frame.linesizes,wide:inShape.depth>8};
 const outPlanes=outLayout.planes.map(plane=>out.subarray(plane.offset,plane.offset+plane.bytes)),output:Planes={data:outPlanes,strides:outLayout.planes.map(plane=>plane.rowBytes),wide:outShape.depth>8};
 if(configuration.yuv2yuvPassthrough){
  layout.planes.forEach((plane,index)=>{const src=frame.planes[index]!,stride=frame.linesizes[index]!;for(let y=0;y<plane.height;y++)outPlanes[index]!.set(src.subarray(y*stride,y*stride+plane.rowBytes),y*plane.rowBytes);});
 }else if(configuration.yuv2yuvFastmode){
  yuv2yuv(output,input,w,h,configuration.yuv2yuv!,configuration.yuvOffset,inShape.depth,outShape.depth,inShape.ssw,inShape.ssh);
 }else{
  // s->rgb planes: one int16_t plane per component at luma resolution (the row stride only pads).
  const rgb=[new Int16Array(w*h),new Int16Array(w*h),new Int16Array(w*h)];
  yuv2rgb(rgb,w,input,w,h,configuration.yuv2rgb!,configuration.yuvOffset[0],inShape.depth,inShape.ssw,inShape.ssh);
  options.signal?.throwIfAborted();
  if(!configuration.rgb2rgbPassthrough){
   applyLut(rgb,configuration.lin!);
   if(!configuration.lrgb2lrgbPassthrough)multiply3x3(rgb,configuration.lrgb2lrgb!);
   applyLut(rgb,configuration.delin!);
  }
  options.signal?.throwIfAborted();
  (step.dither===1?rgb2yuvFsb:rgb2yuv)(output,rgb,w,w,h,configuration.rgb2yuv!,configuration.yuvOffset[1],outShape.depth,outShape.ssw,outShape.ssh);
 }
 const o=configuration.output;
 return {width:w,height:h,pixelFormat:outLayout.pixelFormat,planes:outPlanes,linesizes:outLayout.planes.map(plane=>plane.rowBytes),pts:frame.pts===null?null:{value:frame.pts.value,timeBase:{...frame.pts.timeBase}},
  metadata:{...frame.metadata,colorSpace:o.space,colorRange:o.range,colorPrimaries:o.primaries,colorTransfer:o.trc}};
}
/** The conversions downstream of colorspace whose swscale setup reads the written colorspace and range as Native's does:
 * from the eight-bit planar layouts to the packed/planar RGB and eight-bit planar YUV layouts, for the matrices of
 * the inverse-table matrices (YCgCo and GBR fail Native's negotiation with the converter; bt2020c has no inverse table here;
 * Native's grey targets convert the luma between colorspaces, which the converter here does not). */
const convertibleSpaces=new Set([1,4,5,6,7,9]);
const conversionTargets=new Set(['rgb24','bgr24','rgba','bgra','argb','abgr','gbrp','yuv420p','yuv422p','yuv444p']);
export function colorspaceConversion(step:ColorspaceStep,from:string,to:string):string|undefined{
 const space=outputSpace(step);
 if(!convertibleSpaces.has(space))return `colorspace output colorspace ${spaceName(space)} followed by a pixel format conversion (${from} to ${to}) is not implemented`;
 if(!['yuv420p','yuv422p','yuv444p'].includes(from)||!conversionTargets.has(to))return `colorspace followed by a pixel format conversion from ${from} to ${to} is not implemented (the converter reading the written colour properties is verified for eight-bit YUV to RGB and planar YUV only)`;
 return undefined;
}
/**
 * A stateless frame operator (create_filtergraph's cache only skips recomputing the same tables). The output pad takes the
 * format option when set (query_formats' separate lists), else the input's format. enable= is refused, and runtime commands
 * (the filter has no process_command) are refused.
 */
export const colorspaceOperator=defineVideoOperator<ColorspaceStep>({name:'colorspace',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,readsColorProperties:['range','colorPrimaries','colorTrc','colorspace'],
 examples:['format=yuv420p,colorspace=all=bt709:iall=bt601-6-625','format=yuv444p,colorspace=all=bt2020:iall=bt709:fast=1','format=yuv422p,colorspace=space=bt709:primaries=bt709:trc=bt709:iall=smpte170m:range=pc:format=yuv444p'],
 parse:(token:FilterToken)=>singlePad(parseColorspaceOptions(token.options)),
 formats:()=>colorspacePixelFormats,
 outputFormats:step=>step.format?[step.format]:undefined,
 validate:(pixelFormat,step,context)=>validateColorspace(pixelFormat,step,context),
 geometry:(step,[input])=>{if(!input)throw new Error('colorspace needs one input');const size=colorspaceGeometry(input);checkColorspaceLink(step,input);return size;},
 colorPropertyConversion:(step,from,to)=>colorspaceConversion(step,from,to),
 frame:(frame,step,options)=>colorspaceVideoFrame(frame,step,options)});
