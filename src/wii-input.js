// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// Same order as WII_INPUT_NAMES in dolphin_web_core.cpp: the index is what SetWiiInput() takes.
export const WII_INPUTS = Object.freeze([
  "A", "B", "One", "Two", "Plus", "Minus", "Home",
  "Up", "Down", "Left", "Right",
  "Pointer Up", "Pointer Down", "Pointer Left", "Pointer Right",
  "Shake",
  "Swing Up", "Swing Down", "Swing Left", "Swing Right",
  "Tilt Forward", "Tilt Backward", "Tilt Left", "Tilt Right",
  "C", "Z",
  "Stick Up", "Stick Down", "Stick Left", "Stick Right",
  "Nunchuk Shake",
  // While "Real Remote" is held, these replace the emulated motion and pointer.
  "Real Remote",
  "Accel Up", "Accel Down", "Accel Left", "Accel Right", "Accel Forward", "Accel Backward",
  "Nunchuk Accel Up", "Nunchuk Accel Down", "Nunchuk Accel Left", "Nunchuk Accel Right",
  "Nunchuk Accel Forward", "Nunchuk Accel Backward",
  "IR Object 1 X", "IR Object 1 Y", "IR Object 1 Size",
  "IR Object 2 X", "IR Object 2 Y", "IR Object 2 Size",
  "IR Object 3 X", "IR Object 3 Y", "IR Object 3 Size",
  "IR Object 4 X", "IR Object 4 Y", "IR Object 4 Size"
]);

const INPUT_INDEX = new Map(WII_INPUTS.map((name, index) => [name, index]));

// g at level 1, just above a remote's range. Keep in sync with WIIMOTE_MAPPING in the core.
const ACCEL_LEVEL_G = 5;
const AT_REST_G = Object.freeze([0, 0, 1]);
// The camera format used does not report sizes. Same value as Dolphin, out of 15.
const IR_LIGHT_SIZE = 2 / 15;

export const DEFAULT_WII_KEY_BINDINGS = Object.freeze({
  KeyX: "A",
  KeyZ: "B",
  Digit1: "One",
  Digit2: "Two",
  KeyE: "Plus",
  KeyQ: "Minus",
  Enter: "Home",
  // The embedding site's key for HOME.
  Home: "Home",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Space: "Shake",
  KeyI: "Swing Up",
  KeyK: "Swing Down",
  KeyJ: "Swing Left",
  KeyL: "Swing Right",
  KeyT: "Tilt Forward",
  KeyG: "Tilt Backward",
  KeyF: "Tilt Left",
  KeyH: "Tilt Right",
  KeyC: "C",
  ShiftLeft: "Z",
  KeyW: "Stick Up",
  KeyS: "Stick Down",
  KeyA: "Stick Left",
  KeyD: "Stick Right",
  KeyR: "Nunchuk Shake"
});

// The Remote's top points left, so the D-pad is a quarter turn from what the player sees.
const SIDEWAYS_DPAD = Object.freeze({ up: "Right", down: "Left", left: "Up", right: "Down" });

// 1 and 2 are the face buttons when held sideways.
export const SIDEWAYS_WII_KEY_BINDINGS = Object.freeze({
  ...DEFAULT_WII_KEY_BINDINGS,
  KeyZ: "One",
  KeyX: "Two",
  ArrowUp: SIDEWAYS_DPAD.up,
  ArrowDown: SIDEWAYS_DPAD.down,
  ArrowLeft: SIDEWAYS_DPAD.left,
  ArrowRight: SIDEWAYS_DPAD.right
});

// MouseEvent.button: 0 left, 1 middle, 2 right.
export const DEFAULT_WII_MOUSE_BINDINGS = Object.freeze({
  0: "A",
  1: "Shake",
  2: "B"
});

// Dolphin's IR defaults overshoot the screen; these keep the game's hand on the mouse cursor.
export const WII_POINTER_CALIBRATION =
  "IR/Total Yaw = 20.2\nIR/Total Pitch = 20.9\nIR/Vertical Offset = 12\n";

// MouseEvent.buttons orders its bits differently from MouseEvent.button.
const MOUSE_BUTTON_BITS = Object.freeze([[1, 0], [2, 2], [4, 1]]);

/** Buttons held in a `buttons` mask, since a second button fires pointermove, not pointerdown. */
export function heldMouseButtons(buttonsMask) {
  return MOUSE_BUTTON_BITS.filter(([bit]) => buttonsMask & bit).map(([, button]) => button);
}

const UPRIGHT_GAMEPAD_BUTTONS = Object.freeze({
  0: "A", 1: "B", 2: "One", 3: "Two",
  4: "C", 5: "Shake", 6: "Z", 7: "B",
  8: "Minus", 9: "Plus", 10: "Nunchuk Shake",
  12: "Up", 13: "Down", 14: "Left", 15: "Right", 16: "Home"
});

const SIDEWAYS_GAMEPAD_BUTTONS = Object.freeze({
  0: "Two", 1: "Shake", 2: "One", 3: "A",
  5: "Shake", 7: "Shake",
  8: "Minus", 9: "Plus",
  12: SIDEWAYS_DPAD.up, 13: SIDEWAYS_DPAD.down, 14: SIDEWAYS_DPAD.left, 15: SIDEWAYS_DPAD.right,
  16: "Home"
});

const STICK_DEADZONE = 0.2;
const STICK_DIGITAL_THRESHOLD = 0.5;
// Screen units per second at full tilt; the screen is 2 wide.
const POINTER_SPEED = 1.8;

// Rescales the travel past the dead zone to start at 0, like stickToPadBytes (input.js).
function pastDeadZone(x, y, deadZone) {
  const tilt = Math.hypot(x, y);
  if (tilt <= deadZone) return [0, 0];
  const scale = (Math.min(1, tilt) - deadZone) / (1 - deadZone) / tilt;
  return [x * scale, y * scale];
}

/** Left stick: the Nunchuk's, or a sideways Remote's D-pad. Right stick: the pointer. */
export function readWiiGamepad(gamepad, { sideways = false, deadZone = STICK_DEADZONE } = {}) {
  const buttons = sideways ? SIDEWAYS_GAMEPAD_BUTTONS : UPRIGHT_GAMEPAD_BUTTONS;
  const pressed = [];
  for (const [index, button] of gamepad.buttons.entries()) {
    if (button.pressed && buttons[index]) pressed.push(buttons[index]);
  }

  const [rawLeftX = 0, rawLeftY = 0, rawRightX = 0, rawRightY = 0] = gamepad.axes;
  const [leftX, leftY] = pastDeadZone(rawLeftX, rawLeftY, deadZone);
  const [rightX, rightY] = pastDeadZone(rawRightX, rawRightY, deadZone);
  const analog = {};
  if (sideways) {
    if (leftY < -STICK_DIGITAL_THRESHOLD) pressed.push(SIDEWAYS_DPAD.up);
    if (leftY > STICK_DIGITAL_THRESHOLD) pressed.push(SIDEWAYS_DPAD.down);
    if (leftX < -STICK_DIGITAL_THRESHOLD) pressed.push(SIDEWAYS_DPAD.left);
    if (leftX > STICK_DIGITAL_THRESHOLD) pressed.push(SIDEWAYS_DPAD.right);
  } else {
    analog["Stick Up"] = Math.max(0, -leftY);
    analog["Stick Down"] = Math.max(0, leftY);
    analog["Stick Left"] = Math.max(0, -leftX);
    analog["Stick Right"] = Math.max(0, leftX);
  }

  return {
    pressed,
    analog,
    pointerVelocity: { x: rightX * POINTER_SPEED, y: rightY * POINTER_SPEED }
  };
}

export function movePointer(pointer, velocity, seconds) {
  const clamp = (value) => Math.min(1, Math.max(-1, value));
  return { x: clamp(pointer.x + velocity.x * seconds), y: clamp(pointer.y + velocity.y * seconds) };
}

/** Pointer position over the screen, from -1 to 1 on each axis with +y down. */
export function pointerFromClient(clientX, clientY, rect) {
  const x = ((clientX - rect.left) / rect.width) * 2 - 1;
  const y = ((clientY - rect.top) / rect.height) * 2 - 1;
  return { x: Math.min(1, Math.max(-1, x)), y: Math.min(1, Math.max(-1, y)) };
}

// In g along the Remote's axes as IMUAccelerometer::GetState reads them: +x left, +y back, +z face.
function setAcceleration(levels, group, [x, y, z]) {
  const set = (direction, g) => {
    levels[INPUT_INDEX.get(`${group} ${direction}`)] = Math.min(1, Math.max(0, g) / ACCEL_LEVEL_G);
  };
  set("Left", x);
  set("Right", -x);
  set("Backward", y);
  set("Forward", -y);
  set("Up", z);
  set("Down", -z);
}

/** `real` holds what a real Wii Remote measures (see remoteInputs) and replaces emulated motion. */
export function wiiInputLevels({ pressed = [], analog = {}, pointer = null, real = null } = {}) {
  const levels = new Float32Array(WII_INPUTS.length);
  for (const [name, level] of Object.entries(analog)) {
    levels[INPUT_INDEX.get(name)] = level;
  }
  for (const name of pressed) {
    const index = INPUT_INDEX.get(name);
    if (index !== undefined) levels[index] = 1;
  }
  if (pointer) {
    levels[INPUT_INDEX.get("Pointer Up")] = Math.max(0, -pointer.y);
    levels[INPUT_INDEX.get("Pointer Down")] = Math.max(0, pointer.y);
    levels[INPUT_INDEX.get("Pointer Left")] = Math.max(0, -pointer.x);
    levels[INPUT_INDEX.get("Pointer Right")] = Math.max(0, pointer.x);
  }
  if (real) {
    levels[INPUT_INDEX.get("Real Remote")] = 1;
    setAcceleration(levels, "Accel", real.acceleration ?? AT_REST_G);
    setAcceleration(levels, "Nunchuk Accel", real.nunchukAcceleration ?? AT_REST_G);
    for (const [slot, light] of real.lights.entries()) {
      if (!light) continue;
      levels[INPUT_INDEX.get(`IR Object ${slot + 1} X`)] = light.x;
      levels[INPUT_INDEX.get(`IR Object ${slot + 1} Y`)] = light.y;
      levels[INPUT_INDEX.get(`IR Object ${slot + 1} Size`)] = IR_LIGHT_SIZE;
    }
  }
  return levels;
}

/** [index, level] pairs that changed; each remote's inputs start at remote * WII_INPUTS.length. */
export function changedWiiInputs(previous, next, remote = 0) {
  const offset = remote * WII_INPUTS.length;
  const changes = [];
  for (let i = 0; i < next.length; i++) {
    if (next[i] !== previous[i]) changes.push([offset + i, next[i]]);
  }
  return changes;
}
