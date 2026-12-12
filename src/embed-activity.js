// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// Tells the embedding page what the emulator is busy with besides the game:
//   null
//   { kind: "optimizing", fraction }   compiling the disc ahead of time
//   { kind: "shaders", done, total }   compiling known pipelines at boot
//   { kind: "shaders" }                compiling a new pipeline during play
const POLL_MS = 500;
// No progress for this long means the optimisation was cancelled or waits for more game code.
const OPTIMIZING_STALE_MS = 10000;
// These compiles last about a frame, too short to read a message.
const DRAW_COMPILE_HOLD_MS = 1500;

/** Progress from 0 to 1, or null when no optimisation is running. `now` is in epoch ms, as in the events. */
export function optimizingFraction(events, now) {
  for (let i = events.length - 1; i >= 0; i--) {
    const { type, t, fraction } = events[i];
    if (type === "done" || (type === "error" && events[i].fatal)) return null;
    if (type !== "start" && type !== "progress") continue;
    return now - t < OPTIMIZING_STALE_MS ? fraction : null;
  }
  return null;
}

// prewarmMs is written when the last pipeline settles.
export function prewarmProgress(snapshot) {
  if (!snapshot || !snapshot.loaded || snapshot.prewarmMs) return null;
  const done = snapshot.compiled + snapshot.failed + snapshot.dropped + snapshot.lateDiscarded;
  return done < snapshot.loaded ? { done, total: snapshot.loaded } : null;
}

const sameActivity = (a, b) => a?.kind === b?.kind && a?.fraction === b?.fraction && a?.done === b?.done && a?.total === b?.total;

/** Posts an "activity" message each time it changes while a game runs. */
export function wireActivityReport({ host, post }) {
  let sent = null;
  let prewarm = null;
  let missesSeen = 0;
  let drawCompileUntil = 0;

  setInterval(() => {
    if (!host.game) return;
    // Used at the next poll. The software renderer rejects it: it has no pipelines.
    void host.adapter?.request?.("validationReadPipelinePrewarm").then((snapshot) => { prewarm = snapshot; }, () => {});
    const now = performance.now();
    const misses = prewarm?.misses ?? 0;
    if (misses > missesSeen) drawCompileUntil = now + DRAW_COMPILE_HOLD_MS;
    missesSeen = misses;

    const fraction = optimizingFraction(globalThis.__aotProgressLog ?? [], performance.timeOrigin + now);
    const boot = prewarmProgress(prewarm);
    let activity = null;
    if (boot) activity = { kind: "shaders", ...boot };
    else if (fraction !== null) activity = { kind: "optimizing", fraction: Math.round(fraction * 100) / 100 };
    else if (now < drawCompileUntil) activity = { kind: "shaders" };
    if (sameActivity(activity, sent)) return;
    sent = activity;
    post({ type: "activity", activity });
  }, POLL_MS);
}
