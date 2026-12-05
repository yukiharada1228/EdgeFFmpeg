// SPDX-License-Identifier: LGPL-2.1-or-later
// Adapts pinned fftools/cmdutils.c parse_number and libavutil/eval.c av_strtod.
// eval.c copyright (c) 2002-2006 Michael Niedermayer; (c) 2006 Oded Shimon.
// See NOTICE-PBM for the scoped CLI use and source provenance.
import {ExecutionError} from '@edge-ffmpeg/core';
import {hexFloatLiteral} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile} from '@edge-ffmpeg/avutil';
const prefixes:Record<string,readonly [number,number]>={y:[8.271806125530276749e-25,1e-24],z:[8.4703294725430034e-22,1e-21],a:[8.6736173798840355e-19,1e-18],f:[8.8817841970012523e-16,1e-15],p:[9.0949470177292824e-13,1e-12],n:[9.3132257461547852e-10,1e-9],u:[9.5367431640625e-7,1e-6],m:[9.765625e-4,1e-3],c:[9.8431332023036951e-3,1e-2],d:[9.921256574801246e-2,1e-1],h:[1.0159366732596479e2,1e2],k:[1.024e3,1e3],K:[1.024e3,1e3],M:[1.048576e6,1e6],G:[1.073741824e9,1e9],T:[1.099511627776e12,1e12],P:[1.125899906842624e15,1e15],E:[1.152921504606847e18,1e18],Z:[1.1805916207174113e21,1e21],Y:[1.2089258196146292e24,1e24]};
/** Bounded OPT_TYPE_FLOAT grammar, not an arithmetic expression. */
export function parseNativeFloatOption(text:string,name:string,profile:ExpressionNumericProfile):number{return Math.fround(parseNativeDoubleOption(text,name,profile));}
/** Shared av_strtod result before OPT_TYPE_FLOAT narrowing. */
export function parseNativeDoubleOption(text:string,name:string,profile:ExpressionNumericProfile):number{
 const invalid=():never=>{throw new ExecutionError('invalid-arguments','Expected number for '+name+' but found: '+text,{exitCode:234});};
 if(text.length>256||text.includes('\0'))invalid();if(text==='')return 0;
 let value:number,position:number;
 const unsignedHex=/^0[xX]([0-9a-fA-F]+)/.exec(text);
 if(unsignedHex){const integer=BigInt('0x'+unsignedHex[1]!),max=(1n<<64n)-1n;value=Number(integer>max?max:integer);position=unsignedHex[0].length;}
 else{
  const prefix=/^[ \t\n\r\v\f]*/.exec(text)![0],tail=text.slice(prefix.length),hex=/^[+-]?0[xX](?:[0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?|\.[0-9a-fA-F]+)(?:[pP][+-]?\d+)?/.exec(tail),decimal=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(tail),special=(profile==='darwin-arm64'?/^[+-]?(?:infinity|inf|nan(?:\([^)]*\))?)/i:/^[+-]?(?:infinity|inf|nan(?:\([A-Za-z0-9_]*\))?)/i).exec(tail),literal=hex??decimal??special;
  if(!literal)return invalid();position=prefix.length+literal[0].length;
  if(hex)value=hexFloatLiteral(hex[0],profile);else if(decimal)value=Number(decimal[0]);else value=/nan/i.test(literal[0])?NaN:literal[0][0]==='-'?-Infinity:Infinity;
 }
 if(text.slice(position,position+2)==='dB'){value=Math.pow(2,3.32192809488736234787*(value/20));position+=2;}else{const prefix=prefixes[text[position]??''];if(prefix){const binary=text[position+1]==='i';value*=prefix[binary?0:1];position+=binary?2:1;}}
 if(text[position]==='B'){value*=8;position++;}if(position!==text.length)invalid();return value;
}
