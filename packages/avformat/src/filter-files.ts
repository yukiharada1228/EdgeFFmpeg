// SPDX-License-Identifier: LGPL-2.1-or-later
// Command-level loading of the files filter options open at init (vf_lut3d.c lut3d/lut1d file=): Native fopens them when
// the graph is configured, before any output opens; here the backends load them from the virtual filesystem before any
// planning and install them for the command's option parsers.
import {ExecutionError,InputNotFoundError,InputReadError,PathNotDirectoryError,PermissionDeniedError} from '@edge-ffmpeg/core';
import type {BackendContext,ExecutionBackend} from '@edge-ffmpeg/core';
import {VideoFilterFileRefusal,filterFilePath,videoFilterInitFailure,videoFilterInputFiles,withVideoFilterFiles} from '@edge-ffmpeg/avfilter';
import type {VideoFilterFile} from '@edge-ffmpeg/avfilter';
/** Options carrying filtergraph descriptions: -vf, -filter[:spec], -lavfi and -filter_complex, wherever they appear. */
const graphOption=(name:string)=>name==='-vf'||name==='-lavfi'||name==='-filter_complex'||name==='-filter'||name.startsWith('-filter:');
interface Command {readonly global:readonly {readonly name:string;readonly value:string|null}[];readonly inputs:readonly {readonly options:readonly {readonly name:string;readonly value:string|null}[]}[];readonly outputs:readonly {readonly options:readonly {readonly name:string;readonly value:string|null}[]}[]}
/** The absolute virtual paths the command's filter options open, in command order without duplicates. Other names are
 * left to the parsers, which refuse them. */
export function commandFilterFiles(command:Command):readonly string[]{
 const paths:string[]=[];
 for(const option of [...command.global,...command.inputs.flatMap(file=>file.options),...command.outputs.flatMap(file=>file.options)]){
  if(!graphOption(option.name)||option.value===null)continue;
  for(const path of videoFilterInputFiles(option.value))if(filterFilePath(path)&&!paths.includes(path))paths.push(path);
 }
 return Object.freeze(paths);
}
/** Reads one file whole: open(2) failures become the errno fopen reports; a directory opens and then reads nothing (fgets
 * fails with EISDIR, which the parsers see as end of file). The size is bounded by the resident budget. */
async function loadFile(path:string,context:BackendContext):Promise<VideoFilterFile>{
 context.signal.throwIfAborted();
 let handle;
 try{handle=await context.filesystem.openRead(path);}
 catch(error){
  if(error instanceof InputNotFoundError)return {errno:'ENOENT'};
  if(error instanceof PathNotDirectoryError)return {errno:'ENOTDIR'};
  if(error instanceof PermissionDeniedError)return {errno:'EACCES'};
  if(error instanceof InputReadError&&error.message==='Is a directory')return {bytes:new Uint8Array(0)};
  throw error;
 }
 if(handle.size>BigInt(context.budget.maxResidentBytes))throw new ExecutionError('resource-budget',`Filter input file ${path} exceeds the resident budget`);
 const bytes=new Uint8Array(Number(handle.size));
 try{
  for(let offset=0;offset<bytes.length;){
   const chunk=await handle.readAt(BigInt(offset),Math.min(context.budget.maxBufferBytes,bytes.length-offset),context.signal);
   if(!chunk.length)throw new ExecutionError('execution-failed',`Filter input file ${path} ended before its size`);
   bytes.set(chunk.subarray(0,bytes.length-offset),offset);offset+=chunk.length;
  }
 }catch(error){if(error instanceof InputReadError&&error.message==='Is a directory')return {bytes:new Uint8Array(0)};throw error;}
 return {bytes};
}
/** Loads every file the command's filters open, within the resident budget in total. */
export async function loadCommandFilterFiles(command:Command,context:BackendContext):Promise<ReadonlyMap<string,VideoFilterFile>>{
 const files=new Map<string,VideoFilterFile>();let total=0;
 for(const path of commandFilterFiles(command)){
  const file=await loadFile(path,context);total+=file.bytes?.length??0;
  if(total>context.budget.maxResidentBytes)throw new ExecutionError('resource-budget','Filter input files exceed the resident budget');
  files.set(path,file);
 }
 return files;
}
/** Native filter init failures (VideoFilterInitError, also behind a linear chain's VideoFilterError) keep their
 * message and exit status on every route; the refusals of the file table itself keep their diagnostic. Other errors pass. */
const initFailure=(error:unknown)=>{
 const failure=videoFilterInitFailure(error);
 if(failure)return new ExecutionError('invalid-arguments',failure.message,{exitCode:failure.exitCode});
 if(error instanceof VideoFilterFileRefusal)return new ExecutionError('unsupported-filter',error.message,{exitCode:error.exitCode});
 return error;
};
/** A backend that loads the command's filter input files first and runs the inner backend with them installed. */
export function withFilterInputFiles(backend:ExecutionBackend):ExecutionBackend{
 return Object.freeze({async execute(command,context){
  const files=await loadCommandFilterFiles(command,context);
  try{return await (files.size?withVideoFilterFiles(files,()=>backend.execute(command,context)):backend.execute(command,context));}catch(error){throw initFailure(error);}
 }} satisfies ExecutionBackend);
}
