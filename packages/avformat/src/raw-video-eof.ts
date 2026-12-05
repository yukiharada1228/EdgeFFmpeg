import {ExecutionError} from '@edge-ffmpeg/core';
import type {BackendContext} from '@edge-ffmpeg/core';
/** An intentional decoder/demux exit after successful output publication. */
export class RawVideoPublishedFailure extends ExecutionError {constructor(code:string,message:string,exitCode:number,readonly publishedOutputs:readonly string[]){super(code,message,{exitCode});}}
/** Finite EOF policy; scheduler-dependent read-ahead with early termination is not certified. */
export function finishRawVideoEof(context:BackendContext,options:{size:bigint;frameBytes:number;output:string;copy:boolean;exitOnError:boolean;maxErrorRate:number}):void{
 const {size,frameBytes,output,copy,exitOnError,maxErrorRate}=options,corrupt=size%BigInt(frameBytes)!==0n;
 if(corrupt){context.reportDiagnostic?.({code:'corrupt-input-packet',message:'Incomplete rawvideo packet at end of input'});if(exitOnError)throw new RawVideoPublishedFailure('corrupt-input-packet','Corrupt rawvideo input packet',183,[output]);}
 const errorRate=corrupt?1/(Number(size/BigInt(frameBytes))+1):0;if(!copy&&errorRate>maxErrorRate)throw new RawVideoPublishedFailure('decode-error-rate','Rawvideo decode error rate exceeds maximum',69,[output]);
}
