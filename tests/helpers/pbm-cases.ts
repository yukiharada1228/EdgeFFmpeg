import {pngEncoderFrame,pngEncoderWire} from './png-encode-cases.js';
export const pbmSizes=[[1,1],[3,5],[9,9],[16,16]] as const;
export function pbmCase(width:number,height:number,variant:number){
 const frame=pngEncoderFrame('monow',width,height,false,7),raw=pngEncoderWire(frame);if(variant<7)raw[0]=[0,10,13,32,35,80,255][variant]!;
 const headers=[`P4\n${width} ${height}\n`,`P4\t# before width\n+${width} # before height\n${height}\t`,`P4\r\n${width}\t${height}\r\n`,`P4suffix\n${width}pixels ${height}rows\n`];
 if(variant<4||variant>=7){if(variant>=7)raw[0]=[35,80,255][variant-7]!;const header=Buffer.from(headers[variant<4?variant:0]!);return {name:`P4 ${width}x${height} variant${variant}`,data:Buffer.concat([header,raw])};}
 const digits=Array.from({length:width*height},(_,i)=>String((i*7+variant)%10)),header=Buffer.from(`P1\n# comment 123\n${width} ${height}\n`),raster=variant===4?digits.join(' '):variant===5?digits.join('x'):'# digits 37\n'+digits.join('\n');return {name:`P1 ${width}x${height} variant${variant}`,data:Buffer.concat([header,Buffer.from(raster)])};
}
export function pbmNumericCases(){return ['4294967297','-4294967295','\v1\f','1'+'x'.repeat(30)].map(width=>({name:'numeric '+JSON.stringify(width),data:Buffer.concat([Buffer.from(`P4\n${width} 1\n`),Buffer.from([128])])}));}
