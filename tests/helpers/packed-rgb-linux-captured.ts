import {createHash} from 'node:crypto';
import corpus from '../../compat/behavior-specs/packed-rgb-x86/linux-framecrc.json' with {type:'json'};
import {referencePin} from './reference-identity.js';
import {bmpBitfieldCases} from './bmp-bitfield-cases.js';
const pin=referencePin('linux-x64');
if(corpus.reference.ffmpeg!==pin.artifacts.ffmpeg||corpus.reference.ffprobe!==pin.artifacts.ffprobe||corpus.rows.length!==48)throw Error('Invalid captured Linux packed-RGB reference');
/** Frozen Native strings from a source-bound failed Linux run, not candidate-generated expected values. */
export const capturedPackedRgbLinux=corpus.rows.map(saved=>{
 const row=bmpBitfieldCases[saved.id];
 if(!row||row.name!==saved.name||createHash('sha256').update(row.bytes).digest('hex')!==saved.inputSha256||JSON.stringify(row.before)!==JSON.stringify(saved.before)||JSON.stringify(row.after)!==JSON.stringify(saved.after))throw Error('Changed captured packed-RGB input '+saved.id);
 return {...row,id:saved.id,expected:saved.expected};
});
