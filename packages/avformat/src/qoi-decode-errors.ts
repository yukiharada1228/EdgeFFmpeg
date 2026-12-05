// SPDX-License-Identifier: LGPL-2.1-or-later
// Native qoidec.c validates space, dimensions, then channels. See NOTICE-QOI.
import {ExecutionError} from '@edge-ffmpeg/core';
export class QoiDecodeFailure extends ExecutionError {constructor(code:string,message:string,exitCode:number,readonly publishedOutputs:readonly string[]=[]){super(code,message,{exitCode});}}
/** Header failures with defined Native error behavior. Pixel-tail refusals remain separate. */
export function qoiNativeHeader(data:Uint8Array):{valid:boolean;errorExitCode:number;dimensionsSet:boolean;width:number;height:number}{
 const none={valid:false,errorExitCode:183,dimensionsSet:false,width:0,height:0};if(data.length<20||data[13]!==0&&data[13]!==1)return none;
 const view=new DataView(data.buffer,data.byteOffset,data.byteLength),width=view.getUint32(4),height=view.getUint32(8);
 if(!width||!height||width>2147483647||height>2147483647||(8*width+1024)*(height+128)>=2147483647)return {...none,errorExitCode:234,dimensionsSet:true};
 return {valid:data[12]===3||data[12]===4,errorExitCode:183,dimensionsSet:true,width,height};
}
