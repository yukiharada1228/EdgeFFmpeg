import {monowFrame} from './monow-cases.js';
import {pngEncoderWire} from './png-encode-cases.js';
export function monoResizeCases(target:string){const rows=[];for(const source of ['monow','monob'])for(const [sw,sh,dw,dh]of [[3,5,9,9],[9,9,3,5],[16,16,7,11],[7,11,16,16],[1,1,9,9],[9,9,1,1]])for(const scalar of [false,true]){const frame=monowFrame(source,sw!,sh!,7);rows.push({name:`${source} ${sw}x${sh} ${dw}x${dh} ${target} scalar${scalar}`,source,target,sw:sw!,sh:sh!,dw:dw!,dh:dh!,scalar,frame,bytes:pngEncoderWire(frame)});}return rows;}
