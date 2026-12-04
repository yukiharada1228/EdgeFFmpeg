import {monoOutputSources} from './mono-output-cases.js';
import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
export {monoOutputSources as lowColorSources};
export const lowColorTargets=['rgb4_byte','bgr4_byte','rgb8','bgr8'];
export function lowColorCases(source:string){const rows=[];for(const target of lowColorTargets)for(const [sw,sh,dw,dh]of [[3,5,3,5],[9,9,7,11],[16,16,9,9],[1,1,9,9],[9,9,1,1],[3,5,16,16]])for(const scalar of [false,true]){const frame=pngEncoderFrame(source,sw!,sh!,false,7);rows.push({name:`${source} ${target} ${sw}x${sh}->${dw}x${dh} scalar${scalar}`,source,target,sw:sw!,sh:sh!,dw:dw!,dh:dh!,scalar,frame,bytes:pngEncoderWire(frame)});}return rows;}
export function lowColorPaletteCases(source:string){const rows=[];for(const target of ['monow','monob'])for(const [sw,sh,dw,dh]of [[3,5,3,5],[9,9,9,9],[16,16,16,16],[9,9,7,11],[16,16,3,5],[3,5,16,16]])for(const scalar of [false,true]){const frame=pngEncoderFrame(source,sw!,sh!,false,3);rows.push({name:`palette ${source} ${target} ${sw}x${sh}->${dw}x${dh} scalar${scalar}`,source,target,sw:sw!,sh:sh!,dw:dw!,dh:dh!,scalar,frame,bytes:pngEncoderWire(frame)});}return rows;}
