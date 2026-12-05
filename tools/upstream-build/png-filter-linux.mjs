import {pngFilterNames} from '../png-reference/filter.mjs';
import {readFileSync,writeFileSync,mkdirSync,copyFileSync,cpSync,rmSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const args=process.argv.slice(2),rootAt=args.indexOf('--root'),root=rootAt<0?resolve(import.meta.dirname,'../..'):resolve(args[rootAt+1]??''),planOnly=args.includes('--plan');
if(rootAt>=0&&!args[rootAt+1])throw Error('--root needs a repository directory');
const lock=JSON.parse(readFileSync(join(root,'compat/upstream.lock.json'))),zlib=JSON.parse(readFileSync(join(root,'tools/codecs/zlib/inputs.json'))),container=JSON.parse(readFileSync(join(root,'compat/reference-container.lock.json'))),stage=join(root,'.build/png-filter-native-zlib'),source=join(root,'upstream/ffmpeg'),archive=join(root,`.build/vendor/zlib-${zlib.version}.tar.gz`),zlibSource=join(root,`.build/vendor/zlib-${zlib.version}`);
const shared=['--disable-autodetect','--disable-doc','--disable-debug','--disable-x86asm','--disable-everything','--enable-zlib','--cc=cc','--enable-decoder=png','--enable-encoder=rawvideo','--enable-parser=png','--enable-demuxer=image2pipe','--enable-muxer=rawvideo','--enable-protocol=pipe','--enable-filter=null','--enable-filter=format','--enable-filter=scale','--extra-cflags=-I../png-filter-native-zlib/include','--extra-ldflags=-L../png-filter-native-zlib/lib'],profiles=[['filter','.build/png-filter-reference',['--enable-encoder=png','--enable-muxer=framecrc','--enable-muxer=image2pipe','--enable-demuxer=rawvideo','--enable-decoder=rawvideo','--enable-demuxer=image_png_pipe','--enable-protocol=file',...pngFilterNames.filter(name=>!['null','format','scale'].includes(name)).map(name=>'--enable-filter='+name)]]];
const plan={schemaVersion:1,commit:lock.commit,containerImage:container.image,zlib:{version:zlib.version,source:zlib.source,archiveSha256:zlib.archiveSha256},profiles:profiles.map(([kind,directory,extra])=>({kind,directory,flags:[...shared,...extra]})),canonicalReferenceModified:false,reviewedPinsModified:false};
if(planOnly){console.log(JSON.stringify(plan,null,2));process.exit(0);}
if(process.platform!=='linux'||process.arch!=='x64')throw Error('PNG Linux auxiliary stable build requires Linux x86_64; real-hardware provenance is established separately by the CI job');
if(process.env.EDGEFFMPEG_CONTAINER_IMAGE!==container.image)throw Error('PNG Linux auxiliary stable build requires the locked reference container image');
const sha=path=>createHash('sha256').update(readFileSync(path)).digest('hex'),run=(command,parameters,cwd=root,options={})=>execFileSync(command,parameters,{cwd,encoding:'utf8',maxBuffer:16777216,...options});
if(run('git',['rev-parse','HEAD'],source).trim()!==lock.commit||run('git',['status','--porcelain','--untracked-files=no'],source).trim())throw Error('PNG Linux stable build requires clean pinned upstream');
if(sha(archive)!==zlib.archiveSha256)throw Error('Pinned zlib archive differs');
// Reuse the existing offline source verifier rather than trusting an extracted directory.
run('python3',['-B','-c','import importlib.util,sys;from pathlib import Path;p=Path(sys.argv[1]);s=importlib.util.spec_from_file_location("edge_zlib_recipe",p);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);m.verify_source(Path(sys.argv[2]),Path(sys.argv[3]))',join(root,'tools/codecs/zlib/build.py'),zlibSource,archive]);
mkdirSync(join(stage,'include'),{recursive:true});mkdirSync(join(stage,'lib/pkgconfig'),{recursive:true});
const zlibBuildSource=join(stage,'source');rmSync(zlibBuildSource,{recursive:true,force:true});cpSync(zlibSource,zlibBuildSource,{recursive:true});
run('cmake',['-S',zlibBuildSource,'-B',join(stage,'build'),'-DCMAKE_BUILD_TYPE=Release','-DCMAKE_POSITION_INDEPENDENT_CODE=ON'],root,{stdio:'inherit'});
run('cmake',['--build',join(stage,'build'),'--target','zlibstatic','--clean-first','--parallel','4'],root,{stdio:'inherit'});
for(const [from,to]of [[join(zlibSource,'zlib.h'),join(stage,'include/zlib.h')],[join(stage,'build/zconf.h'),join(stage,'include/zconf.h')],[join(stage,'build/libz.a'),join(stage,'lib/libz.a')]])copyFileSync(from,to);
writeFileSync(join(stage,'lib/pkgconfig/zlib.pc'),`prefix=${stage}\nlibdir=\${prefix}/lib\nincludedir=\${prefix}/include\nName: zlib\nDescription: Reviewed zlib source for auxiliary PNG stable build\nVersion: ${zlib.version}\nLibs: -L\${libdir} -lz\nCflags: -I\${includedir}\n`);
const environment={...process.env,PKG_CONFIG_LIBDIR:join(stage,'lib/pkgconfig'),PKG_CONFIG_PATH:''},compiler=run('cc',['--version']),kernel=run('uname',['-r']).trim();
for(const profile of plan.profiles){const directory=join(root,profile.directory);rmSync(directory,{recursive:true,force:true});mkdirSync(directory,{recursive:true});
 run(join(source,'configure'),profile.flags,directory,{env:environment,stdio:'inherit'});run('make',['-j4'],directory,{env:environment,stdio:'inherit'});
 writeFileSync(join(directory,'zlib-version.c'),'#include <stdio.h>\n#include <zlib.h>\nint main(void){puts(ZLIB_VERSION);puts(zlibVersion());return 0;}\n');run('cc',[join(directory,'zlib-version.c'),'-I'+join(stage,'include'),join(stage,'lib/libz.a'),'-o',join(directory,'zlib-version')]);
 const dependencies=run('ldd',[join(directory,'ffmpeg')]);const runtimeLibraries=Object.fromEntries(dependencies.split('\n').map(line=>line.match(/(?:=>\s+)?(\/[^\s()]+)/)?.[1]).filter(Boolean).map(path=>[path,sha(path)]));if(/libz\.so/.test(dependencies))throw Error('PNG Linux auxiliary oracle unexpectedly links host dynamic zlib');
 const versions=run(join(directory,'zlib-version'),[]).trim().split('\n');if(versions.length!==2||versions.some(value=>value!==zlib.version))throw Error('PNG Linux auxiliary zlib version differs');
 const metadata={schemaVersion:2,recipe:'png-filter-linux-static-zlib-v1',recipeSha256:sha(import.meta.filename),purpose:`Auxiliary PNG ${profile.kind} oracle; canonical reference unchanged`,commit:lock.commit,platform:process.platform,arch:process.arch,flags:profile.flags,compiler,osBuild:kernel,sdkZlib:null,zlib:versions,artifacts:Object.fromEntries(['ffmpeg','ffprobe','zlib-version'].map(name=>[name,sha(join(directory,name))])),version:run(join(directory,'ffmpeg'),['-version']),containerImage:container.image,zlibInputs:{archiveSha256:zlib.archiveSha256,staticLibrarySha256:sha(join(stage,'lib/libz.a'))},runtimeLibraries,dynamicDependencies:dependencies.trim().split('\n').map(line=>line.trim().replace(/\s+\(0x[0-9a-f]+\)$/i,'')),reproducibleToolchainPinned:false};
 writeFileSync(join(directory,'build-metadata.json'),JSON.stringify(metadata,null,2)+'\n');
}
if(run('git',['status','--porcelain','--untracked-files=no'],source).trim())throw Error('Pinned upstream changed during auxiliary stable build');
mkdirSync(join(root,'.build/png-filter-linux-stable'),{recursive:true});writeFileSync(join(root,'.build/png-filter-linux-stable/plan.json'),JSON.stringify(plan,null,2)+'\n');
console.log('PNG auxiliary stable build complete. No reviewed platform pin or conformance status was updated.');
