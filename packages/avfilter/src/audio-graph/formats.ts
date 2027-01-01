/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavutil/samplefmt.c (sample format
 * table order and sizes) and libavfilter/avfiltergraph.c (get_fmt_score, find_best_sample_fmt_of_2 and
 * swap_sample_fmts_on_filter). See packages/avfilter/NOTICE-AUDIO-GRAPH.
 */
/** AVSampleFormat in enum order (AV_SAMPLE_FMT_U8 = 0 ... AV_SAMPLE_FMT_S64P = 11). */
export const graphSampleFormats=Object.freeze(['u8','s16','s32','flt','dbl','u8p','s16p','s32p','fltp','dblp','s64','s64p'] as const);
export type GraphSampleFormat=typeof graphSampleFormats[number];
const sizes:Readonly<Record<GraphSampleFormat,number>>=Object.freeze({u8:1,s16:2,s32:4,flt:4,dbl:8,u8p:1,s16p:2,s32p:4,fltp:4,dblp:8,s64:8,s64p:8});
export const isGraphSampleFormat=(value:string):value is GraphSampleFormat=>(graphSampleFormats as readonly string[]).includes(value);
export const bytesPerSample=(format:GraphSampleFormat):number=>sizes[format];
export const isPlanar=(format:GraphSampleFormat):boolean=>format.endsWith('p');
/** av_get_packed_sample_fmt / av_get_planar_sample_fmt. */
export const packedOf=(format:GraphSampleFormat):GraphSampleFormat=>(isPlanar(format)?format.slice(0,-1):format) as GraphSampleFormat;
export const planarOf=(format:GraphSampleFormat):GraphSampleFormat=>(isPlanar(format)?format:`${format}p`) as GraphSampleFormat;
export const isFloatFormat=(format:GraphSampleFormat):boolean=>packedOf(format)==='flt'||packedOf(format)==='dbl';
/** ff_all_formats(AVMEDIA_TYPE_AUDIO). */
export const allSampleFormats:readonly GraphSampleFormat[]=graphSampleFormats;
/** ff_planar_sample_fmts(). */
export const planarSampleFormats:readonly GraphSampleFormat[]=Object.freeze(graphSampleFormats.filter(isPlanar));
/** get_fmt_score. */
export function sampleFormatScore(dst:GraphSampleFormat,src:GraphSampleFormat):number{
  let score=0;
  if(isPlanar(dst)!==isPlanar(src))score++;
  const dstBytes=bytesPerSample(dst),srcBytes=bytesPerSample(src);
  score+=dstBytes<srcBytes?100*(srcBytes-dstBytes):10*(dstBytes-srcBytes);
  if(packedOf(dst)==='s32'&&packedOf(src)==='flt')score+=20;
  if(packedOf(dst)==='flt'&&packedOf(src)==='s32')score+=2;
  return score;
}
/** pick_format with an audio reference link: find_best_sample_fmt_of_2 folded over the list, starting from AV_SAMPLE_FMT_NONE. */
export function bestSampleFormat(list:readonly GraphSampleFormat[],reference:GraphSampleFormat):GraphSampleFormat{
  // get_fmt_score(AV_SAMPLE_FMT_NONE, src): av_get_bytes_per_sample(NONE) is 0 and NONE is not planar.
  const noneScore=(isPlanar(reference)?1:0)+100*bytesPerSample(reference);
  let best:GraphSampleFormat|null=null,bestScore=noneScore;
  // score1 < score2 ? fmt1 : fmt2, so a later format with an equal score replaces the current one.
  for(const format of list){const score=sampleFormatScore(format,reference);if(!(bestScore<score)){best=format;bestScore=score;}}
  if(best===null)throw new RangeError('No sample format to pick');
  return best;
}
/** swap_sample_fmts_on_filter for one output list given the fixed input format: the index moved to the front. */
export function swapSampleFormatIndex(list:readonly GraphSampleFormat[],format:GraphSampleFormat):number{
  const bps=bytesPerSample(format);let bestIndex=-1,bestScore=-Infinity;
  for(let index=0;index<list.length;index++){
    const out=list[index]!,outBps=bytesPerSample(out);
    if(packedOf(out)===format||planarOf(out)===format)return index;
    if(bps===4&&outBps===8)return index;
    let score=-Math.abs(outBps-bps);if(outBps>=bps)score+=1073741823;
    if(score>bestScore){bestScore=score;bestIndex=index;}
  }
  return bestIndex;
}
