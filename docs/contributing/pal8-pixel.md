# Indexed palette conversion and resizing

Direct frame conversion and bicubic resizing now accept `pal8` source data.
Palette channels are read from the owned BGRA palette plane; Native rounds and
clips its palette YUV table before filtering. Alpha is interpolated independently
for alpha-bearing output. Indexed output follows pinned `vf_scale`: BGR8 error
diffusion indices and a fixed opaque 256-entry BGR8 palette. Same-size identity
conversion preserves the input palette. Output owns both index and palette
planes, and frame/state limits account for both storage and dither history.

The pinned canonical Native reference matches 504 complete output files per
Node/workerd runtime across 42 advertised source/destination pairs, odd/even
source dimensions, unchanged/up/down size, scalar and selected-host arithmetic.
Cases include palette-to/from RGB, gray, YUV, systematic low-color and mono
formats where the APIs advertise support. The YA8 matrix additionally expands
to 384 outputs per runtime because palette-to-YA8 resizing is now connected.

Forty-eight four-frame Native commands per runtime verify persistent error
diffusion from palette, RGBA, gray and YUV420P sources into pal8/rgb8/bgr8.
Restoring fresh resize contexts after each of the three interior frame boundaries
matches the complete Native file (144 resumed variants per runtime). These are
in-memory Node/actual workerd checks, not durable R2 or worker-replacement claims.

PNG palette filter input checks also pass, but the full PNG filter connection is
still being implemented: high-depth conversion/resize paths are missing. This
foundation does not certify full PNG, arbitrary color metadata, every CPU profile,
production resources or complete distributed checkpoint behavior.
