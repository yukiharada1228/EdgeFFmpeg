// SPDX-License-Identifier: LGPL-2.1-or-later
// ffprobe -show_streams/-show_format text of an MPEG-TS input in the default
// writer layout: the ffprobe port's MPEG-TS stream model (ffprobe/mpegts.ts)
// printed by its show_stream/show_format (FFmpeg 9.0.2 fftools/ffprobe.c at
// 946fcce07b6dcd0331c8cc609192aeff5e1924f8). See ../NOTICE-MPEGTS and
// ../NOTICE-FFPROBE.
import {FFprobeRefusal} from './ffprobe/options.js';
import {mpegTsProbedFile} from './ffprobe/mpegts.js';
import {sections,showFormat,showStream} from './ffprobe/show.js';
import {TextFormatContext} from './ffprobe/textformat.js';
import {MpegTsError} from './mpegts-input-ts.js';
import type {TsInputInfo} from './mpegts-input-demux.js';
function probed(info:TsInputInfo){try{return mpegTsProbedFile(info);}catch(error){if(error instanceof FFprobeRefusal)throw new MpegTsError('unsupported',error.message);throw error;}}
function render(print:(context:TextFormatContext)=>void):string{const context=new TextFormatContext('default',{},-1,()=>{});context.sectionHeader(sections.root);print(context);context.sectionFooter();return context.output();}
/** The [STREAM] sections (default writer) of every stream. */
export function mpegTsStreamSections(info:TsInputInfo):string{const file=probed(info);return render(context=>{context.sectionHeader(sections.streams);for(const stream of file.streams)showStream(context,stream);context.sectionFooter();});}
/** The [FORMAT] section (default writer, no tags). */
export function mpegTsFormatSection(info:TsInputInfo,filename:string):string{
 if(info.streams.some(stream=>!stream.supported))throw new MpegTsError('unsupported','ffprobe format timing of MPEG-TS inputs with unanalyzed streams is not implemented (their start times and durations take part)');
 const file=probed(info);return render(context=>showFormat(context,{...file.format,filename}));
}
