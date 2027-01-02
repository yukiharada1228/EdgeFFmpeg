# ProRes encoder (prores / prores_aw)

The Anatoliy ProRes encoder is adapted from pinned FFmpeg 9.0.2 `libavcodec/proresenc_anatoliy.c` (`946fcce07b6dcd0331c8cc609192aeff5e1924f8`), with the `proresdata.c` tables and the 10-bit `jfdctint_template.c` forward DCT that `fdctdsp.c` selects for `bits_per_raw_sample` 10 on every architecture (the aarch64 NEON transform only replaces the 8-bit one). Provenance is in `packages/avcodec/NOTICE-PRORES` and, for the MOV layout, `packages/containers/NOTICE-MOV-VIDEO`. Both encoder names (`prores` and `prores_aw`) are the same `FFCodec` upstream and produce identical packets; only the stream `encoder` metadata (`Lavc prores` / `Lavc prores_aw`) differs.

## API

`createProresEncoder({width, height, pixelFormat, profile?, vendor?, interlaced?, maxPacketBytes, signal?})` in `@edge-ffmpeg/avcodec` validates like `prores_encode_init` and returns `{info, encode(frame)}`. `info` carries the effective profile, the codec tag (`apco apcs apcn apch ap4h ap4x`), `bitsPerCodedSample` (32 with alpha, otherwise 0) and `bitsPerRawSample` 10. `encode` takes a `VideoFrameData` with little-endian 16-bit planes and any even row stride, and returns an owned keyframe packet.

| Input | Profiles | Default |
|---|---|---|
| `yuv422p10le` | 0 proxy, 1 lt, 2 standard, 3 hq | 2 (`apcn`) |
| `yuv444p10le` | 4 4444, 5 4444 XQ | 4 (`ap4h`) |
| `yuva444p10le` | 4, 5 (16-bit alpha channel) | 4 |

Samples are read as `int16_t` exactly like `get()`, so values above 1023 (which the rawvideo decoder passes through unmasked) follow Native. Frame colour values go through `int_from_list_or_default`: absent values write UNSPECIFIED (2), values outside the accepted lists write 0.

Refusals (`ProresError`): odd width, dimensions above 65534x65535, a vendor that is not exactly four UTF-8 bytes, profiles outside 0-5 or mismatched with the pixel format (all `invalid-argument`, Native exit 234); other pixel formats; interlaced heights whose field macroblock rows would read outside the picture natively (see below); malformed frame storage, packet budgets and cancellation.

## Kernel

Per slice (8/4/2/1 macroblocks, left to right) the planes go through the 10-bit islow DCT (`PASS1_BITS` 1, `OUT_SHIFT` 2; int32 sums, products through unsigned 32-bit multiplication, int16 stores), DC coding with the adaptive `ff_prores_dc_codebook` and sign-folded deltas, and AC run/level coding along the progressive or interlaced scan across all blocks of the slice. Quantisers are `QMAT_LUMA/CHROMA[profile] * qp`; the per-slice `qp` starts at `qp_start_table[profile]` for each picture and the rate loop raises or lowers it while the slice misses the ±12% byte window of `bitrate_table`. Slices that touch the right or bottom edge use `subimage_with_fill` (edge replication) and, as upstream, skip the rate loop. The alpha plane is always filled (10-bit to 16-bit `<< 6`, with the upstream double shift of the replicated last column) and coded as runs and 7/16-bit differences. Interlaced encoding writes two field pictures (top first, frame flag `0x04`).

## CLI

Declared rawvideo input (`-f rawvideo -pix_fmt yuv422p10le|yuv444p10le|yuva444p10le -s WxH`, optional `-framerate` or input `-r` between 5 and 101 fps) with `-c:v prores|prores_aw` (also `-vcodec`, `-codec:v`) into `-f mov` / `*.mov` or `-f framecrc`.

| Option | Behaviour |
|---|---|
| `-profile[:v]` | Decimal integers and the `avctx.profile` constants (`unknown`, `main10`, `default`, `max`, `min`, `none`, `all`) as in `set_string_number`; other identifiers such as `hq` or `proxy` fail like Native (exit 234); other expression syntax (`1.5`, `PI`, `1+1`) is refused explicitly |
| `-vendor` | Four-byte vendor ID, default `fmpg` |
| `-flags` | `bitexact` and `ildct` only (AV_OPT_TYPE_FLAGS `+`/`-` syntax); `ildct` selects the interlaced path and MOV `fiel` 0x020e (Native reports `AV_FIELD_BT` for progressive rawvideo frames) |
| `-fflags bitexact`, `-bitexact` | Omit the MOV `©swr` and framecrc `#software` strings |
| `-bits_per_mb`, `-quant_mat` | Accepted and unused, as Native (they are `prores_ks` options); a diagnostic is reported |
| `-frames:v`, `-vframes`, `-map 0:v` | Frame limit and the single stream mapping |

Either codec or format bitexact turns the MOV compressor name into `Lavc <encoder>`; otherwise it is `Lavc63.1.102 <encoder>`. Errors are placed in Native order: input open (254), profile syntax (234), overwrite policy, encoder initialisation (234), and nothing is published on failure. MOV output needs the packet sizes before the payload on the sequential `WriteHandle`, so a bounded first pass encodes to record sizes (and validates the box layout before the output is opened) and a second pass re-encodes the identical payload.

## Refused forms

- `-c:v prores_ks`: `The prores_ks encoder is not implemented` (a separate follow-up; Native has it, so the registry policy is an explicit refusal rather than unknown-encoder emulation).
- Other input pixel formats (Native converts through swscale), any output `-pix_fmt`, `-s`, `-r`, `-aspect`, colour options, `-metadata`, filters and seeking: explicit unsupported-option refusals before any output is opened.
- Incomplete trailing rawvideo frames and rates that trigger the rawvideo stream-info probe (below 5 or from 101 fps).
- Interlaced heights that are a multiple of 16 but not of 32, and odd heights whose top field would have an empty fill row: Native reads beyond the picture (or before its fill buffer) there.
- MOV layouts that need version-1 duration boxes, `co64` or a 64-bit `mdat`.

## Paths

The `linear` API (`createProresEncoder`) and the CLI backend (`executeProresOutput`, dispatched from `createMediaBackend` for rawvideo input with a ProRes output codec) into MOV and framecrc. ProRes is an encoder, so the filter-graph, stream and timed/actor paths do not apply.

## Evidence

- `tests/unit/prores-encoder.test.ts`: an independent BigInt restatement of the 10-bit islow DCT on random, extreme and wrapped blocks; a floating-point DCT-II bound; a naive bitstream decoder that re-reads every frame/picture/slice header, DC/AC codeword and alpha run of packets for all profiles, pixel formats, edge and interlaced geometries and padded strides and compares them with naive pixel fetch, DCT and truncating quantisation; refusal, budget and option-parser coverage.
- `tests/unit/mov-video-mux.test.ts`: `build_chunks` restatement, box-by-box layout checks (clocks, stsz/stsc/stco, depth, fiel, udta), packet-plan validation and abort/commit behaviour.
- `tests/differential/prores-encoder.test.ts`: byte-exact MOV and framecrc comparisons with the pinned reference binary across every profile and pixel format at 70x38, 64x32 and 200x50 (non-multiple-of-16 width and height included), interlaced encoding, identity/bitexact combinations, vendor and profile syntax, NTSC and other rates, zero/one-frame and empty inputs, multi-chunk layouts, Native error statuses and the explicit refusals, plus API packets compared with the sample payloads of Native MOV files.
