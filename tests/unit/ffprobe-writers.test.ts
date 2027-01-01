import {describe,expect,it} from 'vitest';
import {FFprobe} from '@edge-ffmpeg/avformat';
import {InputNotFoundError} from '@edge-ffmpeg/core';
import {FormatterOpenError,FormatterOptionUnsupported,getToken,parseFormatterOptions,PRINT_STRING_OPTIONAL,PRINT_STRING_VALIDATE,TextFormatContext,validateUtf8} from '../../packages/avformat/src/ffprobe/textformat.js';
import type {FormatterName,FormatterOptions} from '../../packages/avformat/src/ffprobe/textformat.js';
import {EntrySelections,parseShowEntries,section,sectionTable,showFlags} from '../../packages/avformat/src/ffprobe/sections.js';
import {parseFFprobeArgv,FFprobeRefusal,FFprobeUsageError} from '../../packages/avformat/src/ffprobe/options.js';
import {riff,chunk,fmt,info} from '../helpers/ffprobe-cases.js';

/**
 * A fixed section tree (root > streams > stream{disposition, tags, typed side data} > format{tags}) rendered through
 * TextFormatContext; the expectations below are written out by hand from tf_compact.c, tf_flat.c, tf_ini.c and tf_xml.c.
 */
function render(name:FormatterName,options:FormatterOptions={},select?:(key:string)=>boolean):string{
 const context=new TextFormatContext(name,options,-1,()=>{},select?(_s,key)=>select(key):null);
 context.sectionHeader(section('ROOT'));
 context.sectionHeader(section('STREAMS'));
 context.sectionHeader(section('STREAM'));
 context.printInteger('index',0);
 context.printString('codec_name','a|b,"c"');
 context.printString('profile','unknown',PRINT_STRING_OPTIONAL);
 context.sectionHeader(section('STREAM_DISPOSITION'));context.printInteger('default',1);context.sectionFooter();
 context.sectionHeader(section('STREAM_TAGS'));context.printString('k=y:z','v\n\\$`#<&>',PRINT_STRING_VALIDATE);context.sectionFooter();
 context.sectionHeader(section('STREAM_SIDE_DATA_LIST'));context.sectionHeader(section('STREAM_SIDE_DATA'),'Replay Gain');context.printString('side_data_type','Replay Gain');context.sectionFooter();context.sectionFooter();
 context.sectionFooter();
 context.sectionFooter();
 context.sectionHeader(section('FORMAT'));
 context.printString('filename','x y.wav',PRINT_STRING_VALIDATE);
 context.sectionHeader(section('FORMAT_TAGS'));context.printString('title','t\tq',PRINT_STRING_VALIDATE);context.sectionFooter();
 context.sectionFooter();
 context.sectionFooter();
 return context.output();
}

describe('ffprobe text writers',()=>{
 it('renders the compact and csv layouts: prefixes, typed sections, separators and escapes',()=>{
  expect(render('compact')).toBe('stream|index=0|codec_name=a\\|b,"c"|profile=unknown|disposition:default=1|tag:k=y:z=v\\n\\\\$`#<&>|side_datum/replay_gain:side_data_type=Replay Gain\nformat|filename=x y.wav|tag:title=t\tq\n');
  expect(render('csv')).toBe('stream,0,"a|b,""c""",unknown,1,"v\n\\$`#<&>",Replay Gain\nformat,x y.wav,t\tq\n');
  expect(render('compact',{nokey:true,printSection:false,itemSep:';',escape:'none'})).toBe('0;a|b,"c";unknown;1;v\n\\$`#<&>;Replay Gain\nx y.wav;t\tq\n');
  expect(render('csv',{escape:'c',itemSep:','})).toBe('stream,0,a|b\\,"c",unknown,1,v\\n\\\\$`#<&>,Replay Gain\nformat,x y.wav,t\tq\n');
 });
 it('renders flat and ini paths with hierarchical numbering and their escapes',()=>{
  expect(render('flat')).toBe('streams.stream.0.index=0\nstreams.stream.0.codec_name="a|b,\\"c\\""\nstreams.stream.0.profile="unknown"\nstreams.stream.0.disposition.default=1\nstreams.stream.0.tags.k_y_z="v\\n\\\\\\$\\`#<&>"\nstreams.stream.0.side_data_list.side_data.0.side_data_type="Replay Gain"\nformat.filename="x y.wav"\nformat.tags.title="t\tq"\n');
  expect(render('flat',{hierarchical:false,sepChar:'_'})).toBe('stream_0_index=0\nstream_0_codec_name="a|b,\\"c\\""\nstream_0_profile="unknown"\nstream_0_disposition_default=1\nstream_0_tags_k_y_z="v\\n\\\\\\$\\`#<&>"\nstream_0_side_data_0_side_data_type="Replay Gain"\nformat_filename="x y.wav"\nformat_tags_title="t\tq"\n');
  expect(render('ini')).toBe('# ffprobe output\n\n[streams.stream.0]\nindex=0\ncodec_name=a|b,"c"\nprofile=unknown\n\n[streams.stream.0.disposition]\ndefault=1\n\n[streams.stream.0.tags]\nk\\=y\\:z=v\\n\\\\$`\\#<&>\n\n[streams.stream.0.side_data_list.side_data.0]\nside_data_type=Replay Gain\n\n[format]\nfilename=x y.wav\n\n[format.tags]\ntitle=t\\tq\n');
  expect(render('ini',{hierarchical:false})).toContain('[stream.0]\nindex=0\n');
 });
 it('renders xml attributes, variable-field elements, typed sections and the qualified root',()=>{
  const body='    <streams>\n        <stream index="0" codec_name="a|b,&quot;c&quot;">\n            <disposition default="1"/>\n            <tags>\n                <tag key="k=y:z" value="v\n\\$`#&lt;&amp;&gt;"/>\n            </tags>\n            <side_data_list>\n                <side_data type="Replay Gain">\n                    <side_datum key="side_data_type" value="Replay Gain"/>\n                </side_data>\n            </side_data_list>\n        </stream>\n    </streams>\n\n    <format filename="x y.wav">\n        <tags>\n            <tag key="title" value="t\tq"/>\n        </tags>\n    </format>\n';
  expect(render('xml')).toBe('<?xml version="1.0" encoding="UTF-8"?>\n<ffprobe>\n'+body+'</ffprobe>\n');
  const qualified='<?xml version="1.0" encoding="UTF-8"?>\n<ffprobe:ffprobe xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:ffprobe="http://www.ffmpeg.org/schema/ffprobe" xsi:schemaLocation="http://www.ffmpeg.org/schema/ffprobe ffprobe.xsd">\n'+body+'</ffprobe:ffprobe>\n';
  expect(render('xml',{fullyQualified:true})).toBe(qualified);expect(render('xml',{xsdStrict:true})).toBe(qualified);
 });
 it('applies the key selection callback to every field and keeps empty sections',()=>{
  expect(render('compact',{},key=>key==='index'||key==='title')).toBe('stream|index=0|\nformat|tag:title=t\tq\n');
  expect(render('json',{},()=>false)).toBe('{\n    "streams": [\n        {\n            "disposition": {\n\n            },\n            "tags": {\n\n            },\n            "side_data_list": [\n                {\n\n                }\n            ]\n        }\n    ],\n    "format": {\n        "tags": {\n\n        }\n    }\n}\n');
 });
 it('escapes like a naive restatement of c_escape_str, csv_escape_str, ini_escape_str and the flat escapes on every byte',()=>{
  const bytes=Array.from({length:256},(_,i)=>String.fromCharCode(i)).join('');
  const one=(name:FormatterName,options:FormatterOptions,value:string)=>{const c=new TextFormatContext(name,options,-1,()=>{});c.sectionHeader(section('ROOT'));c.sectionHeader(section('FORMAT'));c.printString('k',value);c.sectionFooter();c.sectionFooter();return c.output();};
  let cNaive='',iniNaive='',flatNaive='';
  for(const ch of bytes){
   const code=ch.charCodeAt(0);
   cNaive+=ch==='\b'?'\\b':ch==='\f'?'\\f':ch==='\n'?'\\n':ch==='\r'?'\\r':ch==='\\'?'\\\\':ch==='|'?'\\|':ch;
   iniNaive+=ch==='\b'?'\\b':ch==='\f'?'\\f':ch==='\n'?'\\n':ch==='\r'?'\\r':ch==='\t'?'\\t':'\\#=:'.includes(ch)?'\\'+ch:code<32?'\\x00'+(code<16?'0':'')+code.toString(16):ch;
   flatNaive+=ch==='\n'?'\\n':ch==='\r'?'\\r':ch==='\\'?'\\\\':ch==='"'?'\\"':ch==='`'?'\\`':ch==='$'?'\\$':ch;
  }
  const value=bytes.slice(1);// C strings end at NUL
  expect(one('compact',{},value)).toBe('format|k='+cNaive.slice(1)+'\n');
  expect(one('ini',{},value)).toBe('# ffprobe output\n\n[format]\nk='+iniNaive.slice('\\x0000'.length)+'\n');
  expect(one('flat',{},value)).toBe('format.k="'+flatNaive.slice(1)+'"\n');
  expect(one('csv',{},'plain')).toBe('format,plain\n');expect(one('csv',{},'a"b')).toBe('format,"a""b"\n');expect(one('csv',{},'a\rb')).toBe('format,"a\rb"\n');expect(one('csv',{itemSep:';'},'a,b')).toBe('format;a,b\n');
  // flat_escape_key_str: every byte outside [0-9A-Za-z] becomes '_' (keys of print_str only).
  const c=new TextFormatContext('flat',{},-1,()=>{});c.sectionHeader(section('ROOT'));c.sectionHeader(section('FORMAT_TAGS'));c.printString('a.b-\xc3\xa9Z9','v');c.printInteger('x.y',3);c.sectionFooter();c.sectionFooter();
  expect(c.output()).toBe('tags.a_b___Z9="v"\ntags.x.y=3\n');
 });
 it('validates strings with the XML control-code exclusion only for the xml writer',()=>{
  expect(validateUtf8('a\x01b\tc\n\r\x7f')).toEqual({text:'a\x01b\tc\n\r\x7f',invalid:0});
  expect(validateUtf8('a\x01b\tc\n\r\x1f\x7f',true)).toEqual({text:'a\xEF\xBF\xBDb\tc\n\r\xEF\xBF\xBD\x7f',invalid:2});
  expect(validateUtf8('\xc3\xa9\xff',true)).toEqual({text:'\xc3\xa9\xEF\xBF\xBD',invalid:1});
 });
});

describe('ffprobe writer options',()=>{
 it('parses option strings like av_dict_parse_string and av_opt_set, with each writer default',()=>{
  expect(parseFormatterOptions('compact',"s='|':nk=yes:e=csv:p=OFF")).toEqual({itemSep:'|',nokey:true,escape:'csv',printSection:false});
  expect(parseFormatterOptions('csv','item_sep=\\::nokey=0')).toEqual({itemSep:':',nokey:false});
  expect(parseFormatterOptions('flat','sep_char=_:h=+0')).toEqual({sepChar:'_',hierarchical:false});
  expect(parseFormatterOptions('xml','q=true:x=1')).toEqual({fullyQualified:true,xsdStrict:true});
  expect(parseFormatterOptions('default','nw=enabled:nk=1:nk=0')).toEqual({noprintWrappers:true,nokey:false});
  expect(parseFormatterOptions('json','')).toEqual({});expect(parseFormatterOptions('ini',null)).toEqual({});
  expect(parseFormatterOptions('compact',"s=' '")).toEqual({itemSep:' '});
 });
 it('reports the Native avtext_context_open failures and refuses the string validation options',()=>{
  const lines=(name:FormatterName,args:string)=>{try{parseFormatterOptions(name,args);}catch(error){if(error instanceof FormatterOpenError)return error.lines;throw error;}return null;};
  expect(lines('compact','nk=2')).toEqual(['[compact @ 0x0] Unable to parse "nk" option value "2" as boolean',"[compact @ 0x0] Failed to set option 'nk' with value '2' provided to textformat context"]);
  expect(lines('json','nk=1')).toEqual(["[json @ 0x0] Failed to set option 'nk' with value '1' provided to textformat context"]);
  expect(lines('csv','s=ab')).toEqual(["[csv @ 0x0] Item separator 'ab' specified, but must contain a single character"]);
  expect(lines('compact','s= ')).toEqual(["[compact @ 0x0] Failed to parse option string 's= ' provided to textformat context"]);
  expect(lines('compact','e=xx')).toEqual(["[compact @ 0x0] Unknown escape mode 'xx'"]);
  expect(lines('flat','s=')).toEqual(["[flat @ 0x0] Failed to parse option string 's=' provided to textformat context"]);
  expect(lines('xml','q')).toEqual(["[xml @ 0x0] Failed to parse option string 'q' provided to textformat context"]);
  expect(lines('ini','h=auto')?.[0]).toBe('[ini @ 0x0] Unable to parse "h" option value "auto" as boolean');
  for(const args of ['sv=ignore','svr=x','string_validation=fail','string_validation_replacement=?'])expect(()=>parseFormatterOptions('json',args)).toThrow(FormatterOptionUnsupported);
 });
 it('tokenizes like av_get_token',()=>{
  expect(getToken('  a b  :c',0,':')).toEqual({token:'a b',next:7});
  expect(getToken("'x:y' z",0,':')).toEqual({token:'x:y z',next:7});
  expect(getToken('a\\ \\:',0,':')).toEqual({token:'a :',next:5});
  expect(getToken("' '",0,':')).toEqual({token:' ',next:3});
  expect(getToken('',0,':')).toEqual({token:'',next:0});
 });
});

describe('ffprobe -show_entries',()=>{
 const flags=(...args:string[])=>{const s=new EntrySelections();for(const arg of args)expect(parseShowEntries(s,arg)).toBeNull();return {s,show:showFlags(s)};};
 it('marks sections by name or unique name and derives the implied sections',()=>{
  const stream=flags('stream=codec_name,width');
  expect(stream.show).toMatchObject({streams:true,programs:true,streamGroups:true,format:false,packets:false,frames:false,streamTags:false,streamDisposition:false});
  expect(stream.s.isKeySelected(section('STREAM'),'WIDTH')).toBe(true);expect(stream.s.isKeySelected(section('PROGRAM_STREAM'),'codec_name')).toBe(true);expect(stream.s.isKeySelected(section('STREAM'),'height')).toBe(false);
  expect(flags('tags').show).toMatchObject({frames:true,chapters:true,packets:true,programs:true,streamGroups:true,streams:true,format:true,formatTags:true,streamTags:true,packetTags:true,programTags:true});
  expect(flags('format_tags=title').show).toMatchObject({format:true,formatTags:true,streams:false});
  expect(flags('stream_disposition=default').show).toMatchObject({streams:true,streamDisposition:true,programs:false});
  expect(flags('disposition').show).toMatchObject({streams:true,programs:true,streamGroups:true,streamDisposition:true,streamGroupDisposition:true});
  expect(flags('stream=').show.streams).toBe(false);expect(flags('').show.streams).toBe(false);expect(flags('stream=,').show.streams).toBe(true);
  const streams=flags('streams');expect(streams.s.isKeySelected(section('STREAM_TAGS'),'anything')).toBe(true);expect(streams.show.programs).toBe(true);
 });
 it('lets a later selection narrow an earlier show-all and vice versa, like mark_section_show_entries',()=>{
  const narrowed=new EntrySelections();narrowed.mark('STREAMS',true,null);parseShowEntries(narrowed,'stream=index');
  expect(narrowed.isKeySelected(section('STREAM'),'codec_name')).toBe(false);expect(narrowed.isKeySelected(section('STREAM_DISPOSITION'),'default')).toBe(true);
  const widened=new EntrySelections();parseShowEntries(widened,'stream=index');widened.mark('STREAMS',true,null);
  expect(widened.isKeySelected(section('STREAM'),'codec_name')).toBe(true);
 });
 it('reports the first unmatched section name',()=>{
  const s=new EntrySelections();
  expect(parseShowEntries(s,'stream=index:nosuch:format')).toBe('nosuch');expect(parseShowEntries(s,' foo ')).toBe('foo');expect(parseShowEntries(s,'=x')).toBe('');
  // Every table name and unique name matches at least itself.
  for(const entry of sectionTable){expect(new EntrySelections().match(entry.name,true,null)).toBeGreaterThan(0);if(entry.uniqueName)expect(new EntrySelections().match(entry.uniqueName,true,null)).toBe(1);}
 });
 it('parses -show_entries and the section options in command order and refuses unported sections',()=>{
  const command=parseFFprobeArgv(['-v','error','-show_entries','stream=width,height','-of','csv=p=0','-select_streams','v:0','in.mp4']);
  expect(command).toMatchObject({showStreams:true,showFormat:false,showPackets:false,formatter:'csv',formatterOptions:{printSection:false},selectStreams:'v:0'});
  expect(command.show).toMatchObject({programs:true,streamGroups:true});
  expect(parseFFprobeArgv(['-v','error','-show_programs','-show_stream_groups','in.wav']).show).toMatchObject({programs:true,programTags:true,streamGroups:true,streams:false});
  const usage=(argv:string[])=>{try{parseFFprobeArgv(argv);}catch(error){if(error instanceof FFprobeUsageError)return error.nativeMessage;}return null;};
  expect(usage(['-v','error','-show_entries','foo','in.wav'])).toBe("No match for section 'foo'\nFailed to set value 'foo' for option 'show_entries': Invalid argument");
  expect(usage(['-v','error','-of','compact=nk=2','in.wav'])).toBe('[compact @ 0x0] Unable to parse "nk" option value "2" as boolean\n[compact @ 0x0] Failed to set option \'nk\' with value \'2\' provided to textformat context');
  for(const entries of ['tags','frame','subtitle','frame_tags','chapters','chapter_tags','error','program_version','library_version','pixel_format_flags'])
   expect(()=>parseFFprobeArgv(['-v','error','-show_entries',entries,'in.wav']),entries).toThrow(FFprobeRefusal);
 });
});

describe('ffprobe writers end to end',()=>{
 const memory=(files:ReadonlyMap<string,Uint8Array>)=>new FFprobe({filesystem:{async openRead(path){const bytes=files.get(path.replace(/^\//,''));if(!bytes)throw new InputNotFoundError(path);return {size:BigInt(bytes.length),async readAt(offset,length){return bytes.slice(Number(offset),Number(offset)+length);}};},async openWrite(){throw new Error('read only');}}});
 const wav=riff(chunk('fmt ',fmt({tag:1,channels:1,rate:8000,bits:16})),info(['INAM','a,b'],['ICMT','x\x01y']),chunk('data',new Uint8Array(160)));
 it('prints the selected entries of a WAV input in each writer',async()=>{
  const probe=memory(new Map([['in.wav',wav]]));
  const out=async(...args:string[])=>{const result=await probe.exec(['-v','error',...args,'in.wav']);expect(result.exitCode,result.stderr).toBe(0);return Buffer.from(result.stdout).toString('latin1');};
  expect(await out('-show_entries','stream=sample_rate,channels','-of','csv=p=0')).toBe('8000,1\n');
  expect(await out('-show_entries','format_tags','-of','compact')).toBe('format|tag:title=a,b|tag:comment=x\x01y\n');
  expect(await out('-show_entries','format_tags','-of','xml')).toContain('<tag key="comment" value="x\xEF\xBF\xBDy"/>');
  expect(await out('-show_entries','format_tags=title','-of','default=nw=1:nk=1')).toBe('a,b\n');
  expect(await out('-show_entries','stream=index','-of','json=c=1')).toBe('{\n    "programs": [\n\n    ],\n    "stream_groups": [\n\n    ],\n    "streams": [\n        { "index": 0 }\n    ]\n}\n');
  expect(await out('-show_entries','stream=index','-of','ini')).toBe('# ffprobe output\n\n\n\n[streams.stream.0]\nindex=0\n');
  expect(await out('-show_entries','stream=index','-of','flat')).toBe('streams.stream.0.index=0\n');
 });
});
