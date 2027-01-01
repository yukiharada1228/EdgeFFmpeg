// SPDX-License-Identifier: LGPL-2.1-or-later
// Command-level sinks of filter av_log lines and statistics files (vf_psnr.c / vf_ssim.c stats_file).
import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
import {videoOperator,filterInstanceName} from '@edge-ffmpeg/avfilter';
import type {VideoFilterReport} from '@edge-ffmpeg/avfilter';
import {openOutputGroup} from './output-group.js';
const invalid=(message:string):never=>{throw new ExecutionError('invalid-arguments',message);};
/** The parsed graph nodes a command planner already holds (frame-graph or timed topology). */
export interface ReportGraph {readonly nodes:readonly {readonly name:string;readonly instanceName:string|null;readonly configuration:{readonly name:string}}[]}
/** The statistics files a graph's operators write, by filter instance: absolute virtual paths, or '-' for standard output. */
export function graphStatisticsFiles(graph:ReportGraph):ReadonlyMap<string,string>{
 const files=new Map<string,string>(),paths=new Set<string>();
 for(const [index,node]of graph.nodes.entries())for(const file of videoOperator(node.configuration.name)?.outputFiles?.(node.configuration as never)??[]){
  if(file!=='-'){if(!file.startsWith('/')||/[\\\0]/.test(file)||file.split('/').filter(Boolean).some(part=>part==='.'||part==='..')||!file.split('/').some(Boolean))invalid('Statistics files need an absolute virtual file path: '+file);const normalized='/'+file.split('/').filter(Boolean).join('/');if(paths.has(normalized))invalid('Two filters write the same statistics file: '+file);paths.add(normalized);files.set(filterInstanceName(node,index),normalized);}
  else files.set(filterInstanceName(node,index),'-');
 }
 return files;
}
/** Filter logs become execution diagnostics ('filter-log' with Native's '[instance] ' context and the text without its
 * newline); statistics for standard output become 'filter-stdout' diagnostics, one per written line; statistics files are
 * buffered (bounded by the resident budget) and published with overwrite, as fopen(path, "w") does, once the command succeeds. */
export function createFilterReportSink(graph:ReportGraph,context:BackendContext,reserved:readonly string[]){
 const files=graphStatisticsFiles(graph),buffers=new Map<string,string[]>();let buffered=0;
 for(const path of files.values())if(path!=='-'&&reserved.includes(path))invalid('Statistics file and input or output paths must be distinct: '+path);
 const report:VideoFilterReport={
  log(instance,level,text){context.reportDiagnostic?.({code:level<=24?'filter-warning':'filter-log',message:`[${instance}] ${text.replace(/\n$/,'')}`});},
  openStats(instance,path){
   const planned=files.get(instance);if(planned===undefined||planned!==(path==='-'?'-':'/'+path.split('/').filter(Boolean).join('/')))throw new Error('Statistics file was not planned: '+path);
   if(planned==='-')return text=>{for(const line of text.split('\n').slice(0,-1))context.reportDiagnostic?.({code:'filter-stdout',message:line});};
   const chunks:string[]=[];buffers.set(planned,chunks);
   return text=>{buffered+=text.length;if(buffered>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Filter statistics exceed the resident budget');chunks.push(text);};
  }};
 const paths=[...new Set([...files.values()].filter(path=>path!=='-'))];
 return {report,paths,
  /** Writes and publishes every statistics file; call after the graph finished, before the outputs commit. */
  async publish(signal:AbortSignal){
   if(!paths.length)return;const group=await openOutputGroup(context.filesystem,paths,true,signal),encoder=new TextEncoder();
   try{for(const [index,path]of paths.entries()){const data=encoder.encode((buffers.get(path)??[]).join(''));for(let offset=0;offset<data.length;offset+=context.budget.maxBufferBytes)await group.writers[index]!.write(data.subarray(offset,offset+context.budget.maxBufferBytes));await group.writers[index]!.commit();}await group.commit();}
   catch(error){try{await group.abort(error);}catch{/* the primary error wins */}throw error;}
  }};
}
