// SPDX-License-Identifier: LGPL-2.1-or-later
// Scoped format.c sws_test_primaries/transfer checks; see ../NOTICE.
import type {VideoFrameData} from '@edge-ffmpeg/avutil';
/** Native permits identical formats even when color characteristics are
 * unsupported, but rejects changed geometry/storage with reserved primaries/TRC. */
export function validateScalerColors(frame:VideoFrameData,target:string,width:number,height:number):void{
 if(frame.pixelFormat===target&&frame.width===width&&frame.height===height)return;
 const gray=(format:string)=>['gray','gray8','ya8','gray16be','ya16be','monow','monob'].includes(format),prim=frame.metadata.colorPrimaries,trc=frame.metadata.colorTransfer;
 if(trc===0||trc===3||trc===9||trc===10||trc===256||(!gray(frame.pixelFormat)||!gray(target))&&(prim===0||prim===3))throw new RangeError('Unsupported scaler color characteristics');
}
