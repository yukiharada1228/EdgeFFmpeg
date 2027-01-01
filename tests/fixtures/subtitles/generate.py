#!/usr/bin/env python3
# Writes the hand-made SRT/ASS fixtures of tests/fixtures/subtitles (see README.md). Byte-exact: every file is spelled out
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

for name, content in files.items():
    data = content if isinstance(content, bytes) else content.encode('utf-8')
    with open(os.path.join(HERE, name), 'wb') as f:
        f.write(data)
print('\n'.join(sorted(files)))
