import {ExecutionError} from '@edge-ffmpeg/core';
import type {OutputEffect} from './output-group.js';
import {VideoFilterParseError} from '@edge-ffmpeg/avfilter';
/** A filter's explicit refusal raised while frames run (tpad start padding of an input without frames, a reverse or loop buffer beyond
 * the state budget) and a Native filtering error raised while frames run (zoompan's per-frame d expression, EINVAL) keep their
 * diagnostic and status. */
const refusal=(cause:unknown):cause is VideoFilterParseError&{readonly diagnostic:'unsupported-filter'|'resource-budget'|'invalid-arguments'}=>cause instanceof VideoFilterParseError&&(cause.diagnostic==='unsupported-filter'||cause.diagnostic==='resource-budget'||cause.diagnostic==='invalid-arguments');
export class ComplexVideoFailure extends ExecutionError{
 readonly publishedOutputs:readonly string[];
 constructor(cause:unknown,readonly effects:readonly OutputEffect[],readonly cleanupErrors:readonly unknown[]){super(cause instanceof ExecutionError?cause.code:refusal(cause)?cause.diagnostic:'execution-failed',cause instanceof Error?cause.message:String(cause),{exitCode:cleanupErrors.length===0&&cause instanceof ExecutionError?cause.exitCode:refusal(cause)?cause.exitCode:1});this.cause=cause;this.publishedOutputs=Object.freeze(effects.filter(effect=>effect.status==='published').map(effect=>effect.path));}
}
