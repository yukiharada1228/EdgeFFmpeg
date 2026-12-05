import type {AudioFrameData} from '@edge-ffmpeg/avutil';
import {trimFlacAudio} from './flac-wave-trim.js';
import type {FlacAudioTrimOptions} from './flac-wave-trim.js';
function wait<T>(pending:PromiseLike<T>,signal:AbortSignal):Promise<T>{
 return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});void Promise.resolve(pending).then(value=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(signal.reason);else resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(signal.aborted?signal.reason:error);});if(signal.aborted){signal.removeEventListener('abort',abort);abort();}});
}
/** Put a peeked borrowed frame back without losing upstream return/cleanup. */
export async function* prependFlacFrame(first:AudioFrameData,iterator:AsyncIterator<AudioFrameData>):AsyncIterable<AudioFrameData>{
 try{yield first;for(;;){const item=await iterator.next();if(item.done)return;yield item.value;}}finally{await iterator.return?.();}
}
/** Accurate seek is applied to the frames actually reached by Native byte seek,
 * not to an assumed decode-from-zero sample sequence. Preserve any positive
 * first-PTS gap after applying the selected input clock offset. The default
 * rebases to the seek target; copyts can retain or zero the original format clock.
 */
export async function* selectFlacSeekFrames(source:AsyncIterable<AudioFrameData>,target:bigint,options:FlacAudioTrimOptions,timestampOffset=target):AsyncIterable<AudioFrameData>{
 options.signal.throwIfAborted();
 const iterator=source[Symbol.asyncIterator]();let handedOff=false;
 try{const first=await wait(iterator.next(),options.signal);if(first.done)return;
  const frame=first.value;if(!frame.pts)throw Error('FLAC seek frame has no timestamp');const numerator=frame.pts.value*frame.pts.timeBase.num*BigInt(frame.sampleRate),den=frame.pts.timeBase.den;
  if(den<=0n||numerator%den!==0n)throw Error('FLAC seek requires sample-aligned timestamps');const position=numerator/den;
  const startSample=target>position?target-position:0n,outputPtsSamples=(position>target?position:target)-timestampOffset;
  handedOff=true;yield*trimFlacAudio(prependFlacFrame(frame,iterator),{startSample,endSampleExclusive:null,outputPtsSamples},options);
 }finally{if(!handedOff){const closing=Promise.resolve().then(()=>iterator.return?.());void closing.catch(()=>{});if(!options.signal.aborted)await wait(closing,options.signal);}}
}
