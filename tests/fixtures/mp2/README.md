# MP1/MP2 fixtures

`generate.mjs` regenerates every file here. Run it from the repository root
with `node tests/fixtures/mp2/generate.mjs`. No third-party recordings are
involved.

- `s*-mp2.mp2` and `s*-mp2fixed.mp2`: synthetic `lavfi` signals (sine, seeded
  pink noise, click expressions), 0.6 s long, rendered and encoded by the
  pinned reference ffmpeg with its `mp2` and `mp2fixed` encoders. The set
  covers mono and stereo at 32/44.1/48 kHz and the MPEG-2 LSF rates
  16/22.05/24 kHz. The bit rates cover all five Layer II allocation tables.
- `l1-*.mp1` and `l2-*.mp2`: constructed frames. The reference has no Layer I
  encoder, and its mp2 encoders write only mono or plain stereo, so these are
  written bit by bit by a seeded generator. The generator covers:
  - tonal mantissas over every allocation class, with grouped quantization
    and all scfsi codes;
  - joint stereo at every bound (`mode_ext` cycling), intensity stereo
    (bound 4) and dual channel;
  - CRC words computed over the section `handle_crc` checks;
  - MPEG-1, MPEG-2 and MPEG-2.5 rates, with alternating padding slots.

  Ancillary bits fill each frame.

`manifest.json` records the size and SHA-256 of each file. It also records
SHA-256 digests of the reference's untrimmed float output (default NEON
window and `-cpuflags 0`), the untrimmed fixed output, the default
fixed-decoder WAV file and the `-c copy -bitexact -f framecrc` file. The unit
suite checks those digests without running the reference, and the
differential suite compares against the live reference. The output is
reproducible for the recorded reference.
