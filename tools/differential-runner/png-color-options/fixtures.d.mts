export interface PngColorOptionCase {readonly id:string;readonly name:string;readonly kind:'raw'|'png';readonly before:string[];readonly after:string[];readonly bytes:Uint8Array}
export const rows:PngColorOptionCase[];
export const aliases:Record<string,string[]>;
export const families:string[];
export const raw:Uint8Array;
export const plain:Uint8Array;
