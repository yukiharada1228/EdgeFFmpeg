import {verifyLinuxPngFilterReference} from './filter-linux.mjs';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {localReferenceIdentity} from '../differential-runner/reference-identity.mjs';
export const pngFilterNames=Object.freeze(['null', 'format', 'scale', 'copy', 'hflip', 'vflip', 'transpose', 'negate', 'lut', 'split', 'nullsink', 'hstack', 'vstack', 'crop', 'setsar', 'setdar', 'setpts', 'il', 'field', 'epx', 'swapuv', 'limiter', 'pixelize', 'shuffleplanes', 'chromashift', 'erosion', 'dilation', 'deflate', 'inflate', 'fillborders']);
export const pngFilterFlags=Object.freeze([...['--disable-autodetect','--disable-doc','--disable-debug','--disable-x86asm','--disable-everything','--enable-zlib','--enable-decoder=png','--enable-encoder=rawvideo','--enable-parser=png','--enable-demuxer=image2pipe','--enable-muxer=rawvideo','--enable-protocol=pipe','--enable-filter=null','--enable-filter=format','--enable-filter=scale','--enable-encoder=png','--enable-muxer=framecrc','--enable-muxer=image2pipe','--enable-demuxer=rawvideo','--enable-decoder=rawvideo','--enable-demuxer=image_png_pipe','--enable-protocol=file'],...pngFilterNames.filter(name=>!['null','format','scale'].includes(name)).map(name=>'--enable-filter='+name)]);
const pinsFile='compat/png-filter-reference-pins.json',directory='.build/png-filter-reference',names=['ffmpeg','ffprobe','zlib-version'];
export function verifyFilterAvailability(binary){
 const filters=execFileSync(binary,['-hide_banner','-filters'],{encoding:'utf8'});
 for(const name of pngFilterNames)if(!new RegExp('^ [A-Z.]{2,3} +'+name+' +','m').test(filters))throw Error('PNG filter oracle lacks actual filter '+name);
}
export function hasPngFilterReference(root=process.cwd()){const pins=JSON.parse(readFileSync(resolve(root,pinsFile),'utf8'));return pins.schemaVersion===1&&Object.hasOwn(pins.platforms,process.platform+'-'+process.arch);}
/** New transport profile is reviewed separately; no fallback to a pipe-only oracle. */
export function validatePngFilterMetadata(pin,metadata,commit,host){
 if(!pin||pin.schemaVersion!==1||pin.platform!==host.platform||pin.arch!==host.arch||host.platform!=='darwin'||host.arch!=='arm64')throw Error('No reviewed PNG filter profile for this platform');
 if(pin.commit!==commit||pin.purpose!=='Auxiliary PNG filter oracle; existing references are unchanged'||JSON.stringify(pin.flags)!==JSON.stringify(pngFilterFlags))throw Error('PNG filter profile identity differs');
 if(Object.keys(pin.artifacts??{}).sort().join()!==[...names].sort().join()||names.some(name=>!/^[a-f0-9]{64}$/.test(pin.artifacts[name])))throw Error('PNG filter artifact declarations differ');
 if(!pin.sdkZlib||typeof pin.sdkZlib.path!=='string'||!/^[a-f0-9]{64}$/.test(pin.sdkZlib.sha256)||!Array.isArray(pin.zlib)||pin.zlib.length!==2||pin.zlib[0]!==pin.zlib[1]||typeof pin.osBuild!=='string')throw Error('PNG filter runtime declarations differ');
 if(typeof pin.compiler!=='string'||!pin.compiler||typeof pin.version!=='string'||!pin.version.startsWith('ffmpeg version')||pin.reproducibleToolchainPinned!==false)throw Error('PNG filter compiler/build declarations differ');
 if(JSON.stringify(pin)!==JSON.stringify(metadata))throw Error('PNG filter metadata differs from reviewed pin');
}
export function verifyPngFilterReference(root=process.cwd()){
 root=resolve(root);localReferenceIdentity(root);const pins=JSON.parse(readFileSync(resolve(root,pinsFile),'utf8'));if(pins.schemaVersion!==1)throw Error('Invalid PNG filter pin schema');const pin=pins.platforms[process.platform+'-'+process.arch];if(!pin)throw Error('No reviewed PNG filter reference for this platform');
 if(process.platform==='linux'){const binary=verifyLinuxPngFilterReference(root,resolve(root,directory),pin,'filter');verifyFilterAvailability(binary);return binary;}
 const metadata=JSON.parse(readFileSync(resolve(root,directory,'build-metadata.json'),'utf8')),lock=JSON.parse(readFileSync(resolve(root,'compat/upstream.lock.json'),'utf8'));validatePngFilterMetadata(pin,metadata,lock.commit,{platform:process.platform,arch:process.arch});
 const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');for(const name of names){const file=resolve(root,directory,name);if(hash(file)!==pin.artifacts[name])throw Error('PNG filter artifact differs: '+name);const bytes=readFileSync(file);if(bytes.length<32||bytes.readUInt32LE(0)!==0xfeedfacf||bytes.readUInt32LE(4)!==0x100000c)throw Error('PNG filter artifact is not Mach-O64 arm64: '+name);}
 if(hash(pin.sdkZlib.path)!==pin.sdkZlib.sha256||execFileSync('sw_vers',['-buildVersion'],{encoding:'utf8'}).trim()!==pin.osBuild||execFileSync(resolve(root,directory,'zlib-version'),[],{encoding:'utf8'}).trim()!==pin.zlib.join('\n'))throw Error('PNG filter runtime dependency differs');const binary=resolve(root,directory,'ffmpeg'),demuxers=execFileSync(binary,['-hide_banner','-demuxers'],{encoding:'utf8'}),protocols=execFileSync(binary,['-hide_banner','-protocols'],{encoding:'utf8'});if(execFileSync(binary,['-version'],{encoding:'utf8'})!==pin.version)throw Error('PNG filter runtime version differs');verifyFilterAvailability(binary);if(!/^ D\s+png_pipe\s/m.test(demuxers)||!/^ D\s+image2pipe\s/m.test(demuxers)||!/^  file$/m.test(protocols))throw Error('PNG filter oracle lacks required demuxer or file protocol');return binary;
}
if(process.argv[1]&&resolve(process.argv[1])===resolve(import.meta.filename)){if(process.argv.length!==2)throw Error('PNG filter verification has no bypass options');console.log('Verified PNG filter reference: '+verifyPngFilterReference());}
