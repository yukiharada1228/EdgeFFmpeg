import {readFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {localReferenceIdentity} from '../differential-runner/reference-identity.mjs';
import {verifyLinuxPngReference} from './linux.mjs';
export const pngProfiles=Object.freeze({decoder:Object.freeze({pins:'compat/png-reference-pins.json',directory:'.build/png-reference',command:'reference:png'}),cli:Object.freeze({pins:'compat/png-cli-reference-pins.json',directory:'.build/png-cli-reference',command:'reference:png:cli'}),encoder:Object.freeze({pins:'compat/png-encoder-reference-pins.json',directory:'.build/png-encoder-reference',command:'reference:png:encoder'})});
function descriptor(kind){if(!Object.hasOwn(pngProfiles,kind))throw Error('Unknown auxiliary PNG profile: '+kind);return pngProfiles[kind];}
export function hasPngProfile(root,kind){const p=descriptor(kind),pins=JSON.parse(readFileSync(join(root,p.pins)));return Object.hasOwn(pins.platforms,process.platform+'-'+process.arch);}
/** Deliberately uncached: bootstrap verifies every output again after a build. */
export function verifyPngProfile(root,kind){
 root=resolve(root);const p=descriptor(kind),pins=JSON.parse(readFileSync(join(root,p.pins))),platform=process.platform+'-'+process.arch,pin=pins.platforms[platform],directory=join(root,p.directory),binary=join(directory,'ffmpeg');localReferenceIdentity(root);
 if(pins.schemaVersion!==1)throw Error('Invalid PNG reference pins schema');
 if(!pin)throw Error('No reviewed auxiliary PNG '+kind+' reference pin for '+platform);if(!existsSync(join(directory,'build-metadata.json')))throw Error('PNG auxiliary oracle missing; run npm run '+p.command);
 if(process.platform==='linux')return verifyLinuxPngReference(root,directory,pin,kind);
 const metadata=JSON.parse(readFileSync(join(directory,'build-metadata.json'))),lock=JSON.parse(readFileSync(join(root,'compat/upstream.lock.json'))),hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
 if(pins.schemaVersion!==1||pin.commit!==lock.commit||JSON.stringify(metadata)!==JSON.stringify(pin))throw Error('PNG reference metadata differs; run npm run '+p.command+' and review the profile');
 for(const [name,digest]of Object.entries(pin.artifacts))if(!/^[a-z-]+$/.test(name)||hash(join(directory,name))!==digest)throw Error('PNG reference artifact differs: '+name);
 if(pin.sdkZlib&&hash(pin.sdkZlib.path)!==pin.sdkZlib.sha256)throw Error('PNG reference SDK zlib differs');
 const build=process.platform==='darwin'?execFileSync('sw_vers',['-buildVersion'],{encoding:'utf8'}).trim():execFileSync('uname',['-r'],{encoding:'utf8'}).trim();
 if(build!==pin.osBuild||execFileSync(join(directory,'zlib-version'),[],{encoding:'utf8'}).trim()!==pin.zlib.join('\n'))throw Error('PNG reference runtime dependency differs');return binary;
}
if(process.argv[1]&&resolve(process.argv[1])===resolve(import.meta.filename)){const root=resolve(import.meta.dirname,'../..'),args=process.argv.slice(2);if(args.length!==0&&(args.length!==2||args[0]!=='--kind'||!Object.hasOwn(pngProfiles,args[1])))throw Error('Usage: node tools/png-reference/verify.mjs [--kind decoder|cli|encoder]');for(const kind of args.length?[args[1]]:Object.keys(pngProfiles))console.log('Verified PNG '+kind+': '+verifyPngProfile(root,kind));}
