# Audio path and its switches

The core's mixer (Dolphin's `Mixer`, two granule FIFOs: DMA for sound effects
and voices, streaming for disc audio) is pulled by a producer in the worker
(`src/audio-pcm-producer.js`) into a shared ring that an AudioWorklet plays
(`src/audio-pcm-ring.js`, `src/audio-worklet-processor.js`).

## Rate control (`?audiorate`)

Without it, the latency the ring sheds (its target comes down from 120 ms to
its floor) and the catch-up after a slow stretch (a state load: the JIT wave
runs the core at 70-90 % for a few seconds) both go out through the mixer:
its queue overflows (an audible skip) or runs dry (a looped granule, a fill).

With it:

- the worklet plays the latency over its target up to `audioratemax` ppm
  faster (linear interpolation, slewed, a 4 ms dead band), a copy at 0 ppm;
- a pull never takes more than the shorter FIFO holds while the ring has
  20 ms, and the longer FIFO is pulled back before it overflows (patch 0216
  reports each FIFO's depth).

| switch | values | default |
|---|---|---|
| `?audiorate` | `1` on, `0` off | on under V8 (Chrome, Edge) and SpiderMonkey (Firefox); off under JavaScriptCore (Safari, iPhone, and Chrome, Edge or Firefox on iOS) and unknown engines. The engine is detected (`src/wasm-engine.js`); the test override `?wasmengine=v8` turns the rate control on as well |
| `?audioratemax` | 1000-10000 ppm | 10000 (+1 %, +17 cents) |

Measured on a Mac (drop-meter `--audio-trace`, 2026-11-03, per visit, skips /
fills / seconds over 100 ms of latency): 1P 61.5 / 168.8 / 18.0 -> 7.0 /
108.2 / 16.4; 2P 54.4 / 236.0 / 18.2 -> 5.2 / 184.5 / 16.8; in the race 0
skips, 0 fills, latency 75 ms (79 without). The fills left are the slow
seconds after a load, when the game makes less sound than is played.

Firefox (headless, `drop-meter --browser firefox`, state loaded at +6 s,
6 + 6, warm visit): 215.8 / 292.2 / 16.1 -> 2.2 / 11.0 / 12.7; in the race 61
skips and 82 fills -> 0.8 and 1.5, latency 69 ms (75 without). Without it,
Firefox skips even in the race (the cause not investigated).

TODO before turning it on elsewhere: Safari on a Mac and an iPhone (the
worklet runs only at 48 kHz under JavaScriptCore), each an A/B with
`--audio-trace`.

With the rate control the mixer's queue is 80 ms (Dolphin's default) rather
than 40: the producer keeps it at ~8 ms itself, so its size is only where it
overflows, and a core catching up after a slow frame (~50 ms of sound in one
10 ms tick) overflowed 40 ms: a skip, then the pull emptied the queue into gap
fills. On a heavy 3D scene at 97-100 % speed (30 s): 62
fills and 35 skips -> 5 and 0, latency +9 ms.

## Stretch (`?audiostretch`)

When the sound comes in slower than it plays (the core behind, or the
worker's ticks late on a busy machine) the ring runs dry, or the mixer loops
its last granules and fades them out: the sound breaks up. With the stretch
the worklet plays it slower at the same pitch instead
(`src/audio-time-stretch.js`, WSOLA: 16 ms Hann frames every 8 ms of output,
each moved within 3.3 ms to where it best continues the previous one).

- The worklet decides, every quantum, from the ring's fill against the
  producer's floor (header `STRETCH_FLOOR_FRAMES`): it runs on the audio
  thread, which keeps time when the worker does not. Past a 10 ms dead band
  under the floor, 1 % slower a ms, down to 0.75, slewed (0.2 % a ms).
- The floor is then at least 60 ms (40 without): at 0.75 the ring settles
  35 ms under it, where the stretcher still has the 19 ms it reads ahead.
- The producer keeps its per-FIFO cap down to a 4 ms ring (20 ms without):
  above it the stretch covers the shortage, a mixer loop would break it up.
- At a ratio of 1 the input itself is the best continuation, the frames line
  up, and the plain copy takes over where the next frame would start: no
  seam either way (`tests/audio-time-stretch.test.mjs`).

On by default with the rate control; `?audiostretch=0` turns it off.

Measured on a second PC (Chrome 158, the same scene at 96-100 % speed, 3
rounds of 40 s, `build/remote/remote-audio-ab.mjs`), before (no stretch, a
40 ms mixer queue) -> now: mixer fills 52-68 -> 0, skips 0-1 -> 0, underruns
0 -> 0, 15-36 s of the 40 played stretched (the most at 96.5 %), the ring
45-50 -> 48-57 ms and the mixer 9-12 -> 6-9 ms.

## Other switches

| switch | what |
|---|---|
| `?audiotransport=legacy` | scheduled buffers instead of the AudioWorklet |
| `?audiolead=S` | the ring's floor, seconds (0.02-0.12 on the worklet path; 40 ms default) |
| `?audiobuffer=MS` | the mixer's AudioBufferSize (16-200; 80 ms with the rate control, 40 with the worklet without it, else the core's 80) |

Diagnostics: `validationAudioTrace` (harness) records the producer every
100 ms (ring target and fill, each FIFO's depth, skips, fills, pulls, rate);
the ring's snapshot counts the frames played stretched (`stretchedFrames`);
`validationReadAudioQueue` the mixer's skips and fills, the throttle trim and
the VI phase lock.
