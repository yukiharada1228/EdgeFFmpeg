// SPDX-License-Identifier: LGPL-2.1-or-later
// The video operator registry: adding an operator is one descriptor module plus one line here.
import {videoExecutionPaths} from './descriptor.js';
import type {VideoOperatorDescriptor,VideoExecutionPath,VideoOperatorRole} from './descriptor.js';
import {nullOperator} from './null.js';
import {formatOperator} from './format.js';
import {scaleOperator} from './scale.js';
import {hflipOperator} from './hflip.js';
import {vflipOperator} from './vflip.js';
import {transposeOperator} from './transpose.js';
import {negateOperator} from './negate.js';
import {avgblurOperator} from './avgblur.js';
import {bitplanenoiseOperator} from './bitplanenoise.js';
import {monochromeOperator} from './monochrome.js';
import {dblurOperator} from './dblur.js';
import {colorchannelmixerOperator} from './colorchannelmixer.js';
import {colorbalanceOperator} from './colorbalance.js';
import {colorlevelsOperator} from './colorlevels.js';
import {colorizeOperator} from './colorize.js';
import {selectivecolorOperator} from './selectivecolor.js';
import {colortemperatureOperator} from './colortemperature.js';
import {colorspaceOperator} from './colorspace.js';
import {colorkeyOperator,colorholdOperator} from './colorkey.js';
import {curvesOperator} from './curves.js';
import {vibranceOperator} from './vibrance.js';
import {colorcorrectOperator} from './colorcorrect.js';
import {colorcontrastOperator} from './colorcontrast.js';
import {casOperator} from './cas.js';
import {edgedetectOperator} from './edgedetect.js';
import {normalizeOperator} from './normalize.js';
import {amplifyOperator} from './amplify.js';
import {splitOperator} from './split.js';
import {nullsinkOperator} from './nullsink.js';
import {hstackOperator} from './hstack.js';
import {vstackOperator} from './vstack.js';
import {cropOperator} from './crop.js';
import {setsarOperator} from './setsar.js';
import {setdarOperator} from './setdar.js';
import {setptsOperator} from './setpts.js';
import {copyOperator} from './copy.js';
import {ilOperator} from './il.js';
import {fieldOperator} from './field.js';
import {epxOperator} from './epx.js';
import {swapuvOperator} from './swapuv.js';
import {limiterOperator} from './limiter.js';
import {pixelizeOperator} from './pixelize.js';
import {shuffleplanesOperator} from './shuffleplanes.js';
import {chromashiftOperator} from './chromashift.js';
import {erosionOperator} from './erosion.js';
import {dilationOperator} from './dilation.js';
import {deflateOperator} from './deflate.js';
import {inflateOperator} from './inflate.js';
import {fillbordersOperator} from './fillborders.js';
import {trimOperator} from './trim.js';
import {padOperator} from './pad.js';
import {selectOperator} from './select.js';
import {fadeOperator} from './fade.js';
import {fpsOperator} from './fps.js';
import {tpadOperator} from './tpad.js';
import {unsharpOperator} from './unsharp.js';
import {blendOperator,tblendOperator} from './blend.js';
import {sobelOperator,prewittOperator,robertsOperator,scharrOperator,kirschOperator} from './convolution-edges.js';
import {gblurOperator} from './gblur.js';
import {convolutionOperator} from './convolution.js';
import {lutOperator,lutyuvOperator,lutrgbOperator} from './lut.js';
import {medianOperator} from './median.js';
import {hueOperator} from './hue.js';
import {drawboxOperator,drawgridOperator} from './drawbox.js';
import {palettegenOperator} from './palettegen.js';
import {paletteuseOperator} from './paletteuse.js';
import {overlayOperator} from './overlay.js';
import {reverseOperator} from './reverse.js';
import {loopOperator} from './loop.js';
import {yadifOperator} from './yadif.js';
import {bwdifOperator} from './bwdif.js';
import {framestepOperator} from './framestep.js';
import {thumbnailOperator} from './thumbnail.js';
import {tileOperator} from './tile.js';
import {xstackOperator} from './xstack.js';
import {xfadeOperator} from './xfade.js';
import {psnrOperator} from './psnr.js';
import {ssimOperator} from './ssim.js';
import {blackdetectOperator} from './blackdetect.js';
import {freezedetectOperator} from './freezedetect.js';
import {scdetOperator} from './scdet.js';
import {rotateOperator} from './rotate.js';
import {geqOperator} from './geq.js';
import {chromakeyOperator} from './chromakey.js';
import {hsvkeyOperator} from './hsvkey.js';
import {lumakeyOperator} from './lumakey.js';
import {despillOperator} from './despill.js';
import {alphamergeOperator} from './alphamerge.js';
import {alphaextractOperator} from './alphaextract.js';
import {tmixOperator} from './tmix.js';
import {framerateOperator} from './framerate.js';
import {lut3dOperator,haldclutOperator} from './lut3d.js';
import {lut1dOperator} from './lut1d.js';
import {noiseOperator} from './noise.js';
import {vignetteOperator} from './vignette.js';
import {debandOperator} from './deband.js';
import {separatefieldsOperator} from './separatefields.js';
import {weaveOperatorDescriptor,doubleweaveOperator} from './weave.js';
import {telecineOperator} from './telecine.js';
import {fieldmatchOperator} from './fieldmatch.js';
import {decimateOperator} from './decimate.js';
import {detelecineOperator} from './detelecine.js';
import {fieldorderOperator} from './fieldorder.js';
import {setparamsOperatorDescriptor,setfieldOperator} from './setparams.js';
import {zoompanOperator} from './zoompan.js';
import {extractplanesOperator} from './extractplanes.js';
import {mergeplanesOperator} from './mergeplanes.js';
// One import above and one entry below per operator, each entry ending with a comma, so parallel
// additions never touch the same line. Order is irrelevant: lookups are by name.
export const videoOperators=Object.freeze([
 nullOperator,
 formatOperator,
 scaleOperator,
 hflipOperator,
 vflipOperator,
 transposeOperator,
 negateOperator,
 avgblurOperator,
 bitplanenoiseOperator,
 monochromeOperator,
 dblurOperator,
 colorchannelmixerOperator,
 colorbalanceOperator,
 colorlevelsOperator,
 colorizeOperator,
 selectivecolorOperator,
 colortemperatureOperator,
 colorspaceOperator,
 colorkeyOperator,
 colorholdOperator,
 curvesOperator,
 vibranceOperator,
 colorcorrectOperator,
 colorcontrastOperator,
 casOperator,
 edgedetectOperator,
 normalizeOperator,
 amplifyOperator,
 splitOperator,
 nullsinkOperator,
 hstackOperator,
 vstackOperator,
 cropOperator,
 setsarOperator,
 setdarOperator,
 setptsOperator,
 copyOperator,
 ilOperator,
 fieldOperator,
 epxOperator,
 swapuvOperator,
 limiterOperator,
 pixelizeOperator,
 shuffleplanesOperator,
 chromashiftOperator,
 erosionOperator,
 dilationOperator,
 deflateOperator,
 inflateOperator,
 fillbordersOperator,
 trimOperator,
 padOperator,
 selectOperator,
 fadeOperator,
 fpsOperator,
 tpadOperator,
 unsharpOperator,
 blendOperator,
 tblendOperator,
 sobelOperator,
 prewittOperator,
 robertsOperator,
 scharrOperator,
 kirschOperator,
 gblurOperator,
 convolutionOperator,
 lutOperator,
 lutyuvOperator,
 lutrgbOperator,
 medianOperator,
 hueOperator,
 drawboxOperator,
 drawgridOperator,
 palettegenOperator,
 paletteuseOperator,
 overlayOperator,
 reverseOperator,
 loopOperator,
 yadifOperator,
 bwdifOperator,
 framestepOperator,
 thumbnailOperator,
 tileOperator,
 xstackOperator,
 xfadeOperator,
 psnrOperator,
 ssimOperator,
 blackdetectOperator,
 freezedetectOperator,
 scdetOperator,
 rotateOperator,
 geqOperator,
 chromakeyOperator,
 hsvkeyOperator,
 lumakeyOperator,
 despillOperator,
 alphamergeOperator,
 alphaextractOperator,
 tmixOperator,
 framerateOperator,
 lut3dOperator,
 haldclutOperator,
 lut1dOperator,
 noiseOperator,
 vignetteOperator,
 debandOperator,
 separatefieldsOperator,
 weaveOperatorDescriptor,
 doubleweaveOperator,
 telecineOperator,
 fieldmatchOperator,
 decimateOperator,
 detelecineOperator,
 fieldorderOperator,
 setparamsOperatorDescriptor,
 setfieldOperator,
 zoompanOperator,
 extractplanesOperator,
 mergeplanesOperator,
] as const);
type Operator=typeof videoOperators[number];
type Steps=Operator extends infer O?O extends VideoOperatorDescriptor<infer S,infer T>?{readonly scoped:S;readonly timed:T}:never:never;
/** Configurations of the scoped parser (linear chains, frame graphs, replay streams). */
export type StaticVideoStep=Steps['scoped'];
/** Configurations of the activation parser (timed planner, actors, timed executor). */
export type TimedVideoStep=Steps['timed'];
export type VideoOperatorName=Operator['name'];
/** Runtime pseudo nodes of the timed planner ('source', 'sink'; '#ptsfloor' cannot match the name pattern); never operator names. */
const reserved=new Set(['source','sink']),roles:readonly VideoOperatorRole[]=['identity','fanout','sink','resize','frame','join','retime','select','rate','transition'],sized:readonly VideoOperatorRole[]=['resize','frame','join','rate','transition'],frameMembers=['bypass','frame','stageFields','actorFrame','instance','dynamicOutputFormats','padGeometry','padFrame'] as const;
const roleRules:Readonly<Record<VideoOperatorRole,readonly VideoExecutionPath[]>>={identity:videoExecutionPaths,fanout:['graph','stream','actor','timed'],sink:['graph','stream','actor','timed'],resize:videoExecutionPaths,frame:videoExecutionPaths,join:['graph','stream','actor','timed'],retime:['actor','timed'],select:['actor','timed'],rate:['actor','timed'],transition:['actor','timed']};
/** Every flag must have the members its role needs on that path; failures name the descriptor. */
export function validateVideoOperator(op:VideoOperatorDescriptor):void{
 const invalid=(reason:string)=>{throw new Error(`Invalid video operator descriptor ${String(op.name)}: ${reason}`);};
 if(typeof op.name!=='string'||!/^[A-Za-z0-9_]{1,64}$/.test(op.name)||reserved.has(op.name))invalid('name');
 if(!roles.includes(op.role))invalid('role');
 if(!Array.isArray(op.paths)||new Set(op.paths).size!==op.paths.length||op.paths.some(path=>!videoExecutionPaths.includes(path)))invalid('paths');
 for(const path of op.paths){
  if(!roleRules[op.role].includes(path))invalid(`role ${op.role} is not executable on ${path}`);
  const scoped=path==='linear'||path==='graph'||path==='stream';
  if(scoped?!op.parse:!op.parse&&!op.parseTimed)invalid(`no parser for ${path}`);
  if(op.role==='frame'&&!op.frame&&!(op.instance&&(path==='actor'||path==='timed'))&&(path!=='actor'||!op.actorFrame))invalid(`no frame function for ${path}`);
  if(op.role==='join'&&(!op.combine&&!op.joinInstance&&!(op.frameSyncLayout&&op.syncInstance)||!op.geometry))invalid(`no join functions for ${path}`);
  if(op.role==='resize'&&!op.geometry)invalid(`no resize geometry for ${path}`);
  if(op.role==='select'&&!op.selector)invalid(`no selector for ${path}`);
  if(op.role==='rate'&&(!op.rateClock||!op.rateConverter))invalid(`no rate converter for ${path}`);
  if(op.role==='transition'&&(!op.transitionClock||!op.transition||!op.geometry))invalid(`no transition functions for ${path}`);
  // Replay streams compile with the frame-graph planner.
  if(path==='stream'&&!op.paths.includes('graph'))invalid('stream requires graph');
 }
 // Members outside their role would run on some paths and not others.
 if((op.geometry||op.timedGeometry)&&!sized.includes(op.role))invalid(`role ${op.role} keeps its input geometry`);
 for(const member of frameMembers)if(op[member]&&op.role!=='frame')invalid(`${member} needs role frame`);
 if(op.outputFormats&&op.role!=='frame'&&op.role!=='join')invalid('outputFormats needs role frame or join');
 if(op.dynamicOutputFormats&&op.outputFormats)invalid('dynamicOutputFormats replaces outputFormats');
 // Several output pads read per-pad sizes and frames; the scoped linear path runs pad 0 only.
 if((op.padGeometry===undefined)!==(op.padFrame===undefined)||op.padFrame&&(!op.frame||!op.geometry||op.instance||op.actorFrame||op.bypass))invalid('padGeometry and padFrame need each other, frame and geometry, and no instance, actorFrame or bypass');
 // Rate operators may refuse a negotiated format they cannot generate frames in (tpad add mode), transitions a format a
 // kernel cannot reproduce (xfade fadegrays outside GBRP).
 if(op.validate&&op.role!=='frame'&&op.role!=='rate'&&op.role!=='transition')invalid('validate needs role frame or rate');
 if(op.unbounded&&op.role!=='rate')invalid('unbounded needs role rate');
 if(op.generates&&op.role!=='rate')invalid('generates needs role rate');
 if(op.buffersInput&&op.role!=='rate')invalid('buffersInput needs role rate');
 if(op.unboundedOption!==undefined&&!op.unbounded)invalid('unboundedOption needs unbounded');
 if(op.combine&&op.role!=='join')invalid('combine needs role join');
 for(const member of ['padFormats','framesync','primaryClock','joinInstance','joinSync','inputFormats','frameSyncLayout','syncInstance'] as const)if(op[member]!==undefined&&op.role!=='join')invalid(`${member} needs role join`);
 // joinSync (per-input profile with its own output clock) and framesync/primaryClock/padFormats are separate synchronization models.
 if(op.joinSync!==undefined&&(op.framesync!==undefined||op.primaryClock!==undefined||op.padFormats!==undefined))invalid('joinSync excludes framesync, primaryClock and padFormats');
 if(op.framesync!==undefined&&(!Array.isArray(op.framesync)||op.framesync.some(input=>!Number.isInteger(input.sync)||input.sync<0||![input.before,input.after].every(mode=>mode==='stop'||mode==='null'||mode==='infinity'))))invalid('framesync');
 // frameSyncLayout/syncInstance (framesync-core port, psnr and ssim) is a third synchronization model.
 if((op.frameSyncLayout||op.syncInstance)&&(op.role!=='join'||!op.frameSyncLayout||!op.syncInstance||op.combine||op.joinInstance||op.framesync!==undefined||op.primaryClock!==undefined||op.joinSync!==undefined||op.padFormats!==undefined))invalid('frameSyncLayout and syncInstance need each other, role join and no other join synchronization');
 if(op.selector&&op.role!=='select')invalid('selector needs role select');
 if((op.rateClock||op.rateConverter)&&op.role!=='rate')invalid('rate converter needs role rate');
 if((op.transitionClock||op.transition)&&op.role!=='transition')invalid('transition functions need role transition');
 // Transitions keep per-instance state across both inputs and answer no command.
 if(op.role==='transition'&&(op.refusesCommands!==true||op.chainOnly))invalid('role transition needs refusesCommands and no chainOnly');
 // Rate operators change the clock of everything downstream; they are proven on single chains only and answer no command.
 if(op.role==='rate'&&(op.chainOnly!==true||op.refusesCommands!==true))invalid('role rate needs chainOnly and refusesCommands');
 if(op.chainOnly!==undefined&&(typeof op.chainOnly!=='boolean'||op.chainOnly&&op.paths.some(path=>path!=='actor'&&path!=='timed')))invalid('chainOnly needs the actor or timed paths only');
 // The scoped paths keep no per-node state: a descriptor with instance runs frame there.
 if(op.instance&&!op.frame&&op.paths.some(path=>path!=='actor'&&path!=='timed'))invalid('instance needs the actor or timed paths only');
 if(op.refusesCommands!==undefined&&typeof op.refusesCommands!=='boolean')invalid('refusesCommands');
 if(!Array.isArray(op.examples)||!op.examples.length||op.examples.some(example=>typeof example!=='string'||!example))invalid('examples');
}
const table=new Map<string,VideoOperatorDescriptor>();
for(const op of videoOperators as readonly VideoOperatorDescriptor[]){validateVideoOperator(op);if(table.has(op.name))throw new Error('Duplicated video operator '+op.name);table.set(op.name,op);}
/** Registry lookup; prototype names such as constructor are never operators. */
export function videoOperator(name:string):VideoOperatorDescriptor|undefined{return table.get(name);}
export function supportsVideoPath(name:string,path:VideoExecutionPath):boolean{return table.get(name)?.paths.includes(path)===true;}
/** Unknown names and registered operators without this path fail explicitly. */
export function requireVideoPath(name:string,path:VideoExecutionPath,failure?:(name:string)=>Error):VideoOperatorDescriptor{
 const op=table.get(name);if(!op?.paths.includes(path))throw failure?failure(name):new Error(`Video filter ${name} is not implemented for ${path} execution`);return op;
}
/** Operators proven only on single-input, single-output timed chains: select and rate operators and chainOnly descriptors. */
export function chainOnlyVideoOperator(name:string):boolean{const op=table.get(name);return op!==undefined&&(op.role==='select'||op.role==='rate'||op.chainOnly===true);}
