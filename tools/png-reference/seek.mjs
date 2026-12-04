import {verifyLinuxPngSeekReference} from './seek-linux.mjs';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {localReferenceIdentity} from '../differential-runner/reference-identity.mjs';
export const pngSeekFlags=Object.freeze(['--disable-autodetect','--disable-doc','--disable-debug','--disable-x86asm','--disable-everything','--enable-zlib','--enable-decoder=png','--enable-encoder=rawvideo','--enable-parser=png','--enable-demuxer=image2pipe','--enable-muxer=rawvideo','--enable-protocol=pipe','--enable-filter=null','--enable-filter=format','--enable-filter=scale','--enable-encoder=png','--enable-muxer=framecrc','--enable-muxer=image2pipe','--enable-demuxer=rawvideo','--enable-decoder=rawvideo','--enable-demuxer=image_png_pipe','--enable-protocol=file']);
const pinsFile='compat/png-seek-reference-pins.json',directory='.build/png-seek-reference',names=['ffmpeg','ffprobe','zlib-version'];
export function hasPngSeekReference(root=process.cwd()){const pins=JSON.parse(readFileSync(resolve(root,pinsFile),'utf8'));return pins.schemaVersion===1&&Object.hasOwn(pins.platforms,process.platform+'-'+process.arch);}
/** New transport profile is reviewed separately; no fallback to a pipe-only oracle. */
export function validatePngSeekMetadata(pin,metadata,commit,host){
 if(!pin||pin.schemaVersion!==1||pin.platform!==host.platform||pin.arch!==host.arch||host.platform!=='darwin'||host.arch!=='arm64')throw Error('No reviewed PNG seek profile for this platform');
 if(pin.commit!==commit||pin.purpose!=='Auxiliary PNG seek oracle; existing references are unchanged'||JSON.stringify(pin.flags)!==JSON.stringify(pngSeekFlags))throw Error('PNG seek profile identity differs');
 if(Object.keys(pin.artifacts??{}).sort().join()!==[...names].sort().join()||names.some(name=>!/^[a-f0-9]{64}$/.test(pin.artifacts[name])))throw Error('PNG seek artifact declarations differ');
 if(!pin.sdkZlib||typeof pin.sdkZlib.path!=='string'||!/^[a-f0-9]{64}$/.test(pin.sdkZlib.sha256)||!Array.isArray(pin.zlib)||pin.zlib.length!==2||pin.zlib[0]!==pin.zlib[1]||typeof pin.osBuild!=='string')throw Error('PNG seek runtime declarations differ');
 if(JSON.stringify(pin)!==JSON.stringify(metadata))throw Error('PNG seek metadata differs from reviewed pin');
}
export function verifyPngSeekReference(root=process.cwd()){
 root=resolve(root);localReferenceIdentity(root);const pins=JSON.parse(readFileSync(resolve(root,pinsFile),'utf8'));if(pins.schemaVersion!==1)throw Error('Invalid PNG seek pin schema');const pin=pins.platforms[process.platform+'-'+process.arch];if(!pin)throw Error('No reviewed PNG seek reference for this platform');
 if(process.platform==='linux')return verifyLinuxPngSeekReference(root,resolve(root,directory),pin,'seek');
 const metadata=JSON.parse(readFileSync(resolve(root,directory,'build-metadata.json'),'utf8')),lock=JSON.parse(readFileSync(resolve(root,'compat/upstream.lock.json'),'utf8'));validatePngSeekMetadata(pin,metadata,lock.commit,{platform:process.platform,arch:process.arch});
 const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');for(const name of names)if(hash(resolve(root,directory,name))!==pin.artifacts[name])throw Error('PNG seek artifact differs: '+name);
 if(hash(pin.sdkZlib.path)!==pin.sdkZlib.sha256||execFileSync('sw_vers',['-buildVersion'],{encoding:'utf8'}).trim()!==pin.osBuild||execFileSync(resolve(root,directory,'zlib-version'),[],{encoding:'utf8'}).trim()!==pin.zlib.join('\n'))throw Error('PNG seek runtime dependency differs');const binary=resolve(root,directory,'ffmpeg'),demuxers=execFileSync(binary,['-hide_banner','-demuxers'],{encoding:'utf8'}),protocols=execFileSync(binary,['-hide_banner','-protocols'],{encoding:'utf8'});if(!/^ D\s+png_pipe\s/m.test(demuxers)||!/^ D\s+image2pipe\s/m.test(demuxers)||!/^  file$/m.test(protocols))throw Error('PNG seek oracle lacks required demuxer or file protocol');return binary;
}
if(process.argv[1]&&resolve(process.argv[1])===resolve(import.meta.filename)){if(process.argv.length!==2)throw Error('PNG seek verification has no bypass options');console.log('Verified PNG seek reference: '+verifyPngSeekReference());}
