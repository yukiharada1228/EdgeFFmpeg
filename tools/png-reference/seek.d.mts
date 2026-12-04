export const pngSeekFlags:readonly string[];
export function hasPngSeekReference(root?:string):boolean;
export function validatePngSeekMetadata(pin:unknown,metadata:unknown,commit:string,host:{platform:string;arch:string}):void;
export function verifyPngSeekReference(root?:string):string;
