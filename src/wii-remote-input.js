// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  DEFAULT_WII_KEY_BINDINGS,
  DEFAULT_WII_MOUSE_BINDINGS,
  SIDEWAYS_WII_KEY_BINDINGS,
  WII_INPUTS,
  changedWiiInputs,
  heldMouseButtons,
  movePointer,
  pointerFromClient,
  readWiiGamepad,
  wiiInputLevels
} from "./wii-input.js";

/** Wires keyboard and mouse; returns the gamepad poll, to be called while `isActive()`. */
export function wireWiiRemote({ host, screen, isActive }) {
  const heldKeys = new Set();
  let mouseButtons = [];
  let gamepadInput = null;
  let pointer = null;
  let sentLevels = new Float32Array(WII_INPUTS.length);
  let lastGamepadPollAt = 0;

  const isSideways = () => host.wiiRemoteSideways === true;
  const keyBindings = () => (isSideways() ? SIDEWAYS_WII_KEY_BINDINGS : DEFAULT_WII_KEY_BINDINGS);

  function sync() {
    const bindings = keyBindings();
    const pressed = [...(gamepadInput?.pressed ?? [])];
    for (const code of heldKeys) pressed.push(bindings[code]);
    for (const button of mouseButtons) pressed.push(DEFAULT_WII_MOUSE_BINDINGS[button]);
    const levels = wiiInputLevels({ pressed, analog: gamepadInput?.analog, pointer });
    host.setWiiInput(changedWiiInputs(sentLevels, levels));
    sentLevels = levels;
  }

  document.addEventListener("keydown", (event) => {
    if (!isActive() || !(event.code in keyBindings())) return;
    event.preventDefault();
    if (event.repeat) return;
    heldKeys.add(event.code);
    sync();
  });
  document.addEventListener("keyup", (event) => {
    if (!heldKeys.delete(event.code)) return;
    event.preventDefault();
    sync();
  });

  // Pressing or releasing a second button only changes `buttons`, so read it every time.
  const onPointer = (event) => {
    if (!isActive()) return;
    if (event.type === "pointerdown") {
      event.preventDefault();
      // Delivers releases outside the screen.
      try {
        screen.setPointerCapture(event.pointerId);
      } catch {
        // A scripted event has no active pointer to capture.
      }
    }
    pointer = pointerFromClient(event.clientX, event.clientY, screen.getBoundingClientRect());
    mouseButtons = heldMouseButtons(event.buttons);
    sync();
  };
  for (const type of ["pointermove", "pointerdown", "pointerup"]) screen.addEventListener(type, onPointer);
  screen.addEventListener("contextmenu", (event) => {
    if (isActive()) event.preventDefault();
  });
  // Release the buttons but keep the pointer where it was.
  screen.addEventListener("pointercancel", () => {
    mouseButtons = [];
    sync();
  });
  window.addEventListener("blur", () => {
    heldKeys.clear();
    mouseButtons = [];
    sync();
  });

  return function pollWiiGamepad(gamepad) {
    const now = performance.now();
    // Capped so the pointer does not jump after the loop was idle.
    const seconds = Math.min(0.05, (now - lastGamepadPollAt) / 1000);
    lastGamepadPollAt = now;

    gamepadInput = gamepad ? readWiiGamepad(gamepad, { sideways: isSideways() }) : null;
    const velocity = gamepadInput?.pointerVelocity;
    if (velocity && (velocity.x !== 0 || velocity.y !== 0)) {
      pointer = movePointer(pointer ?? { x: 0, y: 0 }, velocity, seconds);
    }
    sync();
  };
}
