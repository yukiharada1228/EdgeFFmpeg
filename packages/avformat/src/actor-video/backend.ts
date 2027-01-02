import {withFilterInputFiles} from '../filter-files.js';
import {withUrlProtocols} from '../url-protocols.js';
import {compileExpression} from '@edge-ffmpeg/avutil';
import type {ExpressionNumericProfile,ExpressionPrint} from '@edge-ffmpeg/avutil';
import type {ExecutionBackend} from '@edge-ffmpeg/core';
import type {TimedVideoOutputEvent} from '@edge-ffmpeg/avfilter';
import type {Store} from './spool/index.js';
import {executeParsedTimedVideoCommand} from './command.js';
import {rejectNativeNumericOptions} from '../native-numeric.js';
import {refuseColorPropertyOutputs} from '../frame-selection-refusal.js';
import {ExecutionError} from '@edge-ffmpeg/core';
import {VideoFilterParseError} from '@edge-ffmpeg/avfilter';
/** Option errors that carry a CLI diagnostic (trim's Native statuses and refusals) keep it; other errors are unchanged. */
function filterParseFailure(error:unknown):unknown {return error instanceof VideoFilterParseError&&error.diagnostic?new ExecutionError(error.diagnostic,error.message,{exitCode:error.exitCode}):error;}
export type TimedVideoStore=Store<TimedVideoOutputEvent>;
/** Each call returns an independent, execution-owned store. */
export type TimedVideoStoreFactory=(kind:'input'|'graph'|'output',index:number)=>TimedVideoStore;
export type TimedVideoScheduler='pull'|'activation'|'read-frames'|'queued'|'scheduled'|'producer';
export interface TimedVideoBackendLimits {
 numericProfile:ExpressionNumericProfile;
 maxEvents:number;
 scheduler?:TimedVideoScheduler;
 onPrint?(node:number,entry:ExpressionPrint):void;
 logLevel?:number;
}
export interface TimedVideoBackendOptions {storage:TimedVideoStoreFactory;limits:TimedVideoBackendLimits}
/** Explicit bounded rawvideo adapter; execution uses the public frontend's budget and signal. */
export function createTimedVideoBackend(options:TimedVideoBackendOptions):ExecutionBackend {
 const storage=options.storage,limits={...options.limits};
 limits.scheduler??='producer';
 if(typeof storage!=='function'||!Number.isSafeInteger(limits.maxEvents)||limits.maxEvents<1)throw new Error('Invalid timed video backend options');
 compileExpression('1',{numericProfile:limits.numericProfile});
 if(!['pull','activation','read-frames','queued','scheduled','producer'].includes(limits.scheduler))throw new Error('Invalid timed video scheduler');
 return withUrlProtocols(withFilterInputFiles(Object.freeze({async execute(command,context){rejectNativeNumericOptions(command,limits.numericProfile);refuseColorPropertyOutputs(command);try{return await executeParsedTimedVideoCommand(command,context.filesystem,context.budget,storage,{...limits,signal:context.signal,...(context.reportDiagnostic?{reportDiagnostic:context.reportDiagnostic}:{})});}catch(error){throw filterParseFailure(error);}}} as ExecutionBackend)));
}
