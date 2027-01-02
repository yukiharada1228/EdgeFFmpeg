#!/usr/bin/env python3
# Writes the hand-made SRT/ASS/WebVTT/MicroDVD/MPL2/LRC and legacy (SAMI/SubViewer/VPlayer/RealText/JACOsub/STL/PJS/MPSub/AQTitle) fixtures of tests/fixtures/subtitles (see README.md). Byte-exact: every file is spelled out
# here, including CRLF line breaks, BOMs, missing final newlines and Latin-1 bytes. Run from the repository root.
import os

HERE = os.path.dirname(os.path.abspath(__file__))
files = {}

# Styling tags: <i>/<b>/<u>/<s>, nested <font> with size/color/face, {\anN}, <br/>, unknown tags, guillemets, braces.
files['styled.srt'] = (
    '1\n00:00:00,500 --> 00:00:02,000\n<i>Italic</i> and <b>bold</b> and <u>under</u> and <s>strike</s>\n\n'
    '2\n00:00:02,000 --> 00:00:03,500\n<font color="#00ff00" size=20>green 20 <font size="30" face="Courier New">big</font> back</font>\n\n'
    '3\n00:00:03,500 --> 00:00:05,000\n{\\an8}Top line<br/>second <BR> third\n\n'
    '4\n00:00:05,000 --> 00:00:06,000\n<<guillemets>> and <unknown attr>tag</unknown> and {\\b1}override{\\b0} and {Y:i}micro\n\n'
    '5\n00:00:06,000 --> 00:00:07,000\n<font color=red>named</font> <font color="##0000FF">double sharp</font> <font color="bad">bad</font>\n\n'
    '6\n00:00:07,000 --> 00:00:08,000\n  leading spaces   \ntrailing spaces   \n\n'
    '7\n00:00:08,000 --> 00:00:09,000\nback\\slash and {curly} and }brace\n\n'
)
# Overlapping and out-of-order events, duplicates (dropped by the srt demuxer), equal start times.
files['overlap.srt'] = (
    '1\n00:00:05,000 --> 00:00:08,000\nlate but first in file\n\n'
    '2\n00:00:01,000 --> 00:00:09,000\nlong overlapping\n\n'
    '3\n00:00:02,000 --> 00:00:03,000\ninside\n\n'
    '4\n00:00:02,000 --> 00:00:03,000\ninside\n\n'
    '5\n00:00:02,000 --> 00:00:04,000\nsame start\n\n'
    '6\n00:00:10,000 --> 00:00:11,000\nafter\n'
)
# CRLF, UTF-8 BOM, no final newline, multi-byte UTF-8 text, a trailing number line.
files['bom-crlf.srt'] = (
    '﻿1\r\n00:00:01,000 --> 00:00:02,000\r\nCafé 日本語\r\n\r\n'
    '2\r\n00:00:03,000 --> 00:00:04,000\r\nsecond\r\n1999'
)
# Malformed timestamps: missing milliseconds, '.' separator, negative and reversed durations, garbage lines, bare numbers,
# an event whose payload is only a number, coordinates, hours beyond 99.
files['malformed.srt'] = (
    'garbage before the first event\n\n'
    '1\n00:00:01.250 --> 00:00:02.750\ndot separator\n\n'
    '2\n00:00:03,000 --> 00:00:02,000\nreversed (negative duration)\n\n'
    '3\n0:0:4,5 --> 0:0:5,25\nshort fields\n\n'
    '4\n00:00:06,000 -> 00:00:07,000\nbroken arrow line is payload\n\n'
    '5\n00:00:08,000 --> 00:00:09,000 X1:10 X2:100 Y1:20 Y2:200\ncoordinates\n\n'
    '6\n00:00:09,500 --> 00:00:09,900 X1:40 Y1:7\npartial coordinates\n\n'
    '7\n00:00:10,000 --> 00:00:11,000\n42\n\n'
    '8\n00:00:12,000 --> 00:00:13,000\n\n\n'
    '9\n123:00:00,000 --> 123:00:01,000\nhours beyond 99\n\n'
    '10\n-00:00:01,000 --> 00:00:01,000\nnegative start\n\n'
    '11\n00:00:20,000 --> 00:00:19,000\nlast reversed\n'
)
# A blank-ish line inside a payload (spaces only): the html converter stops at the second line break.
files['spaces.srt'] = (
    '1\n00:00:01,000 --> 00:00:02,000\nfirst\n   \nsecond after spaces\n\n'
    '2\n00:00:02,000 --> 00:00:03,000\n\tTabbed\n'
)
# Latin-1 text: invalid UTF-8 events are dropped by the decoder (copy keeps the bytes).
files['latin1.srt'] = b'1\n00:00:01,000 --> 00:00:02,000\ncaf\xe9\n\n2\n00:00:03,000 --> 00:00:04,000\nok\n'

ASS_HEAD = (
    '[Script Info]\n; a comment\nTitle: fixture\nScriptType: v4.00+\nPlayResX: 640\nPlayResY: 480\n\n'
    '[V4+ Styles]\n'
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n'
    'Style: Default,Arial,16,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1\n'
    'Style: Fancy,Times New Roman,24,&H0000FFFF,&H000000FF,&H00000000,&H00000000,-1,-1,-1,0,100,100,0,0,1,1,0,8,10,10,10,1\n'
    'Style: Small,Arial,12,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,-1,0,0,100,100,0,0,1,1,0,2,10,10,10,1\n\n'
    '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'
)
# Styles and override tags through ass->srt (bold/italic/underline styles, \c, \fn, \fs, \an, \r, \N, \n, unknown codes).
files['styled.ass'] = ASS_HEAD + (
    'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Plain {\\i1}italic{\\i0} and {\\b1}bold{\\b}\\Nnew line\n'
    'Dialogue: 0,0:00:02.00,0:00:03.50,Fancy,Someone,0,0,0,,Styled by Fancy\n'
    'Dialogue: 1,0:00:03.00,0:00:04.00,Small,,0,0,0,,{\\c&H0000FF&}red{\\c} {\\fnComic Sans}font{\\fn} {\\fs40}size{\\fs}\n'
    'Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,{\\an7}top left {\\pos(10,20)}{\\blur2}{\\u1}under{\\u0}\\nsoft\n'
    'Dialogue: 0,0:00:05.00,0:00:06.00,Fancy,,0,0,0,,{\\rSmall}reset to Small{\\r} back to Fancy\n'
    'Comment: 0,0:00:06.00,0:00:07.00,Default,,0,0,0,,a comment line\n'
    'Dialogue: 0,0:00:07.00,0:00:07.00,Default,,0,0,0,,zero duration goes to the header\n'
    'Dialogue: 0,0:00:08.00,0:00:09.00,Default,,0,0,0,,{\\1c&HFF00&\\3c&H0000FF&}two colours{\\alpha&H80&} alpha {\\a6}legacy\n'
    'Dialogue: 0,0:00:09.00,0:00:10.00,Default,,0,0,0,,{\\move(1,2,3,4)}move {\\org(5,6)}org {\\k20}karaoke\n'
    'Dialogue: 0,0:00:10.00,0:00:11.00,Default,,0,0,0,,{\\i1}unterminated override {\\b1\n'
    'Dialogue: 0,0:00:11.00,0:00:12.00,Default,,0,0,0,,after the broken one\n'
)
# Out-of-order events (sorted by the demuxer, re-ordered by ReadOrder in the muxer), CRLF, BOM, no final newline, Marked=.
files['unordered.ass'] = ('﻿' + (
    '[Script Info]\r\nScriptType: v4.00\r\n\r\n[V4 Styles]\r\n'
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, TertiaryColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, AlphaLevel, Encoding\r\n'
    'Style: Default,Verdana,18,16777215,65535,65535,0,-1,0,1,2,2,6,30,30,10,0,0\r\n\r\n'
    '[Events]\r\nFormat: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r\n'
    'Dialogue: Marked=0,0:00:05.00,0:00:06.00,Default,,0000,0000,0000,,fifth in time, first in file\r\n'
    'Dialogue: Marked=0,0:00:01.00,0:00:02.00,Default,,0000,0000,0000,,first in time\r\n'
    'Dialogue: Marked=1,0:00:03.00,0:00:09.00,Default,,0000,0000,0000,,long overlap\r\n'
    'Dialogue: Marked=0,0:00:03.00,0:00:04.00,Default,,0000,0000,0000,,same start\r\n'
    'Dialogue: Marked=0,0:00:10.00,0:00:10.50,Default,,0000,0000,0000,,last, no final newline'
))
# A header without an [Events] section and dialogue lines: the ass muxer appends its own Format line.
files['no-events.ass'] = (
    '[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\n'
    'Format: Name, Fontname, Fontsize, PrimaryColour, Bold, Italic, Alignment\n'
    'Style: Default,Arial,20,&H000000FF,1,0,5\n'
    'Dialogue: 0,0:00:00.50,0:00:01.50,Default,,0,0,0,,no events section\n'
    'Dialogue: 0,0:00:02.00,0:00:03.00,Other,,0,0,0,,unknown style\n'
)

# A Style line shorter than its Format line: ass_split keeps reading fields from the next line, which is lost as a style.
# V4 styles (alignment conversion), zero primary colours and the legacy \a alignment.
files['short-style.ass'] = (
    '[Script Info]\n[V4+ Styles]\nFormat: Name, Fontsize, Bold\nStyle: A,20\nStyle: B,30,1\n[V4 Styles]\n'
    'Style: C,Font,12,255,0,0,0,1,0,1,1,1,6,0,0,0,0,0\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'
    'Dialogue: 0,0:00:01.00,0:00:02.00,A,,0,0,0,,a\nDialogue: 0,0:00:02.00,0:00:03.00,B,,0,0,0,,b\n'
    'Dialogue: 0,0:00:03.00,0:00:04.00,C,,0,0,0,,c\nDialogue: 0,0:00:04.00,0:00:05.00,D,,0,0,0,,{\\a6}d\n'
)
# A NUL byte: ff_subtitles_read_line fails with AVERROR_INVALIDDATA and the header read stops (no events).
files['nul.srt'] = b'1\n00:00:01,000 --> 00:00:02,000\nab\x00cd\n'

# WebVTT: header text, NOTE/STYLE/REGION blocks (skipped by the demuxer), identifiers, settings (space and tab separated),
# <b>/<i>/<u> and class/voice tags, character references, ASS escapes of '{' and '\', inline karaoke timestamps, hours.
files['styled.vtt'] = (
    'WEBVTT - a title\nKind: captions\nLanguage: en\n\n'
    'NOTE a note\nspanning two lines\n\n'
    'STYLE\n::cue { color: yellow }\n\n'
    'REGION\nid:fred width:40% lines:3\n\n'
    '1\n00:00:01.000 --> 00:00:03.500 align:start position:10%\n<b>Hello</b> &amp; <i>world</i> &lt;3 &gt;\nsecond <u>line</u> <c.yellow>class</c> <v Bob>voice</v>\n\n'
    'intro-cue\n00:02.000 --> 00:04.000\nNo hours {brace} back\\slash&nbsp;x &lrm;&rlm; &unknown;\n\n'
    '00:00:04.000 --> 00:00:06.000\t line:0 size:50%\n<b.loud>prefix-matched bold</b> <i>unclosed italic\n\n'
    '01:00:00.000 --> 01:00:02.250\nhour cue <01:00:01.000>kar <01:00:01.500>aoke <01:00:01.200>late <01:00:03.000>out\n\n'
    'NOTE\ntrailing note\n\n'
    'x-->y\n00:00:07.000 --> 00:00:08.000\nidentifier kept, payload arrow --> here\n'
)
# MM:SS timings, cues out of order and overlapping, equal start times, a duplicate (dropped), a cue without text and
# multi-line payloads with blank-looking lines.
files['unordered.vtt'] = (
    'WEBVTT\n\n'
    '00:05.000 --> 00:08.000\nlate but first in file\n\n'
    '00:01.000 --> 00:09.000\nlong overlapping\n\n'
    'dup\n00:02.000 --> 00:03.000\ninside\n\n'
    'dup-2\n00:02.000 --> 00:03.000\ninside\n\n'
    '00:02.000 --> 00:04.000 vertical:rl\nsame start\nthree\nlines\n\n'
    '00:10.000 --> 00:11.000\n\n'
    '00:12.000 --> 00:13.000\nafter\n'
)
# UTF-8 BOM, CRLF and lone CR line breaks, multi-byte UTF-8, tabs after the arrow, no final newline.
files['bom-crlf.vtt'] = (
    '﻿WEBVTT\r\n\r\n'
    'a\r\n00:00:01.000 -->\t\t00:00:02.000 align:end\r\nCafé 日本語\r\nline two\r\n\r\n'
    '00:00:02.500 --> 00:00:03.000\rlone CR\rbreaks\r\r'
    '00:00:04.000 --> 00:00:05.000\r\n<i>no final newline</i>'
)
# Timing edge cases: a negative duration repaired from the next cue, a reversed last cue, fractional fields read as
# integers (".5" is 5 ms), large and signed %u fields, no space around the arrow, then a block whose timing line does
# not parse, which ends the demuxer's header read (later cues are never read).
files['timing.vtt'] = (
    'WEBVTT\n\n'
    '00:01.5 --> 00:02.25\nshort fractions\n\n'
    '00:03.000-->00:04.000\nno spaces\n\n'
    '00:06.000 --> 00:05.000\nnegative, repaired\n\n'
    '00:07.000 --> 00:07.500\nkaraoke <00:07.100>one <00:07.2>two <00:07.250>three\n\n'
    '100:00:00.000 --> 100:00:01.000\nhundred hours\n\n'
    '00:08.000 --> 00:07.000\nreversed\n\n'
    'broken\n00:09.000 -> 00:10.000\nnever reached\n\n'
    '00:11.000 --> 00:12.000\nafter the break\n'
)
# Inline timestamps through the karaoke segmentation: equal, decreasing, outside the cue, malformed bodies, minutes
# above 59, nested tags and an unterminated '<' that ends the cue text.
files['karaoke.vtt'] = (
    'WEBVTT\n\n'
    '00:00:10.000 --> 00:00:14.000\n<00:00:10.500><b>a</b><00:00:11.000>b<00:00:11.000>c<00:00:10.900>d<00:00:12.333>e\n\n'
    '00:00:20.000 --> 00:00:21.000\n<00:20.5>x<00:00:20.005>y<0:00:20.010>z<00:60.000>w<00:00:20.2x>v <00:00:21.000>u\n\n'
    '00:00:30.000 --> 00:00:31.000\nline one <00:00:30.250>\nline two <i>it <00:00:30.750>ends</i> < unterminated\n\n'
    '00:00:40.000 --> 00:00:41.000\n<>empty <a>anchor</a> <ruby>r<rt>t</rt></ruby> <lang en>l</lang>\n'
)
# No WEBVTT signature: Native cannot probe it, so it is always declared with -f webvtt.
files['nohead.vtt'] = (
    '1\n00:00:01.000 --> 00:00:02.000\nno header\n\n'
    '00:00:03.000 --> 00:00:04.000\nsecond\n'
)
# A NUL byte ends a chunk: the rest of the cue starts the next block, which does not parse, ending the read.
files['nul.vtt'] = b'WEBVTT\n\n00:01.000 --> 00:02.000\nab\x00cd\n\n00:03.000 --> 00:04.000\nnext\n'
# Invalid UTF-8: dropped by the decoder, kept by stream copy.
files['latin1.vtt'] = b'WEBVTT\n\n00:01.000 --> 00:02.000\ncaf\xe9\n\n00:03.000 --> 00:04.000\nok\n'

# mov_text encoder styles: bold/italic/underline/colour/alpha/font/size from the dialogue style and override tags (\1c,
# \c (colour id 0, ignored), \1a, \alpha, \2c/\2a highlight boxes, \fn/\fs, \r with and without a style), UTF-8 text
# positions, a style record per change and a default style (Default) that is not the first one.
files['movtext.ass'] = (
    '[Script Info]\nScriptType: v4.00+\nPlayResX: 384\nPlayResY: 288\n\n[V4+ Styles]\n'
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n'
    'Style: Title,Georgia,28,&H4000FFFF,&H000000FF,&H00000000,&H80102030,-1,0,-1,0,100,100,0,0,1,1,0,8,10,10,10,1\n'
    'Style: Default,Verdana,20,&H00EEDDCC,&H000000FF,&H00000000,&H40332211,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1\n'
    'Style: Alt,Verdana,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,-1,0,0,100,100,0,0,1,1,0,2,10,10,10,1\n\n'
    '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'
    'Dialogue: 0,0:00:00.50,0:00:01.50,Default,,0,0,0,,plain {\\b1}bold{\\b0} {\\i1}it{\\u1}alic under{\\i0}{\\u0} end\n'
    'Dialogue: 0,0:00:01.50,0:00:02.50,Title,,0,0,0,,Title style {\\b0}not bold{\\b1} again\n'
    'Dialogue: 0,0:00:02.50,0:00:03.50,Default,,0,0,0,,{\\1c&H0000FF&}red{\\1c&HEEDDCC&} back {\\c&H00FF00&}green ignored {\\1a&H80&}half{\\1a&H00&}\n'
    'Dialogue: 0,0:00:03.50,0:00:04.50,Default,,0,0,0,,{\\fnGeorgia}georgia{\\fnUnknown}unknown{\\fn}{\\fs30}big{\\fs}\n'
    'Dialogue: 0,0:00:04.50,0:00:05.50,Alt,,0,0,0,,alt {\\rTitle}as title{\\r}alt again {\\rMissing}missing\n'
    'Dialogue: 0,0:00:05.50,0:00:06.50,Default,,0,0,0,,caf\u00e9 \u65e5\u672c {\\b1}\u8a9e{\\b0}\\Nline two {\\i1}\u00fc{\\i0}\n'
    'Dialogue: 0,0:00:06.50,0:00:07.50,Default,,0,0,0,,high{\\2c&H00FFFF&}light{\\2c&H00FF00&}end {\\2a&H40&}alpha\n'
    'Dialogue: 0,0:00:07.50,0:00:08.50,Default,,0,0,0,,{\\2a&H20&}alpha first{\\2c&H123456&} then colour{\\2c} {\\alpha&H10&}all {\\3c&H0000FF&}outline\n'
    'Dialogue: 0,0:00:08.50,0:00:09.50,Default,,0,0,0,,{\\b1\\i1\\u1}all on{\\r} off {\\s1}strike{\\s0} {\\b}\n'
    'Dialogue: 0,0:00:09.50,0:00:10.00,Default,,0,0,0,,{\\an8}{\\pos(1,2)}\n'
    'Dialogue: 0,0:00:10.00,0:00:11.00,Default,,0,0,0,,{\\1c&HFF&\\1a&HFF&}both{\\1c\\1a} {\\2a}bare\n'
)
# MicroDVD: the {1}{1}fps line, a {DEFAULT}{} header with style/colour/size/font/position tags, per-line and persistent
# tags ({y:}/{Y:}, {c:$BBGGRR}/{C:}, {f:}/{F:}, {s:}/{S:}, {P:0}/{P:1}, {o:x,y}, {H:}), the '/' italic marker, '|' line
# splits, unknown and mid-line tags (kept as text), an unterminated tag, an open end, events out of order, an empty text.
files['styled.sub'] = (
    '{1}{1}25.000\n'
    '{DEFAULT}{}{y:b}{c:$0000ff}{s:20}{f:Courier New}\n'
    '{10}{50}Hello {y:i}world|second line\n'
    '{60}{100}{y:ib}Bold italic|{c:$00FF00}green {f:Courier}font\n'
    '{110}{}Open end\n'
    '{120}{150}{P:0}top|/italic slash\n'
    '{155}{170}{Y:u}{C:$FF0000}persistent|still {s:30}sized|{S:12}done\n'
    '{175}{190}{o:10,20}{P:1}at a position\n'
    '{195}{210}{x:unknown} tag|{y:i\n'
    '{215}{230}{H:cp1250}{y:ibus}all styles|{F:Arial}{f:Times}fonts\n'
    '{90}{95}out of order\n'
    '{240}{250}\n'
    '{255}{265}{c:#-10}{s:abc}bad values|{c:$zz}{o:1}\n'
)
# MicroDVD without a frame rate line (23.976 default, or -subfps), BOM, CRLF and lone CR, blank lines, a duplicate (dropped),
# a non-numeric end frame, an invalid event line (warning), a whitespace text, a reversed and a negative frame.
files['nofps.sub'] = (
    '﻿{10}{40}First\r\n'
    '\r\n'
    '{50}{80}Second|line\r'
    '{50}{80}Second|line\n'
    '{90}{abc}non-numeric end\n'
    'not an event\n'
    '{100}{95}reversed\n'
    '{-20}{10}negative start\n'
    '{120}{130} \n'
    '{140}{}last open end'
)
# A frame rate line after a {DEFAULT} line (the first three lines are checked), an out-of-range fps that stays text.
files['fps.sub'] = (
    '{DEFAULT}{}/{P:0}{s:24}\n'
    '{0}{}29.970\n'
    '{1}{1}120.0\n'
    '{30}{60}at 29.97 fps\n'
    '{90}{120}{y:u}under\n'
)
# MPL2: decisecond timing, / \ _ markers per line (with {\r} before the next line), an open end, a leading space, blanks
# inside the brackets, a reversed event, an event without text (skipped), garbage lines, BOM and CRLF.
files['styled.mpl2'] = (
    '﻿[10][25]/Italic line|normal\r\n'
    '[30][50]\\Bold|_under|plain\r\n'
    '[60][] open end with a leading space\r\n'
    '[ 70][ 90]spaces in brackets\r\n'
    '[95][92]reversed\r\n'
    '[100][110]\r\n'
    'garbage\r\n'
    '[120][130]/\\_all three|\r\n'
    '[140][150]{braces} and \\\\ backslashes\r\n'
    '[160][180]|leading bar\r\n'
)
files['plain.txt'] = (
    '[0][12]MPL2 in a .txt file\n'
    '[15][30]/second\n'
    '[15][30]/second\n'
    '[40][]third\n'
)
# LRC: metadata (ti, ar, al, by, au, re, ve, length, an unknown key, an upper-case key, an empty value), offset, several
# timestamps per line, negative and out-of-range timestamps, centi- and milli-second fractions (one rounding up to .100),
# enhanced word times (text), empty lyrics, leading blanks, a text starting with '[', CRLF, no final newline.
files['tags.lrc'] = (
    '[ti:The Title]\r\n'
    '[ar:Artist]\r\n'
    '[al:Album]\r\n'
    '[by:Maker]\r\n'
    '[au:Author]\r\n'
    '[re:Some Editor]\r\n'
    '[ve:1.0]\r\n'
    '[length: 03:20]\r\n'
    '[xy:unknown key]\r\n'
    '[AR:Upper Artist]\r\n'
    '[empty:]\r\n'
    '[offset:+250]\r\n'
    '[00:00.9995]rounds up\r\n'
    '[00:01.00][00:05.50]two stamps\r\n'
    '[00:03.123]milliseconds\r\n'
    '[-00:01.00]negative\r\n'
    '[00:61.00]out of range\r\n'
    '  [00:07.00]  leading blanks\r\n'
    '[00:08.00]<00:08.00>enhanced <00:08.50>words\r\n'
    '[00:09.00]\r\n'
    '[00:10.00][x]bracket text\r\n'
    '[01:00.00][00:10.00]repeat'
)
# LRC starting with a timestamp (probe score 50), a negative offset, duplicate events, a text starting with '['.
files['plain.lrc'] = (
    '[00:12.00]Line one\n'
    '[00:15.30]Line two\n'
    '[offset:-1500]\n'
    '[00:15.30]Line two\n'
    '[00:20.00]\n'
    '[00:21.00][not a stamp\n'
    '[02:03.456]last\n'
)
# LRC starting with offset: (probe score 40).
files['offset.lrc'] = (
    '[offset:500]\n'
    '[ti:Offset first]\n'
    '[00:01.00]one\n'
    '[00:02.00]two\n'
)
# Legacy text subtitle formats (SAMI, SubViewer 1/2, VPlayer, RealText, JACOsub, Spruce STL, PJS, MPSub, AQTitle) for
# tests/differential/subtitles-legacy-text.test.ts and tests/unit/subtitles-legacy-text.test.ts.
# SAMI: a head (extradata), <SYNC> events out of order with several <P> paragraphs, tags through ff_htmlmarkup_to_ass,
# <BR>, a <PRE> decoy, a paragraph without '>', an &nbsp; event (a decode error), a duplicate and a missing Start.
files['legacy.smi'] = (
    '<SAMI>\n<HEAD>\n<TITLE>Legacy</TITLE>\n<STYLE TYPE="text/css"><!--\nP { font-family: Arial; }\n.ENCC { Name: English; lang: en-US; }\n--></STYLE>\n</HEAD>\n<BODY>\n'
    '<SYNC Start=1000><P Class=ENCC>Hello <i>italic</i> and <b>bold</b><br>second   line\n'
    '<SYNC Start=2500><P Class=ENCC>&nbsp;\n'
    '<SYNC Start=3000><P Class=ENCC>one<P Class=ENCC>two <font color="#00ff00" size=20>green</font>\n'
    '<sync start="6000"><p class="ENCC">lower case <PRE>pre</PRE> tags\n'
    '<SYNC Start=4500><P Class=ENCC>out of order {\\an8} and \\ back\n'
    '<SYNC Start=4500><P Class=ENCC>out of order {\\an8} and \\ back\n'
    '<SYNC><P>no start attribute\n'
    '<SYNC Start=7000><P Class=ENCC>caf\u00e9 \u65e5\u672c <u>under</u> <unknown>tag</unknown>\n'
    '<SYNC Start=8000><P Class=ENCC\n'
    '</BODY>\n</SAMI>\n'
)
# SAMI speakers: a Source paragraph (kept for later events), ID="Source", CRLF, a BOM, no head, an end tag in lower case.
files['legacy-source.smi'] = (
    '\ufeff<SAMI>\r\n<BODY>\r\n'
    '<SYNC Start=500><P Class=ENCC ID=Source>Narrator<P Class=ENCC>first line\r\n'
    '<SYNC Start=1500><P Class=ENCC>speaker kept\r\n'
    '<SYNC Start=2500><P ID="Source">Other <i>voice</i><P>new speaker<br/>two lines\r\n'
    '<SYNC Start=3500>\r\n<P Class=ENCC>   leading blanks   \r\n'
    '</body>\r\n<SYNC Start=9000><P>after the body\r\n'
)
# SubViewer 2: an [INFORMATION] header into the format metadata, style lines, 1-, 2- and 3-digit fractions, [br], joined
# lines, a reversed and an out-of-order event, a line starting with '[' after the header, a four-digit fraction (text).
files['legacy.sub'] = (
    '[INFORMATION]\n[TITLE]Legacy title\n[AUTHOR]Someone]extra\n[SOURCE]\n[PRG]\n[FILEPATH]\n[DELAY]0\n[CD TRACK]0\n[COMMENT]note\n[Title]Replaced\n[END INFORMATION]\n[SUBTITLE]\n'
    '[COLF]&HFFFFFF,[STYLE]bd,[SIZE]18,[FONT]Arial\n'
    '00:00:01.00,00:00:02.50\nHello[br]world\n\n'
    '00:00:03.5,00:00:04.123\nline one\nline two\n\n'
    '00:00:06.00,00:00:05.00\nreversed {curly} and \\back\n\n'
    '00:00:04.50,00:00:05.50\n[not a header] out of order\n\n'
    '00:00:07.1234,00:00:08.00\nafter a bad timing line\n\n'
    '00:00:09.00,00:00:10.00\n[br]leading break[br]\n'
)
# SubViewer 2 without a header: a BOM, CRLF, a duplicate event, no final newline.
files['legacy-plain.sub'] = (
    '\ufeff00:00:00.50,00:00:01.50\r\nfirst\r\n\r\n'
    '00:00:02.00,00:00:03.00\r\nsecond\r\n\r\n'
    '00:00:02.00,00:00:03.00\r\nsecond\r\n\r\n'
    '00:00:04.00,00:00:05.00\r\nlast'
)
# SubViewer 2 with nine events at the same time (every subviewer event has pos 0): the libc qsort order decides.
files['legacy-ties.sub'] = (
    ''.join(f'00:00:0{i % 3}.00,00:00:09.00\ntie {i}\n\n' for i in range(12))
)
# SubViewer 1: [DELAY] (applied to later stamps), blank text lines ending the previous event, garbage, END SCRIPT.
files['legacy-v1.sub'] = (
    'Title line\n******** START SCRIPT ********\n'
    '[00:00:01]\nHello|world\n'
    '[00:00:03]\n\n'
    '[00:00:04]\nSecond {x} \\ text\n'
    '[DELAY]\n2\n'
    '[00:00:06]\nThird\n'
    'garbage\n'
    '[00:00:02]\nout of order\n'
    '[00:00:09]\n\n'
    '******** END SCRIPT ********\n'
)
# VPlayer: ':', ' ' and '=' separators, centiseconds, a bad separator, an out-of-order line, '|' breaks, CRLF.
files['legacy-vplayer.txt'] = (
    '0:00:01.50:Hello|world\r\n'
    '0:00:03:second line\r\n'
    '00:00:05.00=third {x} and \\ back\r\n'
    '0:00:04 out of order\r\n'
    '0:00:07,bad separator\r\n'
    'not timed\r\n'
    '0:00:08.99:last|\r\n'
)
# VPlayer with an invalid UTF-8 line (a decode error among three events).
files['legacy-latin1.vplayer.txt'] = b'0:00:01.00:ok\n0:00:02.00:caf\xe9\n0:00:03.00:fine\n'
# RealText: the <window> header (duration 15), text before the first <time> (an untimed event), begin/end in several
# forms, <br/>, <clear/>, collapsed blanks, an unterminated tag, </window>.
files['legacy.rt'] = (
    '<window type="generic" duration="15" bgcolor="black">\n'
    '<time begin="1.5"/>Hello <b>bold</b><br/>next\n'
    '<time begin="00:00:04.20" end="6"/><clear/>Second   spaced\n'
    '<Time Begin=8>Third<BR>line\n'
    '<time begin="0:10" end="0:12.5"/>minutes\n'
    '<time begin="20" end="19"/>reversed end\n'
    '<time/>no begin <unterminated\n'
    '</window>\n'
)
# JACOsub: #TIMERES and #SHIFT directives (in the extradata), a comment, directives (alignment, unknown), the codes,
# a continuation line, @frame stamps, leading blanks and an out-of-order line.
files['legacy.jss'] = (
    '# JACOsub script\n#TIMERES 100\n#S 1.5\n#FONT ignored\n'
    '0:00:01.00 0:00:02.50 D Hello \\Iitalic\\i \\Bbold\\b \\Uunder\\u world\n'
    '0:00:03.00 0:00:04.00 VT JL top left~text \\~tilde \\\n'
    '  continued line\n'
    '@500 @700 plain words\n'
    '@300 @400 JR right \\Nreset \\nnewline \\Cxcolor \\Fyfont\n'
    '  0:00:09.00 0:00:10.00 [x] bracket directive\n'
    '0:00:06.00 0:00:07.00 vm jc lower case directives\n'
)
# JACOsub with the default 30 frames per second, a TIMERES of 0 (back to 30, not in the extradata), a second SHIFT
# (ignored for timing, kept in the extradata), CRLF.
files['legacy-frames.jss'] = (
    '#TIMERES 0\r\n#SHIFT -0:01\r\n#S 5\r\n'
    '0:00:02.15 0:00:03.00 first\r\n'
    '@90 @120 frames\r\n'
    '0:00:01.29 0:00:02.00 RLB early\r\n'
)
# Spruce STL: $ settings and // comments before the events, '|' breaks, tight and loose separators, a reversed event.
files['legacy.stl'] = (
    '$FontName = Arial\n$FontSize = 30\n// comment\n\n'
    '00:00:01:00 , 00:00:02:50 , Hello|world\n'
    '00:00:03:10,00:00:04:00,Second {x}\n'
    '$ColorIndex1 = 0\n'
    '00:00:06:00 , 00:00:05:00 , reversed\n'
    '00:00:04:50  ,  00:00:05:50  ,  out of order\\\n'
)
# PJS: deciseconds, '|' breaks, a missing closing quote, no quotes, a reversed event (skipped), CRLF.
files['legacy.pjs'] = (
    '10,25,"Hello|world"\r\n'
    '30,45,"Second" and "more"\r\n'
    '50,48,"reversed"\r\n'
    '60, 70, "spaced"\r\n'
    '80,95,no quotes\r\n'
    '100,110,"unterminated\r\n'
)
# MPSub in time units: relative starts, fractions with many digits, "0.5" read as -0.5 (parse_line), a negative start,
# several text lines per event, the common factor of the time base.
files['legacy-mpsub.sub'] = (
    'TITLE=Legacy\nAUTHOR=someone\nFORMAT=TIME\n\n'
    '1 2.5\nHello\nworld\n\n'
    '0.5 1\nSecond {x}\n\n'
    '1.25 1.125\nthird\n\n'
    '-1.5 2\nnegative start\n\n'
    '2.123456789 1\nmany digits\n\n'
)
# MPSub in frames (FORMAT=25).
files['legacy-mpsub-frames.sub'] = (
    'FORMAT=25\n\n'
    '25 50\nframe one\n\n'
    '10 25\nframe two\nsecond line\n\n'
    '0 5\nzero gap\n'
)
# AQTitle: markers, multi-line events, an empty event ending the previous one, an out-of-order marker, CRLF.
files['legacy.aqt'] = (
    '-->> 25\r\nHello\r\nworld\r\n'
    '-->> 50\r\n\r\n'
    '-->> 75\r\nSecond {x}\r\n'
    '-->> 60\r\nout of order\r\n'
    '-->> 100\r\nlast|line\r\n'
)
# Failure fixtures: SubViewer text before any timing (AVERROR_INVALIDDATA), RealText with a second <window>
# (AVERROR_INVALIDDATA), a SAMI Start beyond INT64_MAX / 2 (AVERROR_PATCHWELCOME), an MPSub timestamp overflow
# (AVERROR_INVALIDDATA), a JACOsub header beyond 4095 bytes (AVERROR(ENOMEM)).
files['legacy-invalid.sub'] = '[INFORMATION]\n[TITLE]x\n[END INFORMATION]\ntext before any timing\n00:00:01.00,00:00:02.00\nx\n'
files['legacy-twowindows.rt'] = '<window duration="5">\n<time begin="1"/>one\n<window duration="9">\n<time begin="2"/>two\n'
files['legacy-huge.smi'] = '<SAMI><BODY>\n<SYNC Start=1000><P>ok\n<SYNC Start=99999999999999999999><P>huge\n</BODY></SAMI>\n'
files['legacy-mpsub-overflow.sub'] = 'FORMAT=TIME\n\n922337203685 1\ntext\n\n'
files['legacy-longheader.jss'] = ''.join(f'#S 1.5 directive line {i:04d} padding padding padding\n' for i in range(100)) + '0:00:01.00 0:00:02.00 text\n'
# Decode errors: three &nbsp; events out of four exceed -max_error_rate (status 69 after a complete output), one of three
# does not.
files['legacy-nbsp.smi'] = '<SAMI><BODY>\n<SYNC Start=1000><P>&nbsp;\n<SYNC Start=2000><P>real\n<SYNC Start=3000><P>&nbsp;\n<SYNC Start=4000><P>&nbsp;\n</BODY>\n'
files['legacy-nbsp-few.smi'] = '<SAMI><BODY>\n<SYNC Start=1000><P>one\n<SYNC Start=2000><P>&nbsp;\n<SYNC Start=3000><P>three\n</BODY>\n'
# Refused: the JACOsub date code and a SAMI random colour (no deterministic Native result).
files['legacy-date.jss'] = '0:00:01.00 0:00:02.00 today is \\D\n'
files['legacy-random.smi'] = '<SAMI><BODY>\n<SYNC Start=1000><P><font color="random">x</font>\n</BODY>\n'
# Plain ASCII .txt files over 400 bytes: tty_probe (the ANSI art demuxer, gated on the extension) scores 99 and beats
# jacosub's 51 and subviewer1's 50, so Native reads them as tty video (refused here); the short one stays JACOsub.
files['legacy-tty-jacosub.txt'] = ''.join(f'@{i * 10} @{i * 10 + 5} line number {i} here\n' for i in range(30))
files['legacy-tty-subviewer1.txt'] = 'Title\n******** START SCRIPT ********\n' + ''.join(f'[00:00:{i:02d}]\nline {i} of the script\n' for i in range(1, 40, 2))
files['legacy-short-jacosub.txt'] = ''.join(f'@{i * 10} @{i * 10 + 5} short line {i}\n' for i in range(5))
# SAMI texts whose ASS conversion reaches the 2048-byte AVBPrint before ff_htmlmarkup_to_ass's trailing \N strip: the
# first falls below it after the strip, the second does not; Native fails both packets with AVERROR(ENOMEM).
files['legacy-overflow-strip.smi'] = '<SAMI><BODY><SYNC Start=1000><P>' + 'a' * 1400 + '<i>x</i>' * 40 + '<br>' * 140 + '<SYNC Start=3000><P>next</BODY></SAMI>'
files['legacy-overflow-words.smi'] = '<SAMI><BODY>\n<SYNC Start=1000><P>' + '<i>word</i> ' * 300 + '\n<SYNC Start=3000><P>next\n<SYNC Start=5000><P>last\n</BODY></SAMI>\n'
# The bound itself: 2047 converted bytes (decoded) and 2048 (AVERROR(ENOMEM)).
files['legacy-overflow-edge.smi'] = '<SAMI><BODY>\n<SYNC Start=1000><P>' + 'a' * 2036 + '<i>x</i>\n<SYNC Start=3000><P>' + 'b' * 2037 + '<i>x</i>\n<SYNC Start=5000><P>end\n</BODY></SAMI>\n'
# Timestamps in libavformat's relative range (above INT64_MAX - 2^49), moved down by RELATIVE_TS_BASE on read.
files['legacy-relative.pjs'] = '1000,2000,"first"\n9223372036854775807,9223372036854775807,"max"\n'
files['legacy-relative-mpsub.sub'] = 'FORMAT=TIME\n\n1 1\nfirst\n\n922337203680 1.0000001\nmax\n\n'
files['legacy-relative.aqt'] = '-->> 9223372036854775000\nbig\n-->> 9223372036854775807\n'
for name, content in files.items():
    data = content if isinstance(content, bytes) else content.encode('utf-8')
    with open(os.path.join(HERE, name), 'wb') as f:
        f.write(data)
print('\n'.join(sorted(files)))
