# Fragmented MP4/MOV output and the ismv muxer

`packages/containers/src/mp4/mov-fragment.ts` ports the fragmenting half of the pinned `libavformat/movenc.c` (commit
`946fcce0`) for the one-input/one-output MP4 stream-copy path: `-movflags frag_keyframe`, `empty_moov`,
`default_base_moof`, `omit_tfhd_offset`, `separate_moof`, `frag_every_frame`, `skip_trailer`, `-frag_duration`,
`-min_frag_duration`, `-frag_size` and `-fragment_index` for the `mp4` and `mov` muxers, and the `ismv` muxer (Smooth
Streaming: always fragmented, 10 MHz track clocks, `tfxd` boxes). Output is byte-exact with the pinned Native reference on
the scoped subset below. See `packages/containers/NOTICE-MOV-FRAGMENT`.

```ts
await ffmpeg.exec(['-i','/in.mp4','-c','copy','-movflags','frag_keyframe+empty_moov+default_base_moof','/out.mp4']);
await ffmpeg.exec(['-i','/in.mp4','-c','copy','-frag_duration','2000000','/out.mp4']);
await ffmpeg.exec(['-i','/in.mp4','-c','copy','/out.ismv']); // or -f ismv, .isma
```

## Modules

- `mov-fragment.ts`: `resolveMovFragmentFlags(mode, settings)` applies `mov_init`'s implicit flags (any fragmentation
  method sets `FRAGMENT`; `ismv` adds `empty_moov`, `separate_moof` and `negative_cts_offsets`; `default_base_moof` clears
  `omit_tfhd_offset`) and `mov_write_header`'s default `frag_keyframe`. `planMovFragments(plan, demuxOrder, streams,
  options)` simulates the whole muxer over the copy plan without payloads and returns the file as literal boxes and packet
  references; `muxMovFragments` writes it, buffering the payloads of the fragment being cut (bounded by a budget) and owning
  the output transaction. `ftyp` is `mov_write_ftyp_tag` for the fragmented modes.
- `mov-variant.ts`: `buildMovFragmentMovie` is the MOV-family moov writer in fragment form: a trak for every track, no
  `edts` (`use_editlist` is 0), tkhd/mdhd/mvhd clocks from the fragment state, `mvex`/`trex` after the traks, MODE_ISM's
  version-1 tkhd/mdhd with all-ones durations and the `ismv` writer mode (ISO languages and C-string handlers, no `btrt`,
  no compressor name, iTunes `udta`).
- `aac-copy-clock.ts`: `createAacCopyClock` takes the output time base, so the audio streamcopy `av_rescale_delta` of
  `mux_fixup_ts` also produces the 10 MHz ismv clock. `planMp4Copy` accepts `timeBase` for that.
- `packages/avformat/src/mp4-fragment-options.ts`: `set_string_number`/`write_number` for the options above.
- `packages/avformat/src/mp4-copy.ts`: option parsing, the Native header failures, stream description and the fragment
  layout, all before the output opens.

## The simulated muxer

The packet sequence movenc.c sees is not the plan order, so the port replays the layers in front of it:

- **Demux order.** `mov_find_next_sample`'s order (the input's `interleavedPacketHeaders`) is what
  `av_interleaved_write_frame` receives.
- **mux.c interleaver.** `ff_interleave_add_packet` inserts behind the stream's last queued packet with
  `interleave_compare_dts` (exact `av_compare_ts`, ties by stream index); `ff_interleave_packet_per_dts` releases the head
  once every stream has a queued packet or the queue spans more than `max_interleave_delta` (10 s); `av_write_trailer`
  flushes the rest. What is still queued is what `ff_interleaved_peek` shows `mov_flush_fragment` when it fixes the end of
  a track that did not cause the cut.
- **avoid_negative_ts.** Fragmenting without `delay_moov` sets `use_editlist` to 0 and `avoid_negative_ts` to `MAKE_ZERO`
  (ismv keeps the disabled default of `AVFMT_TS_NEGATIVE` because of `negative_cts_offsets`): the first written packet and
  the queue give the smallest dts, and every stream is shifted by `av_rescale_q_rnd(-ts, tb, st_tb, AV_ROUND_UP)`. Each
  track's first sample is then moved to dts 0 (its duration grows), as `ff_mov_write_packet` does without edit lists.
- **movenc.c.** `mov_write_single_packet` (`check_pkt` twice, the `frag_duration`/`frag_size`/`frag_keyframe`/
  `frag_every_frame` cut with `min_frag_duration`, `dts_shift` for negative CTS offsets), `ff_mov_write_packet` (the next
  fragment's first dts from `start_dts + track_duration`, ismv's rewritten first pts, the AAC skip-samples duration,
  `start_cts`, `end_pts`), `mov_flush_fragment` (peeked ends, the estimated last duration, the first moov with its `mdat`
  when `empty_moov` is not set, `data_offset`, one moof or one per track with `separate_moof`), `get_cluster_duration`,
  `mov_write_moof_tag` (sizing pass, then `tfra` entries at the moof position), `mov_write_tfhd_tag` (default duration,
  size and sample flags from the second sample; ismv writes only the flags), `tfdt` (not in ismv), `mov_write_trun_tag`
  (version 1 with negative CTS offsets, one trun per contiguous run, the `omit_tfhd_offset` zero data offsets),
  `mov_write_tfxd_tag`, and `mov_write_trailer`'s final flush and `mfra`/`tfra`/`mfro` (omitted with `skip_trailer`).

## Layout

- **ftyp.** mp4: `isom` (`iso5` with `default_base_moof`, `iso6` with negative CTS offsets), then `iso6` unless negative
  CTS offsets are used, `dby1` with AC-3, and (without `default_base_moof`) `isom` with negative offsets, `iso2`, `avc1`
  with H.264; always `mp41`. mov: `qt  `. ismv: `isml` with `piff`. No `free`/`mdat` placeholder.
- **moov.** Written at the header with `empty_moov` (and always in ismv): no samples, mvhd duration 0 and
  next_track_ID 2, zero (ismv: all-ones) tkhd/mdhd durations, empty stts/stsc/stsz/stco, `btrt`/`esds` rates from the
  codec bit rate. Otherwise it is written when the first fragment is cut (once every track has a sample), with the first
  fragment's samples in the stbl (stss, sdtp, ctts, the AAC roll group as in the nonfragmented writer), tkhd from
  `calc_pts_duration` (no edit list) rounded up to the movie clock, mdhd `track_duration`, followed by an `mdat` with
  those samples in write order. `mvex` with one `trex` per track precedes `udta`.
- **Fragments.** `moof` (`mfhd` sequence from `fragment_index`), one `traf` per track with samples, then `mdat` with the
  payloads grouped by track.

## Codecs and refusals

Scoped inputs are those of the MOV-family copy path ([MOV-family muxers](mov-family-muxers.md)): H.264, MPEG-4 Part 2
and AAC-LC in mp4, mov and ismv, MJPEG in mov, every stream `copy`, with that path's source refusals.

Native refusals, reproduced with the Native log lines and exit status before any output is opened (Native leaves an empty
file; EdgeFFmpeg creates none):

- Option values: an undefined name (`Undefined constant or missing '(' in '...'`, `Unable to parse "movflags" option value
  "..."`, `Error setting option ... to value ....`, exit 234), out-of-range integers (`Value ... for parameter '...' out of
  range [...]`, exit 222, with `%f` printing every integer digit or `inf`). `-movflags` follows `write_number`'s
  `AV_OPT_TYPE_FLAGS` branch instead of the int range: a `+`/`-` token is combined with the stored value read as
  `unsigned int` in 64-bit arithmetic (`(int64_t)d` saturates as on arm64), the result must pass the 32-bit flags test
  (`Value ... for parameter 'movflags' is not a valid set of 32bit integer flags`, exit 222), and 2^31..2^32-1 are stored
  through an `int` (`4294967295` and `all` reach the `hybrid_fragmented`+`faststart` refusal; bits 25..31 name no flag
  and change nothing). Named flags, decimal integers, `+`/`-` and the `none`/`all`/`default`/`min`/`max` constants are
  parsed like `av_opt_set`; other expressions (`*`, `|`, SI suffixes, fractions) are refused as not implemented.
- `hybrid_fragmented` with `faststart`: `Setting both hybrid_fragmented and faststart is not supported.` (exit 234).

`faststart` combined with fragmentation is accepted: movenc.c ignores it in the fragmented trailer, and the output is the
same as without it.

Refused as not implemented (exit 1), before the output opens:

- `dash`, `cmaf`, `global_sidx` (no `sidx`), `frag_custom`, `frag_discont`, `delay_moov`, `hybrid_fragmented`, `isml`
  (the live manifest), `rtphint`, `write_colr`, `write_gama`, `use_metadata_tags`, `prefer_icc`, `skip_sidx`,
  `disable_chpl`, and `negative_cts_offsets` outside ismv. The `dash` muxer drives its own single-track movenc.c
  configuration with these flags; see [DASH muxer](dash-muxer.md).
- `-movflags` that do not fragment (`faststart` alone, ...), `-movflags` and the fragmentation options for ipod/3gp/3g2/psp,
  `-ism_lookahead` (`tfrf`, which seeks back into written fragments), `-frag_interleave`, `-use_editlist` and the other
  movenc.c options (refused as unsupported options).
- mov_text tracks, streams without packets, MJPEG in mp4/ismv, fragments above 4 GiB.
- The encoder routes (mpeg4, AAC, AC-3, ALAC, raw H.264/HEVC input, text subtitles) refuse `-movflags` as before.

## Evidence

Native reference `.build/reference/ffmpeg` (darwin-arm64 pin, sha256 `1b86106f…`), checked through `pinnedReference()` by
every test.

`tests/differential/mp4-fragment.test.ts` (9 tests; every byte-exact case compares whole-file md5 and Native
`-c copy -f framemd5` of both files):

- The 85 `compat/behavior-specs/mp4-demux` inputs and the 26 H.264 MP4 corpus inputs, with and without
  `-fflags +bitexact`, in five modes (mp4 `frag_keyframe`; mp4 `empty_moov+default_base_moof`; mp4 `-frag_duration
  100000`; ismv; mov `frag_keyframe+separate_moof+omit_tfhd_offset`): 1110 byte-exact outputs.
- Native-generated inputs: MPEG-4 with 6-frame GOPs + stereo AAC (video+audio interleaved), MPEG-4 with B-frames,
  44.1 kHz audio only, three streams with languages, a mono AAC pair, 1 s of video against 12 s of audio (the interleaver's
  10 s delta and trailer flush) and H.264 + AAC: 13 mp4 flag/option combinations (frag_keyframe, empty_moov,
  default_base_moof, separate_moof, omit_tfhd_offset, frag_duration, min_frag_duration, frag_every_frame, frag_size,
  skip_trailer, fragment_index, faststart), mp4 without bitexact, ismv with and without bitexact and with frag_duration,
  two mov combinations, and MJPEG in mov with three combinations: 136 byte-exact outputs.
- `.ismv`/`.isma` extension selection and `av_opt_set` token forms (`a++b`, a bare number, `-` removal, `none`).
- `-movflags` 32-bit flags semantics (values at and above 2^31, 64-bit `+`/`-` combination, the flags test, saturation)
  and `%f` of long out-of-range integer values: 4 accepted outputs (one byte-exact fragmented, three plain mp4 by
  framemd5) and 9 refusals.
- Native option and `mov_init` refusals (8) and the unported flags/shapes (15), none of which opens an output.

`tests/unit/mp4-fragment.test.ts` (8 tests) restates the rules independently: `mov_init`'s implicit flags, the ftyp brand
table, `set_string_number` token parsing and range errors, the `AV_OPT_TYPE_FLAGS` branch against a BigInt restatement, a frag_keyframe/empty_moov/default_base_moof file built box by
box (tfhd defaults from the second sample, trun first-sample flags, tfdt, mfra/tfra/mfro, the empty mvhd and trex), the
MAKE_ZERO shift with each track starting at dts 0, the 10 MHz `av_rescale_delta`, refusals and the output transaction.

Not covered: Workers/workerd runs (not executed in this change), Linux reference evidence, the encoder routes, `dash`
(follow-up capability), files above 4 GiB.
