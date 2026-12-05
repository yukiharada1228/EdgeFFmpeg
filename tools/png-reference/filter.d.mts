export const pngFilterFlags:readonly string[];
export function hasPngFilterReference(root?:string):boolean;
export function validatePngFilterMetadata(pin:unknown,metadata:unknown,commit:string,host:{platform:string;arch:string}):void;
export function verifyPngFilterReference(root?:string):string;
export const pngFilterNames:readonly string[];
export function verifyFilterAvailability(binary:string):void;
