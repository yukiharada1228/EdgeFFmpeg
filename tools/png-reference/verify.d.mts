export type PngProfileKind='decoder'|'cli'|'encoder';
export const pngProfiles:Readonly<Record<PngProfileKind,Readonly<{pins:string;directory:string;command:string}>>>;
export function hasPngProfile(root:string,kind:PngProfileKind):boolean;
export function verifyPngProfile(root:string,kind:PngProfileKind):string;
