// SPDX-License-Identifier: LGPL-2.1-or-later
import {negateMasks,negatePixelFormats,negateVideoFrame,parseNegateOptions} from '../video-negate.js';
import {singlePad,defineVideoOperator} from './descriptor.js';
import {negotiationOrder} from './formats.js';
export type NegateStep={readonly name:'negate';readonly components:number;readonly negateAlpha:boolean};
const formats=Object.freeze(negotiationOrder.filter(format=>negatePixelFormats.includes(format)));
/** A stateless frame operator on every path: each frame is negated into owned tight planes. Runtime commands
 * (sendcmd) are refused on the actor command API; timeline expressions are refused at parse time. */
export const negateOperator=defineVideoOperator<NegateStep>({name:'negate',role:'frame',paths:['linear','graph','stream','actor','timed'],refusesCommands:true,examples:['negate','negate=components=y'],
 parse:token=>singlePad(Object.freeze({name:'negate',...parseNegateOptions(token.options)})),
 formats:()=>formats,jpegSiblings:true,validate:(pixelFormat,step)=>{negateMasks(pixelFormat,step);},
 frame:(frame,step,options)=>negateVideoFrame(frame,step,options),
 stageFields:step=>({negate:Object.freeze({components:step.components,negateAlpha:step.negateAlpha})})});
