// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// Performance panel over the picture, for machines without developer tools.
const TOGGLE_KEY = "F2";
const REFRESH_MS = 500;
const TICK_SAMPLES = 10;

/** How long a 1 ms Atomics.wait really lasts in a worker; a coarse OS timer slows every sleep. */
export function measureTimerTick() {
  const source = `onmessage = () => {
    const cell = new Int32Array(new SharedArrayBuffer(4));
    const start = performance.now();
    for (let i = 0; i < ${TICK_SAMPLES}; i++) Atomics.wait(cell, 0, 0, 1);
    postMessage((performance.now() - start) / ${TICK_SAMPLES});
  };`;
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const worker = new Worker(url);
  URL.revokeObjectURL(url);
  return new Promise((resolve) => {
    const finish = (value) => {
      worker.terminate();
      resolve(value);
    };
    worker.onmessage = (event) => finish(event.data);
    worker.onerror = () => finish(null);
    worker.postMessage(null);
  });
}

// A fixed wasm loop whose passes add and subtract a constant BENCH_DETOURS times. An optimising
// compiler removes the detours and a baseline one does not, so a slow pass means no optimising.
const BENCH_MULTIPLIER = 1664525, BENCH_INCREMENT = 1013904223, BENCH_ADDRESS_MASK = 0xfffc;
export const BENCH_DETOURS = 16;
export function wasmBenchModule() {
  const leb = (value, signed) => {
    const bytes = [];
    for (let v = signed ? value | 0 : value >>> 0; ; ) {
      const byte = v & 0x7f;
      v = signed ? v >> 7 : v >>> 7;
      const last = signed ? (v === 0 && !(byte & 0x40)) || (v === -1 && (byte & 0x40)) : v === 0;
      bytes.push(last ? byte : byte | 0x80);
      if (last) return bytes;
    }
  };
  const constant = (value) => [0x41, ...leb(value, true)];
  const detour = [...constant(5), 0x6a, ...constant(5), 0x6b]; // + 5 - 5
  const body = [
    0x01, 0x02, 0x7f, // locals 1 (x) and 2 (sum)
    0x03, 0x40, // loop
    0x20, 0x01, ...constant(BENCH_MULTIPLIER), 0x6c, ...constant(BENCH_INCREMENT), 0x6a, // x * M + I
    ...Array.from({ length: BENCH_DETOURS }, () => detour).flat(), 0x22, 0x01, // x = that, the long way round
    ...constant(14), 0x76, ...constant(BENCH_ADDRESS_MASK), 0x71, 0x28, 0x02, 0x00, // memory[(x >>> 14) & mask]
    0x20, 0x01, 0x73, 0x20, 0x02, 0x6a, 0x21, 0x02, // sum += that ^ x
    0x20, 0x00, ...constant(1), 0x6b, 0x22, 0x00, 0x0d, 0x00, // while (--passes)
    0x0b, 0x20, 0x02, 0x0b
  ];
  const code = [0x01, ...leb(body.length), ...body];
  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f, // type: (i32) -> i32
    0x03, 0x02, 0x01, 0x00, // one function
    0x05, 0x03, 0x01, 0x00, 0x01, // one page of memory
    0x07, 0x07, 0x01, 0x03, 0x72, 0x75, 0x6e, 0x00, 0x00, // export "run"
    0x0a, ...leb(code.length), ...code
  ]);
}

// An optimised pass takes well under BENCH_UNOPTIMISED_NS, a baseline one well over.
const BENCH_PASSES = 500000, BENCH_CALLS = 60;
const BENCH_UNOPTIMISED_NS = 4;
const BENCH_EVERY_MS = 5000;
// Past this many times the best figure seen, other programs are taking the processor.
const BENCH_SLOWED_RATIO = 1.5;

/** Best and median ns per pass over the second half of the calls, once the engine has optimised. */
export function benchFigures(times, passes = BENCH_PASSES) {
  const later = times.slice(times.length / 2).sort((a, b) => a - b);
  const nsPerPass = (ms) => (1e6 * ms) / passes;
  return { best: nsPerPass(later[0]), typical: nsPerPass(later[later.length >> 1]) };
}

export function measureWasmSpeed() {
  const source = `onmessage = (event) => {
    const { run } = new WebAssembly.Instance(new WebAssembly.Module(event.data)).exports;
    const times = [];
    for (let call = 0; call < ${BENCH_CALLS}; call++) {
      const start = performance.now();
      run(${BENCH_PASSES});
      times.push(performance.now() - start);
    }
    postMessage(times);
  };`;
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const worker = new Worker(url);
  URL.revokeObjectURL(url);
  return new Promise((resolve) => {
    const finish = (value) => {
      worker.terminate();
      resolve(value);
    };
    worker.onmessage = (event) => finish(benchFigures(event.data));
    worker.onerror = () => finish(null);
    worker.postMessage(wasmBenchModule());
  });
}

export function benchVerdict({ best, typical }) {
  if (best >= BENCH_UNOPTIMISED_NS) return "   UNOPTIMISED: close the developer tools";
  if (typical >= BENCH_SLOWED_RATIO * best) return "   SLOWED: other programs are using the processor";
  return "";
}

/** Chromium browsers all say Chrome in the user agent; only the brand list has the real name. */
export function browserName({ userAgentData, userAgent = "" } = navigator) {
  const brands = (userAgentData?.brands ?? []).filter((entry) => !/not.*brand/i.test(entry.brand));
  const product = brands.find((entry) => entry.brand !== "Chromium") ?? brands[0];
  if (product) return `${product.brand} ${product.version}`;
  const named = /(Firefox|Chrome)\/(\d+)/.exec(userAgent);
  if (named) return `${named[1]} ${named[2]}`;
  const safari = /Version\/(\d+).*Safari/.exec(userAgent);
  return safari ? `Safari ${safari[1]}` : "unknown browser";
}

const percent = (share) => (share == null ? "-" : `${Math.round(share * 100)}%`);
// A disc that is slow to read shows up as a busy CPU thread.
const DISC_WAIT_SHOWN = 0.05;
export const cpuThreadLoad = ({ cpuThreadBusy, discWait }) =>
  percent(cpuThreadBusy) + (discWait >= DISC_WAIT_SHOWN ? ` (${percent(discWait)} waiting for the disc)` : "");
const number = (value, digits = 0) => (Number.isFinite(value) ? value.toFixed(digits) : "-");

export function wireStatsPanel({ panel, host, lastFrame }) {
  let timer = 0;
  let benchTimer = 0;
  let tickMs = null;
  let aot = null;
  let wasm = { best: null, typical: null };

  const timeWasm = () => {
    void measureWasmSpeed().then((figures) => {
      if (!figures) return;
      wasm = { best: Math.min(wasm.best ?? Infinity, figures.best), typical: figures.typical };
    });
  };

  const render = () => {
    const frame = lastFrame();
    if (!frame) return;
    // The answer is shown at the next refresh.
    void host.adapter.aotStatus?.().then((status) => { aot = status; }, () => {});
    panel.textContent = [
      `speed ${number(frame.gameSpeed)}%   game ${number(frame.coreFps)} fps   shown ${number(frame.newFramesPerSec ?? frame.presentationFps)} fps`,
      `cpu thread ${cpuThreadLoad(frame)}   gpu thread ${percent(frame.gpuThreadBusy)}   render ${percent(frame.replayBusy)}`,
      `${host.videoBackend}   ${host.enhancements.internalResolution}x   ${host.cpuThread ? "dual" : "single"} core   ${navigator.hardwareConcurrency} threads`,
      `aot ${aot ? `${aot.state} ${number(aot.fraction * 100)}%` : "-"}   timer tick ${number(tickMs, 1)} ms`,
      `${browserName()}   wasm ${number(wasm.best, 2)} ns/pass   now ${number(wasm.typical, 2)}${wasm.best == null ? "" : benchVerdict(wasm)}`
    ].join("\n");
  };

  window.addEventListener("keydown", (event) => {
    if (event.code !== TOGGLE_KEY) return;
    event.preventDefault();
    panel.hidden = !panel.hidden;
    clearInterval(timer);
    clearInterval(benchTimer);
    if (panel.hidden) return;
    void measureTimerTick().then((ms) => { tickMs = ms; });
    timeWasm();
    benchTimer = setInterval(timeWasm, BENCH_EVERY_MS);
    render();
    timer = setInterval(render, REFRESH_MS);
  });
}
