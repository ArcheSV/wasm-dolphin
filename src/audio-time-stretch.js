import { AUDIO_PCM_CHANNELS, AUDIO_PCM_HEADER, audioPcmAvailableFrames } from "./audio-pcm-ring.js";

// WSOLA time stretch: plays the ring slower at the same pitch while the emulator falls behind.
// Half-overlapped Hann windows, each placed where it best continues the last; at a ratio of 1
// that is the plain copy, so the stretch starts and stops without a seam.
export const STRETCH_FRAME = 768; // 16 ms at 48 kHz
export const STRETCH_SEARCH = 160; // ±3.3 ms
const STRETCH_MIN_RATIO = 0.75;
export const STRETCH_DEAD_BAND_MS = 10;
const STRETCH_PER_MS = 0.01;
const SMOOTHING_MS = 50;
const SLEW_PER_MS = 0.002;
const HOP = STRETCH_FRAME / 2;
const COARSE_STEP = 4;
const REFINE_SPAN = COARSE_STEP - 1;

const ringCapacity = (ring) => Atomics.load(ring.header, AUDIO_PCM_HEADER.CAPACITY_FRAMES) >>> 0;
// Offsets count from the ring's READ_INDEX, which the stretcher advances.
const sampleIndex = (read, offset, capacity) => ((read + offset) % capacity) * AUDIO_PCM_CHANNELS;

export class TimeStretcher {
  constructor() {
    this.window = Float32Array.from({ length: STRETCH_FRAME }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / STRETCH_FRAME));
    // Second half of the previous window, still to be added to the next one.
    this.tailL = new Float32Array(HOP);
    this.tailR = new Float32Array(HOP);
    // Output already mixed but not played yet, one hop at most.
    this.outL = new Float32Array(HOP);
    this.outR = new Float32Array(HOP);
    this.reset();
  }

  reset() {
    this.fillAvg = null;
    this.ratio = 1;
    this.stop();
  }

  stop() {
    this.active = false;
    this.handingBack = false;
    this.outStart = 0;
    this.outEnd = 0;
    this.prevStart = 0;
    this.nominal = 0;
  }

  // `fill` and `floor` are in frames. The change per call is limited so the tempo never jumps.
  ratioFor(fill, floor, frames) {
    const ms = frames / 48;
    this.fillAvg = this.fillAvg == null ? fill : this.fillAvg + (1 - Math.exp(-ms / SMOOTHING_MS)) * (fill - this.fillAvg);
    const shortMs = (floor - this.fillAvg) / 48 - STRETCH_DEAD_BAND_MS;
    const goal = shortMs > 0 ? Math.max(STRETCH_MIN_RATIO, 1 - STRETCH_PER_MS * shortMs) : 1;
    const slew = SLEW_PER_MS * ms;
    // Land on the goal exactly: handing back to the plain copy needs a ratio of 1.
    this.ratio = Math.abs(goal - this.ratio) <= slew ? goal : this.ratio + Math.sign(goal - this.ratio) * slew;
    return this.ratio;
  }

  // Returns frames written. Still active: the rest is silence; stopped: the caller copies the rest.
  render(ring, left, right, count, ratio) {
    if (!this.active && !this.begin(ring)) return 0;
    const step = HOP * ratio;
    let written = 0;
    while (written < count) {
      if (this.outStart === this.outEnd) {
        if (this.handingBack) {
          this.stop();
          return written;
        }
        if (!this.nextFrame(ring, step)) break;
      }
      const n = Math.min(count - written, this.outEnd - this.outStart);
      left.set(this.outL.subarray(this.outStart, this.outStart + n), written);
      right.set(this.outR.subarray(this.outStart, this.outStart + n), written);
      this.outStart += n;
      written += n;
    }
    left.fill(0, written, count);
    right.fill(0, written, count);
    return written;
  }

  // Fakes a previous window ending at the read index, so the first real one can overlap it.
  begin(ring) {
    if (audioPcmAvailableFrames(ring.header) < STRETCH_FRAME + STRETCH_SEARCH) return false;
    const { samples } = ring;
    const capacity = ringCapacity(ring);
    const read = Atomics.load(ring.header, AUDIO_PCM_HEADER.READ_INDEX) >>> 0;
    for (let j = 0; j < HOP; j += 1) {
      const at = sampleIndex(read, j, capacity);
      const w = this.window[HOP + j] / 32768;
      this.tailL[j] = samples[at] * w;
      this.tailR[j] = samples[at + 1] * w;
    }
    this.prevStart = -HOP;
    this.nominal = -HOP;
    this.active = true;
    return true;
  }

  // Returns false when the ring does not hold enough input yet.
  nextFrame(ring, step) {
    const { header, samples } = ring;
    const capacity = ringCapacity(ring);
    const read = Atomics.load(header, AUDIO_PCM_HEADER.READ_INDEX) >>> 0;
    const available = audioPcmAvailableFrames(header);
    const natural = this.prevStart + HOP;
    // Follow the input, not the accumulated position, or windows never line up to hand back.
    const nominal = step === HOP ? natural : this.nominal + step;
    const lo = Math.max(0, Math.round(nominal) - STRETCH_SEARCH);
    const hi = Math.min(available - STRETCH_FRAME, Math.round(nominal) + STRETCH_SEARCH);
    if (hi < lo || natural + HOP > available) return false;

    const best = bestStart(samples, read, capacity, natural, lo, hi);
    for (let j = 0; j < HOP; j += 1) {
      const head = sampleIndex(read, best + j, capacity);
      const tail = sampleIndex(read, best + HOP + j, capacity);
      const wHead = this.window[j] / 32768;
      const wTail = this.window[HOP + j] / 32768;
      this.outL[j] = this.tailL[j] + samples[head] * wHead;
      this.outR[j] = this.tailR[j] + samples[head + 1] * wHead;
      this.tailL[j] = samples[tail] * wTail;
      this.tailR[j] = samples[tail + 1] * wTail;
    }
    this.outStart = 0;
    this.outEnd = HOP;

    this.handingBack = step === HOP && best === natural;
    const release = this.handingBack
      ? best + HOP
      : Math.max(0, Math.min(Math.floor(nominal) - STRETCH_SEARCH, best + HOP));
    this.prevStart = best - release;
    this.nominal = nominal - release;
    if (release > 0) {
      Atomics.add(header, AUDIO_PCM_HEADER.CONSUMED_FRAMES, release);
      Atomics.store(header, AUDIO_PCM_HEADER.READ_INDEX, (read + release) | 0);
    }
    return true;
  }
}

// Start in lo..hi whose first half best matches the input at `natural` (normalised correlation).
function bestStart(samples, read, capacity, natural, lo, hi) {
  const mono = (offset) => {
    const at = sampleIndex(read, offset, capacity);
    return samples[at] + samples[at + 1];
  };
  const score = (start, stride) => {
    let dot = 0;
    let energy = 0;
    for (let j = 0; j < HOP; j += stride) {
      const x = mono(start + j);
      dot += mono(natural + j) * x;
      energy += x * x;
    }
    return energy > 0 ? dot / Math.sqrt(energy) : 0;
  };
  let best = lo;
  let bestScore = -Infinity;
  for (let start = lo; start <= hi; start += COARSE_STEP) {
    const s = score(start, COARSE_STEP);
    if (s > bestScore) { bestScore = s; best = start; }
  }
  const coarse = best;
  bestScore = -Infinity;
  for (let start = Math.max(lo, coarse - REFINE_SPAN); start <= Math.min(hi, coarse + REFINE_SPAN); start += 1) {
    const s = score(start, 1);
    if (s > bestScore) { bestScore = s; best = start; }
  }
  // Ties go to the natural continuation. Silence scores the same everywhere.
  return natural >= lo && natural <= hi && score(natural, 1) >= bestScore ? natural : best;
}
