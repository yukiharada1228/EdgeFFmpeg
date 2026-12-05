// SPDX-License-Identifier: LGPL-2.1-or-later
// AVCodecContext color AVOptions and dictionary selection follow pinned
// libavcodec/options_table.h, libavutil/opt.c and dict.c. See NOTICE-PNG.
import {compileExpression} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
import type {Option} from '@edge-ffmpeg/cli';
import {ExecutionError} from '@edge-ffmpeg/core';
export interface PngCommandColors {colorPrimaries?:number;colorTransfer?:number;colorSpace?:number;colorRange?:number}
const primaries={bt709:1,unknown:2,unspecified:2,bt470m:4,bt470bg:5,smpte170m:6,smpte240m:7,film:8,bt2020:9,smpte428:10,smpte428_1:10,smpte431:11,smpte432:12,'jedec-p22':22,ebu3213:22};
const transfer={bt709:1,unknown:2,unspecified:2,gamma22:4,bt470m:4,gamma28:5,bt470bg:5,smpte170m:6,smpte240m:7,linear:8,log100:9,log:9,log316:10,log_sqrt:10,'iec61966-2-4':11,iec61966_2_4:11,bt1361e:12,bt1361:12,'iec61966-2-1':13,iec61966_2_1:13,'bt2020-10':14,bt2020_10bit:14,'bt2020-12':15,bt2020_12bit:15,smpte2084:16,smpte428:17,smpte428_1:17,'arib-std-b67':18};
const space={rgb:0,bt709:1,unknown:2,unspecified:2,fcc:4,bt470bg:5,smpte170m:6,smpte240m:7,ycgco:8,ycocg:8,bt2020nc:9,bt2020_ncl:9,bt2020c:10,bt2020_cl:10,smpte2085:11,'chroma-derived-nc':12,'chroma-derived-c':13,ictcp:14,'ipt-c2':15,'ycgco-re':16,'ycgco-ro':17};
const range={unknown:0,unspecified:0,tv:1,mpeg:1,limited:1,pc:2,jpeg:2,full:2};
const definitions:Readonly<Record<string,{key:keyof PngCommandColors;minimum:number;defaultValue:number;aliases:Readonly<Record<string,number>>}>>={
 '-color_primaries':{key:'colorPrimaries',minimum:1,defaultValue:2,aliases:primaries},'-color_trc':{key:'colorTransfer',minimum:1,defaultValue:2,aliases:transfer},'-colorspace':{key:'colorSpace',minimum:0,defaultValue:2,aliases:space},'-color_range':{key:'colorRange',minimum:0,defaultValue:0,aliases:range},
};
const invalid=(message:string,exitCode=234):never=>{throw new ExecutionError('invalid-arguments',message,{exitCode});};
export function pngColorOption(option:Option,state:PngCommandColors,numericProfile:ExpressionNumericProfile):boolean{
 const definition=definitions[option.name];if(!definition)return false;const expression=option.value??'';let value:number;
 try{const constants={...definition.aliases,default:definition.defaultValue,max:2147483647,min:definition.minimum,none:0,all:-1};value=Object.hasOwn(definition.aliases,expression)?definition.aliases[expression]!:compileExpression(expression,{numericProfile,constants:Object.keys(constants)})(Float64Array.from(Object.values(constants)));}catch{invalid('Invalid PNG color option expression: '+option.name);}
 if(Number.isNaN(value!))invalid('Invalid PNG color option expression: '+option.name);if(value!<definition.minimum||value!>2147483647)invalid('PNG color option out of range: '+option.name,222);
 const lower=Math.floor(value!),fraction=value!-lower;state[definition.key]=fraction<.5?lower:fraction>.5?lower+1:lower%2===0?lower:lower+1;return true;
}
export {resolveVideoCodecOptions as resolvePngCodecOptions} from './video-codec-options.js';
