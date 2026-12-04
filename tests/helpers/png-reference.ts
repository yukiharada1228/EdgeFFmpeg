import {hasPngProfile,verifyPngProfile} from '../../tools/png-reference/verify.mjs';
import type {PngProfileKind} from '../../tools/png-reference/verify.mjs';
const root=process.cwd(),verified=new Map<PngProfileKind,string>();
export const hasPngEncoderReferencePin=hasPngProfile(root,'encoder');
export const hasPngReferencePin=hasPngProfile(root,'decoder');
export const hasPngCliReferencePin=hasPngProfile(root,'cli');
function verify(kind:PngProfileKind):string{const cached=verified.get(kind);if(cached)return cached;const binary=verifyPngProfile(root,kind);verified.set(kind,binary);return binary;}
export function pinnedPngReference():string{return verify('decoder');}
export function pinnedPngCliReference():string{return verify('cli');}
export function pinnedPngEncoderReference():string{return verify('encoder');}
