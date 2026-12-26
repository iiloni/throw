# Test fixtures

Every file here is generated, so nothing in this directory carries a third party's copyright.
Regenerate a fixture with the command beside it rather than replacing it with a found file.

## `video.mp4`

One second of FFmpeg's built-in `testsrc` pattern: 320x180, 12 fps, H.264 Baseline, no audio.
The attachment tests assert its size, length and frame rate, so keep them.

```sh
ffmpeg -y -f lavfi -i testsrc=size=320x180:rate=12:duration=1 \
  -c:v libopenh264 -profile:v constrained_baseline -pix_fmt yuv420p -an \
  -movflags +faststart -fflags +bitexact -flags:v +bitexact -map_metadata -1 \
  e2e/fixtures/video.mp4
```

## `gop.m2ts` and `still.webm`

Six seconds of a grey that gets lighter every second: 64x36, 10 fps, no audio. The tests of the
frames agents see tell the second from the grey. `gop.m2ts` is H.264 in MPEG-TS, which has no index of
its keyframes, one every three seconds. `still.webm` is VP8 like a browser's recording: piped, so it
does not say how long it is, and without the frames from 2 to 4 seconds and after 5.

```sh
grey="nullsrc=s=64x36:r=10:d=6,geq=lum='20+30*floor(T)':cb=128:cr=128"
ffmpeg -y -f lavfi -i "$grey" -c:v libopenh264 -b:v 60k -g 30 -pix_fmt yuv420p \
  -f mpegts e2e/fixtures/gop.m2ts
ffmpeg -f lavfi -i "$grey,select='lt(t,2)+gte(t,4)*lt(t,5)'" -fps_mode vfr \
  -c:v libvpx -b:v 60k -g 999 -f webm - > e2e/fixtures/still.webm
```
