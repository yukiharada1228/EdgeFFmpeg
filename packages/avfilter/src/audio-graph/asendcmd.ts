/* SPDX-License-Identifier: LGPL-2.1-or-later
 * Adapted from FFmpeg 9.0.2, commit 946fcce07b6dcd0331c8cc609192aeff5e1924f8: libavfilter/f_sendcmd.c (Copyright (c) 2012
 * Stefano Sabatini) asendcmd: skip_comments, parse_command, parse_commands, parse_interval, parse_intervals, cmp_intervals,
 * init and filter_frame, with libavutil/avstring.c av_get_token/av_strtok. Commands are delivered through
 * avfilter_graph_send_command(AVFILTER_CMD_FLAG_ONE) as the graph implements it (graph.ts). See packages/avfilter/NOTICE-SIDECHAIN.
 */
import {AV_ROUND_NEAR_INF,parseTimeDuration,rescaleRounding} from '@edge-ffmpeg/avutil';
import {LegacyFilter,filterFrame} from './engine.js';
import type {GraphLink} from './engine.js';
import {AudioGraphError} from './frame.js';
import type {GraphFrame} from './frame.js';
export const COMMAND_FLAG_ENTER=1,COMMAND_FLAG_LEAVE=2,COMMAND_FLAG_EXPR=4;
export interface SendCommand {readonly flags:number;readonly target:string;readonly command:string;readonly arg:string;readonly index:number}
export interface SendInterval {readonly startTs:bigint;readonly endTs:bigint;readonly index:number;readonly commands:readonly SendCommand[]}
const INT64_MAX=(1n<<63n)-1n;
const SPACES=' \f\t\n\r',COMMAND_DELIMS=' \f\t\n\r,;',WHITESPACES=' \n\t\r';
/** A sendcmd init failure: Native rejects the same commands text (AVERROR(EINVAL)). */
export class SendCommandSyntaxError extends AudioGraphError {}
class Cursor {
  constructor(readonly text:string,public at=0){}
  peek():string|undefined{return this.text[this.at];}
  /** buf += strspn(buf, set). */
  skip(set:string){while(this.at<this.text.length&&set.includes(this.text[this.at]!))this.at++;}
  /** av_get_token(buf, term): leading whitespace skipped, '\\' escapes, '...' quotes, trailing unprotected whitespace dropped. */
  token(term:string):string{
    this.skip(WHITESPACES);
    const out:string[]=[];let end=0;
    while(this.at<this.text.length&&!term.includes(this.text[this.at]!)){
      const c=this.text[this.at++]!;
      if(c==='\\'&&this.at<this.text.length){out.push(this.text[this.at++]!);end=out.length;}
      else if(c==="'"){
        while(this.at<this.text.length&&this.text[this.at]!=="'")out.push(this.text[this.at++]!);
        if(this.at<this.text.length){this.at++;end=out.length;}
      }else out.push(c);
    }
    while(out.length>end&&WHITESPACES.includes(out.at(-1)!))out.pop();
    return out.join('');
  }
}
/** skip_comments. */
function skipComments(buf:Cursor){
  while(buf.peek()!==undefined){
    buf.skip(SPACES);
    if(buf.peek()!=='#')break;
    buf.at++;
    while(buf.peek()!==undefined&&buf.peek()!=='\n')buf.at++;
    if(buf.peek()!==undefined)buf.at++;
  }
}
/** parse_command: [FLAGS] target command arg. */
function parseCommand(buf:Cursor,commandCount:number,intervalCount:number):SendCommand{
  let flags=0;
  buf.skip(SPACES);
  if(buf.peek()==='['){
    buf.at++;
    while(buf.peek()!==undefined){
      const rest=buf.text.slice(buf.at);let len=0;while(len<rest.length&&!'|+]'.includes(rest[len]!))len++;
      if(rest.startsWith('enter'))flags|=COMMAND_FLAG_ENTER;
      else if(rest.startsWith('leave'))flags|=COMMAND_FLAG_LEAVE;
      else if(rest.startsWith('expr'))flags|=COMMAND_FLAG_EXPR;
      else throw new SendCommandSyntaxError(`Unknown flag '${rest.slice(0,63)}' in interval #${intervalCount}, command #${commandCount}`);
      buf.at+=len;
      if(buf.peek()===']')break;
      const next=buf.peek();
      if(next===undefined||!'+|'.includes(next))throw new SendCommandSyntaxError(`Invalid flags char '${next??''}' in interval #${intervalCount}, command #${commandCount}`);
      buf.at++;
    }
    if(buf.peek()!==']')throw new SendCommandSyntaxError(`Missing flag terminator or extraneous data found at the end of flags in interval #${intervalCount}, command #${commandCount}`);
    buf.at++;
  }else flags=COMMAND_FLAG_ENTER;
  buf.skip(SPACES);
  const target=buf.token(COMMAND_DELIMS);
  if(!target)throw new SendCommandSyntaxError(`No target specified in interval #${intervalCount}, command #${commandCount}`);
  buf.skip(SPACES);
  const command=buf.token(COMMAND_DELIMS);
  if(!command)throw new SendCommandSyntaxError(`No command specified in interval #${intervalCount}, command #${commandCount}`);
  buf.skip(SPACES);
  const arg=buf.token(COMMAND_DELIMS);
  // [expr] arguments go through av_expr_parse_and_eval and av_asprintf("%g"), which are not implemented here.
  if(flags&COMMAND_FLAG_EXPR)throw new AudioGraphError('asendcmd [expr] commands are not implemented');
  return Object.freeze({flags,target,command,arg,index:commandCount});
}
/** parse_commands. */
function parseCommands(buf:Cursor,intervalCount:number):SendCommand[]{
  const commands:SendCommand[]=[];let count=0;
  while(buf.peek()!==undefined){
    commands.push(parseCommand(buf,count,intervalCount));count++;
    buf.skip(SPACES);
    if(buf.peek()!==undefined&&buf.peek()!==';'&&buf.peek()!==',')throw new SendCommandSyntaxError(`Missing separator or extraneous data found at the end of interval #${intervalCount}, in command #${count}`);
    if(buf.peek()===';')break;
    if(buf.peek()===',')buf.at++;
  }
  return commands;
}
const parseTime=(text:string,what:string,intervalCount:number):bigint=>{
  try{return parseTimeDuration(text);}catch{throw new SendCommandSyntaxError(`Invalid ${what} time specification '${text}' in interval #${intervalCount}`);}
};
/** parse_interval: START[-END] followed by its commands. */
function parseInterval(buf:Cursor,intervalCount:number):SendInterval{
  buf.skip(SPACES);
  const text=buf.token(COMMAND_DELIMS);
  if(!text)throw new SendCommandSyntaxError(`No interval specified for interval #${intervalCount}`);
  // av_strtok(intervalstr, "-", &end): leading '-' skipped, the first following '-' splits; no '-' leaves end NULL.
  let at=0;while(text[at]==='-')at++;
  if(at===text.length)throw new SendCommandSyntaxError(`Invalid interval specification '${text}' in interval #${intervalCount}`);
  const dash=text.indexOf('-',at+1),start=dash<0?text.slice(at):text.slice(at,dash),end=dash<0?null:text.slice(dash+1);
  const startTs=parseTime(start,'start',intervalCount),endTs=end===null?INT64_MAX:parseTime(end,'end',intervalCount);
  if(endTs<startTs)throw new SendCommandSyntaxError(`Invalid end time '${end}' in interval #${intervalCount}: cannot be lesser than start time '${start}'`);
  return Object.freeze({startTs,endTs,index:intervalCount,commands:Object.freeze(parseCommands(buf,intervalCount))});
}
/** parse_intervals followed by init's empty check and the cmp_intervals sort (start time, then index). */
export function parseSendCommands(text:string):readonly SendInterval[]{
  if(text.length>4096||text.includes('\0'))throw new AudioGraphError('asendcmd commands text is too long');
  const buf=new Cursor(text),intervals:SendInterval[]=[];let count=0;
  for(;;){
    skipComments(buf);
    if(buf.peek()===undefined)break;
    intervals.push(parseInterval(buf,count));
    buf.skip(SPACES);
    if(buf.peek()!==undefined){
      if(buf.peek()!==';')throw new SendCommandSyntaxError(`Missing terminator or extraneous data found at the end of interval #${count}`);
      buf.at++;
    }
    count++;
    if(intervals.length>256)throw new AudioGraphError('asendcmd supports at most 256 intervals');
  }
  if(!intervals.length)throw new SendCommandSyntaxError('No commands were specified');
  return Object.freeze(intervals.sort((a,b)=>a.startTs<b.startTs?-1:a.startTs>b.startTs?1:a.index-b.index));
}
/** avfilter_graph_send_command(graph, target, cmd, arg, ..., AVFILTER_CMD_FLAG_ONE) over the running graph. */
export type SendCommandDispatch=(target:string,command:string,arg:string)=>number;
/** SendCmdContext with filter_frame: commands fire on the frame whose timestamp enters or leaves their interval, then the frame passes. */
export class AsendcmdFilter extends LegacyFilter {
  private readonly enabled:boolean[];
  constructor(name:string,private readonly intervals:readonly SendInterval[],private readonly dispatch:SendCommandDispatch){
    super(name);this.enabled=intervals.map(()=>false);
  }
  filterFrame(link:GraphLink,frame:GraphFrame):number{
    if(frame.pts!==null){
      const ts=rescaleRounding(frame.pts,1000000n,BigInt(link.format.sampleRate),AV_ROUND_NEAR_INF);
      for(const [index,interval]of this.intervals.entries()){
        const within=ts>=interval.startTs&&ts<interval.endTs;let flags=0;
        if(!this.enabled[index]&&within){flags+=COMMAND_FLAG_ENTER;this.enabled[index]=true;}
        if(this.enabled[index]&&!within){flags+=COMMAND_FLAG_LEAVE;this.enabled[index]=false;}
        if(this.enabled[index])flags+=COMMAND_FLAG_EXPR;
        if(!flags)continue;
        // The command's result is only logged.
        for(const command of interval.commands)if(command.flags&flags)this.dispatch(command.target,command.command,command.arg);
      }
    }
    return filterFrame(this.outputs[0]!,frame);
  }
}
