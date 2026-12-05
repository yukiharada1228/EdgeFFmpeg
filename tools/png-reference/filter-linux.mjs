import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const digest=value=>createHash('sha256').update(value).digest('hex');
const canonical=value=>JSON.stringify(value,(_,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
/** Linux containers share the host kernel. It is recorded, not a linked build
 * input. Every other metadata field remains part of the exact pin identity. */
export function linuxPngFilterIdentity(metadata){if(!metadata||metadata.schemaVersion!==2||metadata.recipe!=='png-filter-linux-static-zlib-v1'||metadata.platform!=='linux'||metadata.arch!=='x64'||typeof metadata.osBuild!=='string'||!metadata.osBuild)throw Error('Invalid Linux PNG profile metadata');const {osBuild,...identity}=metadata;return canonical(identity);}
export function validateLinuxPngFilterMetadata(root,metadata,pin){
 if(linuxPngFilterIdentity(metadata)!==linuxPngFilterIdentity(pin))throw Error('Linux PNG reference metadata differs from reviewed pin');
 const lock=JSON.parse(readFileSync(join(root,'compat/upstream.lock.json'))),container=JSON.parse(readFileSync(join(root,'compat/reference-container.lock.json'))),zlib=JSON.parse(readFileSync(join(root,'tools/codecs/zlib/inputs.json'))),recipe=join(root,'tools/upstream-build/png-filter-linux.mjs');
 if(pin.commit!==lock.commit||pin.containerImage!==container.image||pin.recipeSha256!==digest(readFileSync(recipe))||pin.sdkZlib!==null||pin.reproducibleToolchainPinned!==false||pin.zlib?.join(',')!==[zlib.version,zlib.version].join(',')||pin.zlibInputs?.archiveSha256!==zlib.archiveSha256||!/^[a-f0-9]{64}$/.test(pin.zlibInputs?.staticLibrarySha256??''))throw Error('Linux PNG pinned source/toolchain provenance differs');
 const names=Object.keys(pin.artifacts??{}).sort();if(canonical(names)!==canonical(['ffmpeg','ffprobe','zlib-version'])||Object.values(pin.artifacts).some(hash=>!/^[a-f0-9]{64}$/.test(hash)))throw Error('Invalid Linux PNG artifact identity');
 const paths=['/lib/x86_64-linux-gnu/libc.so.6','/lib/x86_64-linux-gnu/libm.so.6','/lib64/ld-linux-x86-64.so.2'];if(canonical(Object.keys(pin.runtimeLibraries??{}).sort())!==canonical(paths.sort())||Object.values(pin.runtimeLibraries).some(hash=>!/^[a-f0-9]{64}$/.test(hash))||!Array.isArray(pin.dynamicDependencies)||pin.dynamicDependencies.some(line=>typeof line!=='string'||line.includes('libz.so')))throw Error('Invalid Linux PNG runtime library provenance');
 const plan=JSON.parse(execFileSync(process.execPath,[recipe,'--root',root,'--plan'],{encoding:'utf8'}));if(!plan.profiles.some(profile=>canonical(profile.flags)===canonical(pin.flags)&&pin.purpose===`Auxiliary PNG ${profile.kind} oracle; canonical reference unchanged`))throw Error('Linux PNG configure flags differ from stable recipe');
}
/** Full normal-path verification, without discovery replacement helpers. */
export function verifyLinuxPngFilterReference(root,directory,pin,kind){
 if(kind!=='filter'||pin.purpose!==`Auxiliary PNG ${kind} oracle; canonical reference unchanged`)throw Error('Linux PNG reference profile kind differs');
 const metadata=JSON.parse(readFileSync(join(directory,'build-metadata.json')));validateLinuxPngFilterMetadata(root,metadata,pin);
 const container=JSON.parse(readFileSync(join(root,'compat/reference-container.lock.json')));
 if(process.platform!=='linux'||process.arch!=='x64'||process.env.EDGEFFMPEG_CONTAINER_IMAGE!==container.image)throw Error('Linux PNG reference requires the locked Linux x86_64 container runtime');
 const hash=path=>digest(readFileSync(path));
 for(const [name,expected]of Object.entries(pin.artifacts)){const file=join(directory,name);if(!existsSync(file)||hash(file)!==expected)throw Error('Linux PNG reference artifact differs: '+name);const header=readFileSync(file).subarray(0,64);if(header.length<64||header.toString('ascii',0,4)!=='\x7fELF'||header[4]!==2||header[5]!==1||header.readUInt16LE(18)!==62)throw Error('Linux PNG reference is not ELF64 x86_64');}
 if(hash(join(root,'.build/png-filter-native-zlib/lib/libz.a'))!==pin.zlibInputs.staticLibrarySha256)throw Error('Linux PNG static zlib differs');
 for(const [path,expected]of Object.entries(pin.runtimeLibraries))if(!existsSync(path)||hash(path)!==expected)throw Error('Linux PNG runtime library differs: '+path);
 const dependencies=execFileSync('ldd',[join(directory,'ffmpeg')],{encoding:'utf8'}).trim().split('\n').map(line=>line.trim().replace(/\s+\(0x[0-9a-f]+\)$/i,''));if(canonical(dependencies)!==canonical(pin.dynamicDependencies))throw Error('Linux PNG loaded dependencies differ');
 if(execFileSync(join(directory,'zlib-version'),[],{encoding:'utf8'}).trim()!==pin.zlib.join('\n')||execFileSync(join(directory,'ffmpeg'),['-version'],{encoding:'utf8'})!==pin.version)throw Error('Linux PNG runtime versions differ');const binary=join(directory,'ffmpeg'),demuxers=execFileSync(binary,['-hide_banner','-demuxers'],{encoding:'utf8'}),protocols=execFileSync(binary,['-hide_banner','-protocols'],{encoding:'utf8'});const filters=execFileSync(binary,['-hide_banner','-filters'],{encoding:'utf8'});for(const flag of pin.flags.filter(value=>value.startsWith('--enable-filter='))){const name=flag.slice('--enable-filter='.length);if(!new RegExp('^ [A-Z.]{2,3} +'+name+' +','m').test(filters))throw Error('Linux PNG filter oracle lacks actual filter '+name);}if(!/^ D\s+png_pipe\s/m.test(demuxers)||!/^ D\s+image2pipe\s/m.test(demuxers)||!/^  file$/m.test(protocols))throw Error('Linux PNG filter oracle lacks required transport');return binary;
}
