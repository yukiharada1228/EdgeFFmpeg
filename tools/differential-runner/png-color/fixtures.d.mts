export const cases:{name:string;bytes:Uint8Array}[];
export const sequences:[string,(index:number)=>Uint8Array[],((index:number)=>Uint8Array[])?][];
export function annotate(before?:readonly Uint8Array[],after?:readonly Uint8Array[]):Uint8Array;
