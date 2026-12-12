// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// Gamepads only take fixed-length effects, so a long rumble is a series of overlapping pulses.
const PULSE_MS = 250;
const REPULSE_MS = 120;
const STRONG_MOTOR = 0.9;
const WEAK_MOTOR = 0.5;

/** Returns false when the gamepad has no motors. */
export function pulseGamepad(gamepad, durationMs) {
  const actuator = gamepad?.vibrationActuator;
  if (actuator?.playEffect) {
    // Rejected when the gamepad disconnects or the page loses focus; no vibration is fine.
    actuator.playEffect("dual-rumble", { duration: durationMs, strongMagnitude: STRONG_MOTOR, weakMagnitude: WEAK_MOTOR }).catch(() => {});
    return true;
  }
  // Older Firefox versions.
  const haptic = gamepad?.hapticActuators?.[0];
  if (haptic?.pulse) {
    haptic.pulse(STRONG_MOTOR, durationMs).catch(() => {});
    return true;
  }
  return false;
}

export function stopGamepad(gamepad) {
  const actuator = gamepad?.vibrationActuator;
  if (actuator?.reset) actuator.reset().catch(() => {});
  else pulseGamepad(gamepad, 0);
}

/** Returns sync(gamepad, rumbleOn, now), to call on every poll; `gamepad` may be null. */
export function createRumble({ pulse = pulseGamepad, stop = stopGamepad } = {}) {
  let rumbling = null;
  let pulsedAt = -Infinity;

  return function sync(gamepad, rumbleOn, now) {
    const target = rumbleOn ? gamepad : null;
    if (rumbling && rumbling.index !== target?.index) {
      stop(rumbling);
      pulsedAt = -Infinity;
    }
    rumbling = target;
    if (!target || now - pulsedAt < REPULSE_MS) return;
    pulse(target, PULSE_MS);
    pulsedAt = now;
  };
}
