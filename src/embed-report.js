// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// Posts performance figures to the URL in <meta name="stats-report">, to watch a machine remotely.
import { browserName, measureTimerTick, measureWasmSpeed } from "./embed-stats.js";

const REPORT_MS = 2000;
const BENCH_EVERY_REPORTS = 5; // 10 s

const share = (value) => (value == null ? null : Math.round(value * 100));
const rounded = (value, digits = 0) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);

export function statsReport({ frame, aot, audio, underrunsBefore = 0, wasm, tickMs, adapter, focus }) {
  return {
    speed: rounded(frame.gameSpeed),
    gameFps: rounded(frame.coreFps),
    shownFps: rounded(frame.newFramesPerSec ?? frame.presentationFps),
    cpu: share(frame.cpuThreadBusy),
    discWait: share(frame.discWait),
    gpu: share(frame.gpuThreadBusy),
    render: share(frame.replayBusy),
    aot: aot ? `${aot.state} ${Math.round(aot.fraction * 100)}%` : null,
    ...focus,
    audio: audio && {
      transport: audio.activeTransport,
      underruns: audio.underrunCount - underrunsBefore,
      latencyMs: rounded(audio.latencyMs),
      pumpGapMaxMs: rounded(audio.pumpGapMaxMs)
    },
    wasmBest: rounded(wasm?.best, 2),
    wasmNow: rounded(wasm?.typical, 2),
    tickMs: rounded(tickMs, 1),
    adapter
  };
}

async function describeAdapter() {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
  if (!adapter) return "none";
  const { vendor = "", architecture = "", description = "" } = adapter.info ?? {};
  return `${vendor} ${architecture} ${description}`.trim() + (adapter.isFallbackAdapter ? " (fallback)" : "");
}

export function wireStatsReport({ url, host, audio, lastFrame }) {
  const machine = { browser: browserName(), threads: navigator.hardwareConcurrency };
  let wasm = null, tickMs = null, adapter = null, aot = null;
  let underrunsBefore = 0, reports = 0;
  void describeAdapter().then((text) => { adapter = text; });
  void measureTimerTick().then((ms) => { tickMs = ms; });

  setInterval(() => {
    const frame = lastFrame();
    if (!frame) return;
    if (reports % BENCH_EVERY_REPORTS === 0) {
      void measureWasmSpeed().then((figures) => {
        if (figures) wasm = { best: Math.min(wasm?.best ?? Infinity, figures.best), typical: figures.typical };
      });
    }
    reports += 1;
    // The answer goes out with the next report.
    void host.adapter.aotStatus?.().then((status) => { aot = status; }, () => {});
    const audioNow = audio.causalTelemetry();
    const focus = {
      focused: document.hasFocus(),
      pageFocused: window.parent.document.hasFocus(),
      visible: document.visibilityState === "visible"
    };
    const report = { ...machine, game: host.game?.name ?? null, ...statsReport({ frame, aot, audio: audioNow, underrunsBefore, wasm, tickMs, adapter, focus }) };
    underrunsBefore = audioNow.underrunCount;
    // No retry: the next report replaces this one.
    void fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(report), keepalive: true }).catch(() => {});
  }, REPORT_MS);
}
