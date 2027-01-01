// SPDX-License-Identifier: LGPL-2.1-or-later
// image2 muxer naming and format selection: ff_bprint_get_frame_filename and av_filename_number_test
// (libavformat/utils.c), ff_img_tags and ff_guess_image2_codec (libavformat/img2.c), the ff_image2_muxer
// extension list (libavformat/img2enc.c), av_guess_format's image2 shortcut and av_match_ext
// (libavformat/format.c), and img2enc.c write_packet's file name choice. See ../NOTICE-IMAGE2.

/** IMG_TAGS of img2.c in table order: str2id returns the first case-insensitive match. */
export const image2CodecTags:readonly (readonly [codec:string,extension:string])[]=Object.freeze([
 ['mjpeg','jpeg'],['mjpeg','jpg'],['mjpeg','jps'],['mjpeg','mpo'],['ljpeg','ljpg'],['jpegls','jls'],['png','png'],['png','pns'],['png','mng'],
 ['ppm','ppm'],['ppm','pnm'],['pgm','pgm'],['pgmyuv','pgmyuv'],['pbm','pbm'],['pam','pam'],['pfm','pfm'],['phm','phm'],['cri','cri'],['alias_pix','pix'],['dds','dds'],
 ['mpeg1video','mpg1-img'],['mpeg2video','mpg2-img'],['mpeg4','mpg4-img'],['rawvideo','y'],['rawvideo','raw'],['bmp','bmp'],['targa','tga'],['tiff','tiff'],['tiff','tif'],['tiff','dng'],
 ['sgi','sgi'],['ptx','ptx'],['photocd','pcd'],['pcx','pcx'],['qdraw','pic'],['qdraw','pct'],['qdraw','pict'],['sunrast','sun'],['sunrast','ras'],['sunrast','rs'],['sunrast','im1'],
 ['sunrast','im8'],['sunrast','im24'],['sunrast','im32'],['sunrast','sunras'],['svg','svg'],['svg','svgz'],['jpeg2000','j2c'],['jpeg2000','jp2'],['jpeg2000','jpc'],['jpeg2000','j2k'],
 ['dpx','dpx'],['exr','exr'],['pictor','pic'],['v210x','yuv10'],['webp','webp'],['xbm','xbm'],['xpm','xpm'],['xface','xface'],['xwd','xwd'],['gem','img'],['gem','ximg'],['gem','timg'],
 ['vbn','vbn'],['jpegxl','jxl'],['jpegxs','jxs'],['qoi','qoi'],['radiance_hdr','hdr'],['wbmp','wbmp']
].map(entry=>Object.freeze(entry) as readonly [string,string]));
/** ff_image2_muxer .p.extensions (img2enc.c), including avif; see image2ShadowedExtensions for the names it loses. */
export const image2MuxerExtensions:readonly string[]=Object.freeze(('bmp,dpx,exr,jls,jpeg,jpg,jxs,jxl,ljpg,pam,pbm,pcx,pfm,pgm,pgmyuv,phm,'+
 'png,ppm,sgi,tga,tif,tiff,jp2,j2c,j2k,xwd,sun,ras,rs,im1,im8,im24,sunras,vbn,xbm,xface,pix,y,avif,qoi,hdr,wbmp').split(','));
/**
 * Extensions of image2MuxerExtensions that an earlier muxer in av_muxer_iterate order also lists: movenc.c's
 * ff_avif_muxer (.p.extensions "avif", allformats.c line 96 against image2's line 231). av_guess_format gives
 * both the same +5 extension score and keeps the first (strict `>`), so a `.avif` name without -f selects avif,
 * never image2. A native sweep of every image2 extension found avif the only one resolving elsewhere.
 */
export const image2ShadowedExtensions:readonly string[]=Object.freeze(['avif']);
/** av_strcasecmp / av_tolower: ASCII only. */
const asciiLower=(text:string)=>text.replace(/[A-Z]/g,letter=>String.fromCharCode(letter.charCodeAt(0)+32));
const isDigit=(code:number)=>code>=48&&code<=57;
/** INT_MAX / 10 - 255: the width limit of the %Nd parser. */
const widthLimit=214748109;
/** Largest %Nd width this port expands; a larger one is refused before any output (native would try to allocate it). */
export const image2MaxPatternWidth=4096;
/** The parse of ff_bprint_get_frame_filename; render false is AV_BPRINT_SIZE_COUNT_ONLY (nothing is built). */
function expand(path:string,number:bigint,multiple:boolean,render:boolean):string|null{
 let out='',found=false;
 for(let at=0;at<path.length;){
  const c=path[at++]!;
  if(c!=='%'){if(render)out+=c;continue;}
  let width=0;
  while(at<path.length&&isDigit(path.charCodeAt(at))){if(width>=widthLimit)return null;width=width*10+path.charCodeAt(at++)-48;}
  // The terminating NUL is a conversion character too: it fails like any other.
  const conversion=at<path.length?path[at++]!:'';
  if(conversion==='%'){if(render)out+='%';continue;}
  if(conversion!=='d'||!multiple&&found)return null;
  found=true;
  if(!render)continue;
  if(width>image2MaxPatternWidth)throw new RangeError(`image2 pattern width ${width} exceeds ${image2MaxPatternWidth}`);
  const negative=number<0n,digits=(negative?-number:number).toString(),columns=negative?width+1:width;
  out+=negative?'-'+digits.padStart(columns-1,'0'):digits.padStart(columns,'0');
 }
 return found?out:null;
}
/**
 * ff_bprint_get_frame_filename: `%%` is a literal percent, `%d` / `%Nd` / `%0Nd` print the number zero padded
 * to N characters (one more for a negative number, whose sign takes a column), any other conversion or a
 * missing `%d` fails (null). Without `multiple` a second `%d` fails too (AV_FRAME_FILENAME_FLAGS_MULTIPLE).
 * A width beyond image2MaxPatternWidth throws instead of building the text (callers refuse it up front with
 * image2PatternWidth).
 */
export function image2FrameFilename(path:string,number:bigint,multiple:boolean):string|null{return expand(path,number,multiple,true);}
/** The widest %Nd conversion of a path, so callers can refuse unallocatable widths up front. */
export function image2PatternWidth(path:string):number{
 let widest=0;
 for(let at=0;at<path.length;){
  if(path[at++]!=='%')continue;
  let width=0;while(at<path.length&&isDigit(path.charCodeAt(at))){width=Math.min(width*10+path.charCodeAt(at++)-48,Number.MAX_SAFE_INTEGER);}
  const conversion=path[at++];if(conversion==='d')widest=Math.max(widest,width);
 }
 return widest;
}
/** av_filename_number_test: the path expands number 1 without AV_FRAME_FILENAME_FLAGS_MULTIPLE. */
export function image2NumberTest(path:string):boolean{return expand(path,1n,false,false)!==null;}
/** ff_guess_image2_codec: the codec of the text after the last dot, else null. */
export function image2CodecForPath(path:string):string|null{
 const dot=path.lastIndexOf('.');if(dot<0)return null;
 const extension=asciiLower(path.slice(dot+1));
 return image2CodecTags.find(([,name])=>name===extension)?.[0]??null;
}
/** av_match_ext against the image2 muxer extensions (case-insensitive, after the last dot). */
export function image2MuxerExtension(path:string):boolean{
 const dot=path.lastIndexOf('.');if(dot<0)return false;
 return image2MuxerExtensions.includes(asciiLower(path.slice(dot+1)));
}
/** av_guess_format(NULL, path, NULL) selects image2: the numbered-pattern shortcut, else an extension match no earlier muxer wins. */
export function image2SelectedByPath(path:string):boolean{
 if(image2NumberTest(path)&&image2CodecForPath(path)!==null)return true;
 if(!image2MuxerExtension(path))return false;
 const dot=path.lastIndexOf('.');
 return !image2ShadowedExtensions.includes(asciiLower(path.slice(dot+1)));
}
export interface Image2NamingOptions {
 /** -update: every image goes to the URL itself. */
 readonly update:boolean;
 /** -frame_pts: the number is the packet pts instead of the image counter. */
 readonly framePts:boolean;
 /** -start_number. */
 readonly startNumber:number;
}
export type Image2FileName={readonly ok:true;readonly name:string;readonly warning:boolean}|{readonly ok:false;readonly message:string};
/**
 * img2enc.c write_packet's file name for one image. imageNumber is the int img_number (start_number plus the
 * images already written, wrapped like the 32-bit counter); pts the packet pts in the stream time base.
 * warning marks native's two "does not contain an image sequence pattern" warnings for the first image of
 * a URL without a pattern, which is then written under the URL itself.
 */
export function image2FileName(url:string,options:Image2NamingOptions,imageNumber:number,pts:bigint):Image2FileName{
 if(options.update)return {ok:true,name:url,warning:false};
 if(options.framePts){const name=image2FrameFilename(url,pts,true);return name===null?{ok:false,message:'Cannot write filename by pts of the frames.'}:{ok:true,name,warning:false};}
 const name=image2FrameFilename(url,BigInt(imageNumber),true);
 if(name!==null)return {ok:true,name,warning:false};
 if(imageNumber===options.startNumber)return {ok:true,name:url,warning:true};
 return {ok:false,message:'Cannot write more than one file with the same name. Are you missing the -update option or a sequence pattern?'};
}
/** img_number++ on a C int. */
export const image2NextNumber=(imageNumber:number)=>imageNumber===2147483647?-2147483648:imageNumber+1;
