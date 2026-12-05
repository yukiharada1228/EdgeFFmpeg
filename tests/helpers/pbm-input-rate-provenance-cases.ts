import {bmpInputRateCases} from './bmp-input-rate-cases.js';
import {imageDecoderThreadCases} from './image-decoder-thread-cases.js';
const bytes=imageDecoderThreadCases.find(row=>row.codec==='pbm')!.bytes;
export const pbmInputRateProvenanceCases=bmpInputRateCases.map(row=>({...row,name:row.name.replaceAll('bmp','pbm'),bytes,before:row.before.map(value=>value==='bmp'?'pbm':value==='bmp_pipe'?'pbm_pipe':value),after:row.after.map(value=>value==='bmp'?'pbm':value)}));
