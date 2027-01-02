// SPDX-License-Identifier: LGPL-2.1-or-later
// Video frame selection adapted from pinned FFmpeg libavfilter/f_select.c (var_names, config_input,
// select_frame) and libavfilter/filters.h TS2D. See ../NOTICE-SELECT.
import {compileExpression} from '@edge-ffmpeg/avutil';
import type {Rational,ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
export class VideoSelectError extends Error {}
/** f_select.c var_names, in order: the expression reads var_values by these indices. */
export const selectVariables=Object.freeze([
 'TB',
 'pts','start_pts','prev_pts','prev_selected_pts',
 't','start_t','prev_t','prev_selected_t',
 'pict_type','I','P','B','S','SI','SP','BI',
 'PICT_TYPE_I','PICT_TYPE_P','PICT_TYPE_B','PICT_TYPE_S','PICT_TYPE_SI','PICT_TYPE_SP','PICT_TYPE_BI',
 'interlace_type','PROGRESSIVE','TOPFIRST','BOTTOMFIRST',
 'consumed_samples_n','samples_n','sample_rate',
 'n','selected_n','prev_selected_n',
 'key','scene','concatdec_select','ih','iw','view'
] as const);
type Name=typeof selectVariables[number];
const V=Object.fromEntries(selectVariables.map((name,index)=>[name,index])) as Record<Name,number>;
/** Decoded frame properties select_frame reads (pict_type, AV_FRAME_FLAG_KEY/INTERLACED/TOP_FIELD_FIRST, width, height). */
export interface VideoFrameInfo {readonly key:boolean;readonly pictType:number;readonly interlaced:boolean;readonly topFieldFirst:boolean;readonly width:number;readonly height:number}
/** AVPictureType values: NONE 0, I 1, P 2, B 3, S 4, SI 5, SP 6, BI 7. */
export const AV_PICTURE_TYPE_I=1;
/**
 * Frames of the timed backend come from declared rawvideo, an AV_CODEC_PROP_INTRA_ONLY decoder: decode.c gives every frame
 * AV_FRAME_FLAG_KEY and AV_PICTURE_TYPE_I, and rawdec leaves it progressive unless -top or a container field order is set
 * (neither is accepted there). Filters copy these properties (av_frame_copy_props), so they reach select unchanged; the field
 * filters (weave, doubleweave, telecine, setfield, setparams, fieldorder) set AV_FRAME_FLAG_INTERLACED and
 * AV_FRAME_FLAG_TOP_FIELD_FIRST, which the frame events carry (interlaced and topFieldFirst).
 */
export function intraFrameInfo(frame:{readonly width:number;readonly height:number},interlaced=false,topFieldFirst=false):VideoFrameInfo {
 return {key:true,pictType:AV_PICTURE_TYPE_I,interlaced,topFieldFirst,width:frame.width,height:frame.height};
}
const MIN=-(1n<<63n),MAX=(1n<<63n)-1n;
/** TS2D: AV_NOPTS_VALUE (INT64_MIN) is NaN, every other int64 its nearest double. */
const ts2d=(pts:bigint|null)=>{if(pts===null||pts===MIN)return NaN;if(typeof pts!=='bigint'||pts<MIN||pts>MAX)throw new VideoSelectError('Select frame timestamp exceeds signed64');return Number(pts);};
/** Bounded constant state: var_values, the AVExpr's ten st/ld slots and its ten random generator states, plus two counters. */
export const selectStateBytes=selectVariables.length*8+10*8+10*32+16;
/**
 * One select instance with a single output: config_input once with the input link time base, then select_frame for each
 * consumed frame. res == 0 drops the frame; NaN, negative and positive results keep it. Select never ends its output early.
 * A positive result that rounds to 0 as a float (0 < res <= ~7.006e-46) has no Native behaviour to match: select_frame sets
 * select_out = FFMIN(ceilf(res)-1, nb_outputs-1) = -1 and activate reads ctx->outputs[-1] (the pinned build crashes), so the
 * selector fails instead of keeping the frame.
 */
export function createVideoSelectSelector(expression:string,timeBase:Rational,numericProfile:ExpressionNumericProfile) {
 if(timeBase.num<=0n||timeBase.den<=0n||timeBase.num>2147483647n||timeBase.den>2147483647n)throw new VideoSelectError('Invalid select link time base');
 const evaluate=compileExpression(expression,{numericProfile,constants:selectVariables});
 // SelectContext is zeroed (priv_size), so S, PICT_TYPE_S, key and view start at 0; config_input sets the rest.
 const values=new Float64Array(selectVariables.length),tb=Number(timeBase.num)/Number(timeBase.den);
 values[V.TB]=tb;
 for(const name of ['prev_selected_n','prev_pts','prev_selected_pts','prev_selected_t','prev_t','start_pts','start_t','pict_type','interlace_type','scene','consumed_samples_n','samples_n','ih','iw','sample_rate'] as const)values[V[name]]=NaN;
 const types=['I','P','B','S','SI','SP','BI'] as const;
 // config_input never assigns VAR_S or VAR_PICT_TYPE_S: both stay 0.
 for(const [index,name]of types.entries())if(name!=='S'){values[V[name]]=index+1;values[V[`PICT_TYPE_${name}`]]=index+1;}
 values[V.PROGRESSIVE]=0;values[V.TOPFIRST]=1;values[V.BOTTOMFIRST]=2;
 let consumed=0;
 return {
  values:values as Readonly<Float64Array>,
  stateBytes:selectStateBytes,
  frame(stamp:bigint|null,info:VideoFrameInfo):'keep'|'drop' {
   const pts=ts2d(stamp);
   consumed++;
   if(Number.isNaN(values[V.start_pts]!))values[V.start_pts]=pts;
   if(Number.isNaN(values[V.start_t]!))values[V.start_t]=pts*tb;
   values[V.n]=consumed-1;values[V.pts]=pts;values[V.t]=pts*tb;
   values[V.key]=info.key?1:0;
   // get_concatdec_select without lavf.concatdec metadata.
   values[V.concatdec_select]=NaN;
   values[V.ih]=info.height;values[V.iw]=info.width;
   values[V.interlace_type]=!info.interlaced?0:info.topFieldFirst?1:2;
   values[V.pict_type]=info.pictType;
   // No AV_FRAME_DATA_VIEW_ID side data.
   values[V.view]=NaN;
   const res=evaluate(values);
   if(res>0&&Math.fround(res)===0)throw new VideoSelectError(`select result ${res} selects no output (Native ceilf(res)-1 is -1)`);
   if(res!==0){
    values[V.prev_selected_n]=values[V.n]!;values[V.prev_selected_pts]=values[V.pts]!;values[V.prev_selected_t]=values[V.t]!;
    values[V.selected_n]=values[V.selected_n]!+1;
   }
   values[V.prev_pts]=values[V.pts]!;values[V.prev_t]=values[V.t]!;
   return res===0?'drop':'keep';
  }
 };
}
