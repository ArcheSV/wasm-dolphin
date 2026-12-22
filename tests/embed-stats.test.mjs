// Copyright 2026 wasm-dolphin contributors
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from "node:assert/strict";
import test from "node:test";

import { BENCH_DETOURS, benchFigures, benchVerdict, browserName, cpuThreadLoad, wasmBenchModule } from "../src/embed-stats.js";
import { statsReport } from "../src/embed-report.js";

test("the benchmark module is the loop it says: a multiply, an add, a load and detours that change nothing", () => {
  const { run } = new WebAssembly.Instance(new WebAssembly.Module(wasmBenchModule())).exports;
  // The memory is zero and the detours cancel out, so a pass only adds x to the sum.
  assert.ok(BENCH_DETOURS >= 8, "enough for a baseline tier to show");
  const reference = (passes) => {
    let x = 0, sum = 0;
    for (let i = 0; i < passes; i++) {
      x = (Math.imul(x, 1664525) + 1013904223) | 0;
      sum = (sum + x) | 0;
    }
    return sum;
  };
  for (const passes of [1, 2, 1000, 500000]) assert.equal(run(passes), reference(passes), `${passes} passes`);
});

test("the browser is named by its own brand, the engine's only when there is no other", () => {
  const chromium = { brand: "Chromium", version: "157" }, grease = { brand: "Not?A_Brand", version: "24" };
  assert.equal(browserName({ userAgentData: { brands: [grease, chromium, { brand: "Google Chrome", version: "157" }] } }), "Google Chrome 157");
  assert.equal(browserName({ userAgentData: { brands: [{ brand: "Opera GX", version: "120" }, chromium, grease] } }), "Opera GX 120");
  assert.equal(browserName({ userAgentData: { brands: [grease, chromium] } }), "Chromium 157");
  assert.equal(browserName({ userAgent: "Mozilla/5.0 (Windows NT 10.0; rv:145.0) Gecko/20100101 Firefox/145.0" }), "Firefox 145");
  assert.equal(browserName({ userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Safari/605.1.15" }), "Safari 19");
  assert.equal(browserName({ userAgent: "curl/8" }), "unknown browser");
});

test("a measure gives the best and the median of its later calls, and the panel names what holds the code back", () => {
  // The first five calls are warm-up.
  const figures = benchFigures([9, 9, 9, 9, 9, 0.004, 0.001, 0.003, 0.002, 0.005], 1000);
  assert.deepEqual(figures, { best: 1, typical: 3 });
  assert.equal(benchVerdict({ best: 0.9, typical: 1.0 }), "");
  assert.match(benchVerdict({ best: 0.9, typical: 1.4 }), /SLOWED/);
  assert.match(benchVerdict({ best: 7.7, typical: 7.9 }), /UNOPTIMISED/);
  assert.match(benchVerdict({ best: 7.7, typical: 20 }), /UNOPTIMISED/, "unoptimised code first: it is the cause to remove");
});

test("the CPU thread's load says how much of it waits for the disc", () => {
  assert.equal(cpuThreadLoad({ cpuThreadBusy: 0.98, discWait: 0.64 }), "98% (64% waiting for the disc)");
  assert.equal(cpuThreadLoad({ cpuThreadBusy: 0.98, discWait: 0.01 }), "98%");
  assert.equal(cpuThreadLoad({ cpuThreadBusy: null, discWait: null }), "-");
});

test("a report carries the panel's figures as whole numbers and the audio underruns since the last one", () => {
  const frame = { gameSpeed: 46.7, coreFps: 27.6, newFramesPerSec: null, presentationFps: 29.4, cpuThreadBusy: 0.996, gpuThreadBusy: 0.72, replayBusy: null, discWait: 0.641 };
  const audio = { activeTransport: "worklet", underrunCount: 14, latencyMs: 61.4, pumpGapMaxMs: 33.26 };
  const report = statsReport({ frame, aot: { state: "partial", fraction: 0.968 }, audio, underrunsBefore: 9, wasm: { best: 1.149, typical: 1.204 }, tickMs: 1.52, adapter: "nvidia", focus: { focused: true, pageFocused: true, visible: true } });
  assert.deepEqual(report, {
    speed: 47, gameFps: 28, shownFps: 29, cpu: 100, discWait: 64, gpu: 72, render: null, aot: "partial 97%",
    focused: true, pageFocused: true, visible: true,
    audio: { transport: "worklet", underruns: 5, latencyMs: 61, pumpGapMaxMs: 33 },
    wasmBest: 1.15, wasmNow: 1.2, tickMs: 1.5, adapter: "nvidia"
  });
  const early = statsReport({ frame, aot: null, audio: null, wasm: null, tickMs: null, adapter: null, focus: {} });
  assert.deepEqual([early.aot, early.audio, early.wasmBest, early.wasmNow, early.tickMs], [null, null, null, null, null]);
});
