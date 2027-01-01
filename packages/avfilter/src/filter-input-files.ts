// SPDX-License-Identifier: LGPL-2.1-or-later
// The input files a filtergraph description's operators open at init (VideoOperatorDescriptor.inputFiles).
import {filterTopologyTokens} from './filter-topology.js';
import {videoOperator} from './video-ops/registry.js';
/** The files the registered operators of a description name, in graph order without duplicates. A description that does
 * not lex names none: planning reports its syntax error. */
export function videoFilterInputFiles(description:string):readonly string[]{
 let tokens;try{tokens=filterTopologyTokens(description);}catch{return [];}
 const files:string[]=[];
 for(const token of tokens)for(const file of videoOperator(token.name)?.inputFiles?.(token)??[])if(!files.includes(file))files.push(file);
 return Object.freeze(files);
}
