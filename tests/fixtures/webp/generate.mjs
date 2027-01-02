// Regenerates the WebP fixtures and manifest.json. Run from the repository root:
//   node tests/fixtures/webp/generate.mjs [path/to/cwebp] [path/to/img2webp]
// The pinned reference (.build/reference/ffmpeg) has no WebP encoder, so the pictures are encoded by libwebp's cwebp and
// img2webp (Homebrew webp 1.6.0 was used for the committed files; another libwebp can produce other bitstreams, which
// is why the files are committed and the manifest pins their SHA-256). The sources are PAM images computed here. The
// chunk-level variants (raw and VP8L-compressed alpha with each filter method, ICCP/XMP/unknown chunks, skipped alpha,
// canvas mismatches, padding, concatenated pipes, EXIF and truncated files) are assembled from those encodes by this
// script. The tests decode every file with the pinned reference at test time and compare the outputs byte for byte.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
const cwebp=resolve(process.argv[2]??'/opt/homebrew/bin/cwebp'),img2webp=resolve(process.argv[3]??'/opt/homebrew/bin/img2webp'),out=resolve('tests/fixtures/webp');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
for(const file of readdirSync(out))if(/\.webp$/.test(file))rmSync(join(out,file));
const scratch=mkdtempSync(join(tmpdir(),'webp-fixtures-'));
const manifest={generator:'tests/fixtures/webp/generate.mjs',encoder:execFileSync(cwebp,['-version']).toString().trim().split('\n').join(', '),files:{}};
const note=(name,description)=>{manifest.files[name]={description};};

// ---- sources ----
let seed=0x9e3779b9;
const random=()=>{seed^=seed<<13;seed>>>=0;seed^=seed>>>17;seed^=seed<<5;seed>>>=0;return seed/4294967296;};
function pam(name,width,height,pixel){
  const data=Buffer.alloc(width*height*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){const [r,g,b,a]=pixel(x,y);data.set([r&255,g&255,b&255,a&255],(y*width+x)*4);}
  const file=join(scratch,name+'.pam');
  writeFileSync(file,Buffer.concat([Buffer.from(`P7\nWIDTH ${width}\nHEIGHT ${height}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`),data]));
  return file;
}
const clamp=value=>Math.max(0,Math.min(255,Math.round(value)));
const smooth=(x,y,w,h)=>[clamp(128+100*Math.sin(x/w*7)+20*Math.cos(y/9)),clamp(128+90*Math.cos((x+y)/h*5)),clamp(70+120*y/h)];
const sources={
  grad:pam('grad',64,48,(x,y)=>[x*4,y*5,(x+y)*3,x*y]),
  grad2:pam('grad2',64,48,(x,y)=>[255-x*4,y*3,x*y,200]),
  photo:pam('photo',160,120,(x,y)=>{const [r,g,b]=smooth(x,y,160,120),n=()=>(random()-0.5)*24;const d=Math.hypot(x-80,y-60);return [clamp(r+n()),clamp(g+n()),clamp(b+n()),clamp(255-d*2.6)];}),
  odd:pam('odd',97,61,(x,y)=>{const [r,g,b]=smooth(x,y,97,61);return [r,g,b,(x-48)**2/900+(y-30)**2/400<1?255:0];}),
  big:pam('big',400,300,(x,y)=>{const [r,g,b]=smooth(x,y,400,300),n=()=>(random()-0.5)*40,edge=((x>>5)+(y>>5))&1?40:0;return [clamp(r+n()+edge),clamp(g+n()),clamp(b+n()-edge),255];}),
  pal2:pam('pal2',75,33,(x,y)=>((x>>2)+(y>>1))%3===0?[250,20,20,255]:[10,10,200,255]),
  pal4:pam('pal4',61,29,(x,y)=>[[0,0,0,255],[255,255,255,255],[255,0,0,128],[0,255,0,0]][(x*x+y*3)%4]),
  pal11:pam('pal11',83,41,(x,y)=>{const i=((x>>3)+(y>>2)*3)%11;return [i*23,255-i*20,(i*71)&255,255];}),
  pal200:pam('pal200',120,90,(x,y)=>{const i=(x*7+y*13)%200;return [i,(i*3)&255,(i*11)&255,i<100?255:i];}),
  tiny:pam('tiny',1,1,()=>[12,200,99,77]),
  row:pam('row',300,1,x=>[x,255-x,x*3,255]),
  column:pam('column',1,77,(x,y)=>[y*3,40,200-y,255-y]),
  gray:pam('gray',50,50,(x,y)=>{const v=clamp(128+100*Math.sin((x+y)/6));return [v,v,v,255];}),
};

// ---- cwebp encodes ----
const encode=(name,source,args,description)=>{execFileSync(cwebp,['-quiet',...args,sources[source],'-o',join(out,name)]);note(name,description);};
encode('lossy.webp','grad',['-q','75','-noalpha'],'simple VP8 (lossy), 64x48');
encode('lossy-q0.webp','photo',['-q','0','-noalpha'],'quality 0 (strong loop filter)');
encode('lossy-q100.webp','photo',['-q','100','-noalpha','-m','6'],'quality 100, method 6');
encode('lossy-odd.webp','odd',['-q','60','-noalpha','-m','0'],'97x61, method 0');
encode('lossy-big.webp','big',['-q','80','-noalpha','-segments','4','-sns','100','-pass','4'],'400x300, four segments, spatial noise shaping');
encode('lossy-seg1.webp','big',['-q','40','-noalpha','-segments','1','-sns','0'],'one segment, no noise shaping');
encode('lossy-nofilter.webp','photo',['-q','70','-noalpha','-f','0'],'loop filter off');
encode('lossy-simple.webp','photo',['-q','50','-noalpha','-nostrong','-sharpness','7'],'simple loop filter, sharpness 7');
encode('lossy-strong.webp','photo',['-q','30','-noalpha','-strong','-f','100'],'strong loop filter at strength 100');
encode('lossy-text.webp','pal11',['-preset','text','-noalpha'],'text preset');
encode('lossy-tiny.webp','tiny',['-q','75','-noalpha'],'1x1');
encode('lossy-row.webp','row',['-q','75','-noalpha'],'300x1');
encode('lossy-column.webp','column',['-q','75','-noalpha'],'1x77');
encode('alpha.webp','grad',['-q','75'],'VP8X with ALPH (VP8L-compressed alpha, default fast filter)');
encode('alpha-photo.webp','photo',['-q','75','-alpha_filter','best'],'ALPH with the best filter');
encode('alpha-odd.webp','odd',['-q','60','-alpha_filter','fast'],'97x61 binary alpha');
encode('alpha-raw.webp','photo',['-q','75','-alpha_method','0'],'raw (uncompressed) ALPH data');
encode('alpha-raw-none.webp','odd',['-q','75','-alpha_method','0','-alpha_filter','none'],'raw ALPH data without filtering');
encode('alpha-none.webp','photo',['-q','75','-alpha_filter','none'],'compressed ALPH without filtering');
encode('alpha-q50.webp','photo',['-q','75','-alpha_q','50'],'quantized alpha levels');
encode('alpha-tiny.webp','tiny',['-q','75'],'1x1 with alpha');
encode('alpha-pal4.webp','pal4',['-q','75','-exact'],'four alpha levels, exact');
encode('lossless.webp','grad',['-lossless'],'VP8L, 64x48');
for(let z=0;z<=9;z+=3)encode(`lossless-photo-z${z}.webp`,'photo',['-z',String(z)],`VP8L photo, lossless preset ${z}`);
encode('lossless-big.webp','big',['-lossless','-m','6','-q','100'],'400x300 VP8L, method 6 (entropy image, colour cache)');
encode('lossless-big-fast.webp','big',['-lossless','-m','0','-q','0'],'400x300 VP8L, method 0');
encode('lossless-odd.webp','odd',['-lossless','-exact'],'97x61 VP8L with exact transparent pixels');
encode('lossless-near.webp','photo',['-lossless','-near_lossless','40'],'near-lossless preprocessing');
encode('lossless-pal2.webp','pal2',['-lossless'],'two colours (colour indexing, 8 pixels per byte)');
encode('lossless-pal4.webp','pal4',['-lossless','-exact'],'four colours (4 pixels per byte)');
encode('lossless-pal11.webp','pal11',['-lossless'],'11 colours (2 pixels per byte)');
encode('lossless-pal200.webp','pal200',['-lossless'],'200 colours (colour indexing without packing)');
encode('lossless-pal11-z9.webp','pal11',['-z','9'],'11 colours, lossless preset 9');
encode('lossless-graph.webp','pal200',['-lossless','-hint','graph'],'graph hint');
encode('lossless-tiny.webp','tiny',['-lossless'],'1x1 VP8L');
encode('lossless-row.webp','row',['-lossless'],'300x1 VP8L');
encode('lossless-column.webp','column',['-lossless'],'1x77 VP8L');
encode('lossless-gray.webp','gray',['-lossless'],'grey (subtract green)');

// ---- RIFF assembly ----
const chunks=file=>{const data=readFileSync(join(out,file)),list=[];for(let at=12;at+8<=data.length;){const size=data.readUInt32LE(at+4);list.push({type:data.toString('latin1',at,at+4),data:data.subarray(at+8,at+8+size)});at+=8+size+(size&1);}return list;};
const chunk=(type,data)=>{const head=Buffer.alloc(8);head.write(type,0,'latin1');head.writeUInt32LE(data.length,4);return Buffer.concat([head,data,data.length&1?Buffer.alloc(1):Buffer.alloc(0)]);};
const riff=(parts,junk=Buffer.alloc(0))=>{const body=Buffer.concat([Buffer.from('WEBP'),...parts]),head=Buffer.alloc(8);head.write('RIFF',0);head.writeUInt32LE(body.length,4);return Buffer.concat([head,body,junk]);};
const vp8x=(flags,width,height)=>{const data=Buffer.alloc(10);data[0]=flags;data.writeUIntLE(width-1,4,3);data.writeUIntLE(height-1,7,3);return chunk('VP8X',data);};
const write=(name,bytes,description)=>{writeFileSync(join(out,name),bytes);note(name,description);};
const lossyVp8=chunks('lossy-odd.webp').find(entry=>entry.type==='VP8 ').data;
// The alpha plane of the odd source, filtered with each method and stored raw or through a headerless VP8L stream.
const alphaPlane=(()=>{const data=readFileSync(sources.odd),body=data.subarray(data.indexOf('ENDHDR\n')+7),plane=Buffer.alloc(97*61);for(let i=0;i<plane.length;i++)plane[i]=body[i*4+3];for(let i=0;i<plane.length;i++)plane[i]=(plane[i]*((i%97)+3)/100+(i/97|0))&255;return plane;})();
function filterAlpha(plane,w,h,method){
  const out=Buffer.alloc(plane.length),at=(x,y)=>plane[y*w+x];
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    let pred;
    if(x===0&&y===0)pred=0;else if(y===0)pred=at(x-1,0);else if(x===0)pred=at(0,y-1);
    else if(method===1)pred=at(x-1,y);else if(method===2)pred=at(x,y-1);else if(method===3)pred=clamp(at(x-1,y)+at(x,y-1)-at(x-1,y-1));else pred=0;
    out[y*w+x]=(at(x,y)-(method===0?0:pred))&255;
  }
  return out;
}
function vp8lAlpha(residual,w,h,args){
  const file=join(scratch,'alpha-src.pam'),target=join(scratch,'alpha-src.webp'),data=Buffer.alloc(w*h*4);
  for(let i=0;i<w*h;i++)data.set([0,residual[i],0,255],i*4);
  writeFileSync(file,Buffer.concat([Buffer.from(`P7\nWIDTH ${w}\nHEIGHT ${h}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`),data]));
  execFileSync(cwebp,['-quiet','-lossless','-exact',...args,file,'-o',target]);
  const bytes=readFileSync(target);let at=12,stream=null;
  while(at+8<=bytes.length){const size=bytes.readUInt32LE(at+4);if(bytes.toString('latin1',at,at+4)==='VP8L')stream=bytes.subarray(at+8,at+8+size);at+=8+size+(size&1);}
  // The headerless alpha bitstream starts at the transform bits: drop the signature byte and the 32 size/flag bits.
  return stream.subarray(5);
}
const FILTERS=['none','horizontal','vertical','gradient'];
for(let method=0;method<4;method++){
  const residual=filterAlpha(alphaPlane,97,61,method);
  write(`synth-alpha-raw-${FILTERS[method]}.webp`,riff([vp8x(0x10,97,61),chunk('ALPH',Buffer.concat([Buffer.from([method<<2]),residual])),chunk('VP8 ',lossyVp8)]),`raw ALPH data with the ${FILTERS[method]} filter`);
  write(`synth-alpha-vp8l-${FILTERS[method]}.webp`,riff([vp8x(0x10,97,61),chunk('ALPH',Buffer.concat([Buffer.from([(method<<2)|1]),vp8lAlpha(residual,97,61,method===3?['-z','9']:[])])),chunk('VP8 ',lossyVp8)]),`VP8L-compressed ALPH data with the ${FILTERS[method]} filter`);
}
write('synth-alpha-reserved.webp',riff([vp8x(0x10,97,61),chunk('ALPH',Buffer.concat([Buffer.from([0xf0|(2<<2)]),filterAlpha(alphaPlane,97,61,2)])),chunk('VP8 ',lossyVp8)]),'ALPH header with the pre-processing and reserved bits set');
write('synth-alpha-skipped.webp',riff([vp8x(0x10,97,61),chunk('ALPH',Buffer.concat([Buffer.from([2]),alphaPlane])),chunk('VP8 ',lossyVp8)]),'ALPH with compression method 2 (skipped: yuv420p)');
write('synth-alpha-noflag.webp',riff([vp8x(0,97,61),chunk('ALPH',Buffer.concat([Buffer.from([0]),alphaPlane])),chunk('VP8 ',lossyVp8)]),'ALPH without the VP8X alpha flag');
write('synth-alpha-long.webp',riff([vp8x(0x10,97,61),chunk('ALPH',Buffer.concat([Buffer.from([4]),filterAlpha(alphaPlane,97,61,1),Buffer.from('extra bytes')])),chunk('VP8 ',lossyVp8)]),'raw ALPH data longer than the picture');
write('synth-alpha-after.webp',riff([vp8x(0x10,97,61),chunk('VP8 ',lossyVp8),chunk('ALPH',Buffer.concat([Buffer.from([0]),alphaPlane]))]),'ALPH after the VP8 chunk (ignored)');
write('synth-canvas-mismatch.webp',riff([vp8x(0,120,80),chunk('VP8 ',lossyVp8)]),'VP8X canvas larger than the VP8 picture');
const iccp=Buffer.alloc(131,7);iccp.write('fake icc profile');
write('synth-iccp-xmp.webp',riff([vp8x(0x24,97,61),chunk('ICCP',iccp),chunk('VP8 ',lossyVp8),chunk('XMP ',Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/"/>'))]),'ICCP (odd size, padded) and XMP chunks');
write('synth-unknown-chunks.webp',riff([chunk('ABCD',Buffer.from('odd')),chunk('VP8 ',lossyVp8),chunk('VP8L',chunks('lossless-tiny.webp')[0].data)]),'unknown chunk before the image and a second image chunk after it (ignored)');
write('synth-lossless-vp8x.webp',riff([vp8x(0x30,64,48),chunk('ICCP',iccp),chunk('VP8L',chunks('lossless.webp')[0].data)]),'VP8L in VP8X with ICCP');
write('synth-trailing-junk.webp',riff([chunk('VP8L',chunks('lossless-odd.webp')[0].data)],Buffer.from('trailing junk bytes')),'bytes after the RIFF chunk');
write('synth-exif.webp',riff([vp8x(0x08,97,61),chunk('VP8 ',lossyVp8),chunk('EXIF',Buffer.from('MM\0*\0\0\0\x08\0\0'))]),'EXIF chunk (refused: its orientation would be autorotated)');
const full=readFileSync(join(out,'lossless-photo-z3.webp'));
write('synth-truncated.webp',full.subarray(0,full.length>>1),'a VP8L file cut in half (RIFF size larger than the data)');
const cut=Buffer.from(full.subarray(0,full.length>>1));cut.writeUInt32LE(cut.length-8,4);cut.writeUInt32LE(cut.length-20,16);
write('synth-truncated-chunk.webp',cut,'a VP8L chunk cut in half with consistent RIFF and chunk sizes (bitstream overread)');
write('synth-no-image.webp',riff([vp8x(0,8,8),chunk('XMP ',Buffer.from('x'))]),'no image chunk');
write('synth-bad-signature.webp',riff([chunk('VP8L',Buffer.concat([Buffer.from([0x2e]),chunks('lossless.webp')[0].data.subarray(1)]))]),'VP8L with a wrong signature byte');
// Pipes: several pictures in one file (the webp parser splits them).
const cat=(name,files,description,junk=Buffer.alloc(0))=>write(name,Buffer.concat(files.flatMap(file=>[readFileSync(join(out,file)),junk])),description);
cat('pipe-lossless.webp',['lossless-photo-z0.webp','lossless-photo-z3.webp','lossless-photo-z6.webp','lossless-photo-z9.webp'],'four VP8L pictures of one size in a pipe');
cat('pipe-lossy.webp',['lossy-q0.webp','lossy-nofilter.webp','lossy-simple.webp'],'three VP8 pictures of one size in a pipe');
cat('pipe-junk.webp',['lossy-q0.webp','lossy-q100.webp'],'two VP8 pictures with junk after each (decoding errors for the junk-only packets)',Buffer.from('junk between pictures!'));
cat('pipe-mixed.webp',['lossy.webp','lossless.webp'],'a VP8 and a VP8L picture (the pixel format changes)');
// image2 sequences
for(let i=1;i<=3;i++)writeFileSync(join(out,`seq${String(i).padStart(3,'0')}.webp`),readFileSync(join(out,['alpha-photo.webp','alpha-raw.webp','alpha-none.webp'][i-1])));
for(let i=1;i<=3;i++)note(`seq${String(i).padStart(3,'0')}.webp`,'image2 sequence picture (yuva420p 160x120)');
// Animated files are refused (webp_anim).
execFileSync(img2webp,['-loop','0','-lossy','-d','80',sources.grad,'-d','120',sources.grad2,'-o',join(out,'animated.webp')]);note('animated.webp','animated WebP (ANIM/ANMF, refused)');
for(const name of Object.keys(manifest.files)){const bytes=readFileSync(join(out,name));manifest.files[name].bytes=bytes.length;manifest.files[name].sha256=sha(bytes);}
writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
rmSync(scratch,{recursive:true,force:true});
