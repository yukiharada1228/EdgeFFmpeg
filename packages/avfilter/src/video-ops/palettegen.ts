// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapted from pinned FFmpeg libavfilter/vf_palettegen.c (query_formats, config_output, filter_frame, request_frame).
// See ../../NOTICE-PALETTE.
import {PaletteGenerator} from '../video-palette.js';
import type {PalettegenSettings} from '../video-palette.js';
import {parsePalettegenOptions} from './palette-options.js';
import {VideoFilterParseError,defineVideoOperator} from './descriptor.js';
import type {VideoRateClock,VideoRateConverter,VideoRateConverterOptions,VideoRateOutput} from './descriptor.js';
export type PalettegenStep={readonly name:'palettegen';readonly settings:PalettegenSettings};
const positive=(q:{readonly num:bigint;readonly den:bigint})=>q.num>0n&&q.den>0n;
/** config_output keeps the input time base and frame rate; only the size (16x16) and the 1:1 aspect change. */
function palettegenClock(input:VideoRateClock):VideoRateClock{
 if(!positive(input.timeBase))throw new VideoFilterParseError('palettegen on a link with an invalid time base is not implemented',1,'unsupported-filter');
 return Object.freeze({timeBase:Object.freeze({...input.timeBase}),frameRate:Object.freeze({...input.frameRate})});
}
/**
 * The histogram and median cut of vf_palettegen.c as a rate converter: input frames are consumed (and released) without
 * output; single mode gives one palette per frame with that frame's pts, the other modes one palette with pts 0 at EOF.
 * Palette frames are generated with duration 0 (ff_get_video_buffer sets none). The EOF status keeps the input's.
 */
export function createPalettegenConverter<F>(settings:PalettegenSettings,clock:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{
 const generator=new PaletteGenerator(settings),limit=options.maxStateBytes??Number.MAX_SAFE_INTEGER;
 if(!options.video)throw new Error('palettegen needs the pixel data of pushed frames');
 const unwrap=options.video;
 let disposed=false;
 return {outputClock:clock,get stateBytes(){return generator.stateBytes;},retainedFrames:0,
  push(frame:F,pts:bigint|null):Iterable<VideoRateOutput<F>>{
   if(disposed)throw new Error('palettegen converter is disposed');
   let palette;
   try{palette=generator.push(unwrap(frame),options.signal);}finally{options.release?.(frame);}
   if(generator.stateBytes>limit)throw new Error('palettegen colour histogram exceeds the state budget');
   return palette?[{generated:palette,pts:pts??-(1n<<63n),duration:0n}]:[];
  },
  end(statusPts:bigint|null){
   const palette=generator.end(options.signal);
   return {frames:palette?[{generated:palette,pts:0n,duration:0n} as VideoRateOutput<F>]:[],statusPts};
  },
  dispose(){disposed=true;}};
}
/** Actor and timed paths of single-input chains: the input negotiates bgra (AV_PIX_FMT_RGB32), the output is a 16x16 bgra palette. */
export const palettegenOperator=defineVideoOperator<never,PalettegenStep>({name:'palettegen',role:'rate',paths:['actor','timed'],readsColorProperties:['colorTrc'],chainOnly:true,refusesCommands:true,
 examples:['palettegen','palettegen=max_colors=16:stats_mode=single','format=bgra,palettegen=reserve_transparent=0:stats_mode=diff'],
 parseTimed:token=>({inputs:1,outputs:1,configuration:Object.freeze({name:'palettegen' as const,settings:parsePalettegenOptions(token.options)})}),
 formats:()=>['bgra'],
 geometry:()=>({width:16,height:16}),
 timedGeometry:()=>({width:16,height:16,sampleAspectRatio:Object.freeze({num:1n,den:1n})}),
 rateClock:(_step,input)=>palettegenClock(input),
 rateConverter<F>(step:PalettegenStep,input:VideoRateClock,options:VideoRateConverterOptions<F>={}):VideoRateConverter<F>{return createPalettegenConverter(step.settings,palettegenClock(input),options);},
 stateful:()=>true});
