export interface IccCase {id:string;name:string;bytes:Uint8Array;threads:number;before:string[];after:string[]}
export const rows:IccCase[];
export function payload(size:number):Uint8Array;
export function iccp(data:Uint8Array,name?:Uint8Array,method?:number,compressed?:Uint8Array):Uint8Array;
export function annotate(before:Uint8Array[],after?:Uint8Array[],type?:number,depth?:number):Uint8Array;
