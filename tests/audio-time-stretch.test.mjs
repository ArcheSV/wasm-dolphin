import test from "node:test";
import assert from "node:assert/strict";
import {
  AUDIO_PCM_HEADER,
  AUDIO_PCM_STATE_RUNNING,
  audioPcmAvailableFrames,
  audioPcmFreeFrames,
  consumeAudioPcm,
  createAudioPcmRing,
  snapshotAudioPcmRing,
  writeAudioPcm,
} from "../src/audio-pcm-ring.js";
import { STRETCH_DEAD_BAND_MS, STRETCH_FRAME, STRETCH_SEARCH, TimeStretcher } from "../src/audio-time-stretch.js";

// While fed, the ring holds FED frames; the floor is raised above them to get the wanted ratio.
const FED = 4096;
function rig(signal) {
  const ring = createAudioPcmRing();
  let written = 0;
  const feed = (frames) => {
    const n = Math.min(frames, audioPcmFreeFrames(ring.header));
    const src = new Int16Array(n * 2);
    for (let i = 0; i < n; i += 1) {
      src[2 * i] = Math.round(8192 * signal(written + i, 0));
      src[2 * i + 1] = Math.round(8192 * signal(written + i, 1));
    }
    written += writeAudioPcm(ring, src, n, 2);
  };
  Atomics.store(ring.header, AUDIO_PCM_HEADER.STATE, AUDIO_PCM_STATE_RUNNING);
  const result = { consumedFrames: 0, underrunFrames: 0, flushed: false, epoch: 0, stretcher: new TimeStretcher() };
  const play = (quanta, ratio, { keepFed = true, ratePpm = 0 } = {}) => {
    const floor = ratio < 1 ? Math.round(FED + 48 * (STRETCH_DEAD_BAND_MS + (1 - ratio) * 100)) : 0;
    Atomics.store(ring.header, AUDIO_PCM_HEADER.STRETCH_FLOOR_FRAMES, floor);
    Atomics.store(ring.header, AUDIO_PCM_HEADER.RATE_PPM, ratePpm);
    const left = [], right = [];
    for (let q = 0; q < quanta; q += 1) {
      if (keepFed) feed(FED - audioPcmAvailableFrames(ring.header));
      const L = new Float32Array(128), R = new Float32Array(128);
      consumeAudioPcm(ring, L, R, 128, result);
      left.push(...L);
      right.push(...R);
    }
    return { left, right };
  };
  return { ring, result, feed, play };
}

const sine = (hz) => (i, channel) => Math.sin((2 * Math.PI * hz * i) / 48000 + channel);

// From the upward zero crossings.
function frequency(samples) {
  const crossings = [];
  for (let i = 1; i < samples.length; i += 1) {
    if (samples[i - 1] < 0 && samples[i] >= 0) crossings.push(i - samples[i] / (samples[i] - samples[i - 1]));
  }
  return (48000 * (crossings.length - 1)) / (crossings.at(-1) - crossings[0]);
}

test("stretch: at 0.8 the input goes 0.8 times as fast, the pitch stays, nothing is silent", () => {
  const r = rig(sine(440));
  r.play(10, 1);
  r.play(60, 0.8); // the ratio takes 100 ms to get there
  assert.ok(Math.abs(r.result.stretcher.ratio - 0.8) < 1e-9, `${r.result.stretcher.ratio}`);
  const consumedBefore = snapshotAudioPcmRing(r.ring).consumedFrames;
  const stretchedBefore = snapshotAudioPcmRing(r.ring).stretchedFrames;
  const { left } = r.play(375, 0.8); // 1 s of output
  const consumed = snapshotAudioPcmRing(r.ring).consumedFrames - consumedBefore;
  assert.ok(Math.abs(consumed / 48000 - 0.8) < 0.02, `input per output ${consumed / 48000}`);
  assert.ok(Math.abs(frequency(left.slice(4800)) - 440) < 2, `pitch ${frequency(left.slice(4800))} Hz`);
  // windows added out of phase would make the level of the sine dip
  const peak = (from, to) => Math.max(...left.slice(from, to).map(Math.abs));
  for (let from = 4800; from + 960 <= left.length; from += 960) {
    assert.ok(Math.abs(peak(from, from + 960) - 0.25) < 0.02, `peak ${peak(from, from + 960)} at ${from}`);
  }
  const snap = snapshotAudioPcmRing(r.ring);
  assert.equal(snap.underrunEvents, 0);
  assert.equal(snap.stretchedFrames - stretchedBefore, 375 * 128);
});

test("stretch: from the plain copy and back without a seam", () => {
  const r = rig(sine(300));
  const out = [];
  for (const [quanta, ratio] of [[20, 1], [100, 0.9], [60, 1], [20, 1]]) out.push(...r.play(quanta, ratio).left);
  // largest step of a 300 Hz sine between two frames, with some margin: a click exceeds it
  const bound = (2 * Math.PI * 300 / 48000) * 0.25 * 1.2;
  for (let i = 1; i < out.length; i += 1) {
    assert.ok(Math.abs(out[i] - out[i - 1]) <= bound, `step ${Math.abs(out[i] - out[i - 1])} at ${i}`);
  }
  assert.equal(r.result.stretcher.active, false, "handed back once off");
  // the last quanta are the plain copy again
  const tail = r.play(4, 1).left;
  const read = Atomics.load(r.ring.header, AUDIO_PCM_HEADER.READ_INDEX) >>> 0;
  const first = read - 4 * 128;
  for (let i = 0; i < tail.length; i += 1) {
    assert.ok(Math.abs(tail[i] - Math.round(8192 * Math.sin((2 * Math.PI * 300 * (first + i)) / 48000)) / 32768) < 1e-6);
  }
});

test("stretch: a positive rate while stretched first hands back, then resamples as before", () => {
  const r = rig(sine(200));
  r.play(40, 0.85);
  assert.equal(r.result.stretcher.active, true);
  r.play(8, 1, { ratePpm: 5000 }); // enough for the stretcher to hand back
  assert.equal(r.result.stretcher.active, false);
  const resampledBefore = snapshotAudioPcmRing(r.ring).resampledFrames;
  r.play(10, 1, { ratePpm: 5000 });
  assert.equal(snapshotAudioPcmRing(r.ring).resampledFrames - resampledBefore, 1280);
});

test("stretch: input too short to start keeps the plain copy; running short is silence and an underrun, then it goes on", () => {
  const r = rig(sine(440));
  r.feed(STRETCH_FRAME + STRETCH_SEARCH - 1);
  r.play(1, 0.8, { keepFed: false });
  assert.equal(r.result.stretcher.active, false, "too short to start");
  r.feed(4000);
  r.play(10, 0.8, { keepFed: false });
  assert.equal(r.result.stretcher.active, true);
  r.play(60, 0.8, { keepFed: false });
  const starved = snapshotAudioPcmRing(r.ring);
  assert.ok(starved.underrunEvents > 0);
  r.feed(4000);
  const { left } = r.play(20, 0.8, { keepFed: false });
  assert.ok(Math.max(...left.slice(-640).map(Math.abs)) > 0.2, "plays again once fed");
});

test("stretch: an epoch flush or a stop resets it", () => {
  const r = rig(sine(440));
  r.play(20, 0.8);
  assert.equal(r.result.stretcher.active, true);
  Atomics.store(r.ring.header, AUDIO_PCM_HEADER.EPOCH, 1);
  r.play(1, 0.8, { keepFed: false });
  assert.equal(r.result.stretcher.active, false);
  assert.equal(r.result.stretcher.ratio, 1, "the controller starts over");
});

test("stretch controller: the smoothed fill against the floor, a dead band, 1 % a ms past it, down to 0.75, slewed, exactly 1 again", () => {
  const s = new TimeStretcher();
  const floor = 2880;
  assert.equal(s.ratioFor(floor - 48 * (STRETCH_DEAD_BAND_MS - 1), floor, 128), 1, "inside the band");
  s.reset();
  let r = 1;
  for (let i = 0; i < 2; i += 1) r = s.ratioFor(floor - 48 * (STRETCH_DEAD_BAND_MS + 10), floor, 128);
  assert.ok(r < 1 && 1 - r <= 2 * 0.002 * 128 / 48 + 1e-12, `slewed: ${r}`);
  for (let i = 0; i < 400; i += 1) r = s.ratioFor(floor - 48 * (STRETCH_DEAD_BAND_MS + 10), floor, 128);
  assert.ok(Math.abs(r - 0.9) < 1e-6, `${r}`);
  for (let i = 0; i < 400; i += 1) r = s.ratioFor(0, floor, 128);
  assert.equal(r, 0.75);
  for (let i = 0; i < 1000; i += 1) r = s.ratioFor(floor, floor, 128);
  assert.equal(r, 1);
});

test("producer stretch: the floor (60 ms at least) to the consumer, the mixer's gap fill only for a ring all but empty; off without the switch", async () => {
  const { AudioPcmProducer, STRETCH_FLOOR_FRAMES, STRETCH_RING_LOW_MS } = await import("../src/audio-pcm-producer.js");
  const core = { heapU8: new Uint8Array(32768), audioSampleRate: () => 48000, audioChannels: () => 2, audioBufferFrames: () => 4096, audioBuffer: () => 1024, mixAudio: (frames) => frames, audioQueuedMs: () => 20 };
  const make = ({ stretch, rateControl = true }) => {
    const ring = createAudioPcmRing();
    const producer = new AudioPcmProducer({ api: () => core, setTimer: () => 1, clearTimer() {} });
    producer.install(ring.sab, { muted: false, rateControl, stretch, targetFrames: 1920 });
    return { ring, producer };
  };
  const on = make({ stretch: true });
  assert.equal(on.producer.floorFrames, STRETCH_FLOOR_FRAMES, "the page's 40 ms raised to 60");
  assert.equal(Atomics.load(on.ring.header, AUDIO_PCM_HEADER.STRETCH_FLOOR_FRAMES), STRETCH_FLOOR_FRAMES);
  assert.ok(Number.isFinite(on.producer.mixerBounds(core, 48 * STRETCH_RING_LOW_MS).maxFrames));
  assert.equal(on.producer.mixerBounds(core, 48 * STRETCH_RING_LOW_MS - 1).maxFrames, Infinity);
  for (const off of [make({ stretch: false }), make({ stretch: true, rateControl: false })]) {
    assert.equal(off.producer.floorFrames, 1920);
    assert.equal(Atomics.load(off.ring.header, AUDIO_PCM_HEADER.STRETCH_FLOOR_FRAMES), 0);
  }
});
