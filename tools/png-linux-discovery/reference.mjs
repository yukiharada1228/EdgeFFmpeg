import {localReferenceIdentity} from '../differential-runner/reference-identity.mjs';
import {inspect} from './artifacts.mjs';
if(process.env.EDGEFFMPEG_PNG_DISCOVERY!=='1')throw Error('The Linux PNG discovery verifier requires explicit opt-in');
if(process.platform!=='linux'||process.arch!=='x64')throw Error('The PNG discovery verifier requires Linux x86_64');
let verified;
function profile(kind){if(!verified){localReferenceIdentity();verified=inspect(process.cwd(),process.cwd(),{runtime:true});}return verified.binaries[kind];}
export const hasPngReferencePin=true,hasPngCliReferencePin=true,hasPngEncoderReferencePin=true;
export const pinnedPngReference=()=>profile('decoder');
export const pinnedPngCliReference=()=>profile('cli');
export const pinnedPngEncoderReference=()=>profile('encoder');
