#!/usr/bin/env python3
# Writes the hand-made SRT/ASS/WebVTT/MicroDVD/MPL2/LRC fixtures of tests/fixtures/subtitles (see README.md). Byte-exact: every file is spelled out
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
for name, content in files.items():
    data = content if isinstance(content, bytes) else content.encode('utf-8')
    with open(os.path.join(HERE, name), 'wb') as f:
        f.write(data)
print('\n'.join(sorted(files)))
