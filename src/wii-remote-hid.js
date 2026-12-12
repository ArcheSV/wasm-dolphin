// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// A real Wii Remote over WebHID, set up like Dolphin's WiimoteController.cpp.
// MotionPlus, Classic Controller and speaker are not supported.

import { createShakeDetector } from "./pad-motion.js";

const NINTENDO = 0x057e;
// RVL-CNT-01 and RVL-CNT-01-TR (Wii Remote Plus).
const WII_REMOTE_PRODUCTS = Object.freeze([0x0306, 0x0330]);

export const WII_REMOTE_FILTERS = Object.freeze(
  WII_REMOTE_PRODUCTS.map((productId) => ({ vendorId: NINTENDO, productId }))
);

export const isWiiRemote = (device) => device.vendorId === NINTENDO && WII_REMOTE_PRODUCTS.includes(device.productId);

const OUT = Object.freeze({ rumble: 0x10, leds: 0x11, reporting: 0x12, camera: 0x13, status: 0x15, write: 0x16, read: 0x17, camera2: 0x1a });
const IN = Object.freeze({ status: 0x20, readData: 0x21, ack: 0x22, buttonsOnly: 0x30, extensionOnly: 0x3d });
// Buttons, accelerometer, 10 camera bytes and 6 extension bytes.
const EVERYTHING_REPORT = 0x37;
const EVERYTHING_BYTES = 21;
const CAMERA_OFFSET = 5;
const EXTENSION_OFFSET = 15;

// Bits of an output report's first byte.
const RUMBLE_BIT = 0x01;
const ACK_BIT = 0x02;
const ENABLE_BIT = 0x04;
const CONTINUOUS_BIT = 0x04;
const LED_1 = 0x10;
const PLAYERS = 4;

const EEPROM = 0x00;
const REGISTERS = 0x04;
const ACCEL_CALIBRATION_AT = 0x0016;
const CAMERA_AT = 0xb00000;
const EXTENSION_AT = 0xa40000;
const NUNCHUK_CALIBRATION_AT = EXTENSION_AT + 0x20;
const MEMORY_BLOCK_BYTES = 16;

// Level 3 of the 5 in the Wii's own settings.
const CAMERA_SENSITIVITY = Object.freeze({
  block1: Object.freeze([0x02, 0x00, 0x00, 0x71, 0x01, 0x00, 0xaa, 0x00, 0x64]),
  block2: Object.freeze([0x63, 0x03])
});
// The only format that leaves room for the extension bytes in the report.
const CAMERA_BASIC_MODE = 1;
const CAMERA_WIDTH = 1024;
const CAMERA_HEIGHT = 768;

const REPLY_TIMEOUT_MS = 500;
// Give up on an extension that never identifies itself so the rest of the remote gets set up.
const EXTENSION_TRIES = 5;
const TASK_TICK_MS = 50;
const STATUS_EVERY_MS = 10000;

// [report byte, bit, input name in wii-input.js]
const BUTTON_BITS = Object.freeze([
  [0, 0x01, "Left"], [0, 0x02, "Right"], [0, 0x04, "Down"], [0, 0x08, "Up"], [0, 0x10, "Plus"],
  [1, 0x01, "Two"], [1, 0x02, "One"], [1, 0x04, "B"], [1, 0x08, "A"], [1, 0x10, "Minus"], [1, 0x80, "Home"]
]);

export function coreButtons(data) {
  return BUTTON_BITS.filter(([byte, bit]) => data.getUint8(byte) & bit).map(([, , name]) => name);
}

// 10-bit values. Y and Z only come with 9 bits, the lowest one among the button bits.
export function rawAcceleration(data) {
  const lowBits = data.getUint8(1) >> 5;
  return [
    (data.getUint8(2) << 2) | ((data.getUint8(0) >> 5) & 0b11),
    (data.getUint8(3) << 2) | ((lowBits & 1) << 1),
    (data.getUint8(4) << 2) | (lowBits & 2)
  ];
}

// Dolphin's defaults, for a calibration that cannot be used.
const REMOTE_ACCEL_FALLBACK = Object.freeze({ zero: [512, 512, 512], oneG: [616, 616, 616] });
const NUNCHUK_ACCEL_FALLBACK = Object.freeze({ zero: [512, 512, 512], oneG: [716, 716, 716] });
// Measured by wiibrew.org, for Nunchuks that store zeros.
const NUNCHUK_STICK_FALLBACK = Object.freeze({ x: { max: 228, min: 35, center: 128 }, y: { max: 220, min: 27, center: 128 } });

// Three 10-bit values: one byte each, then their low bits packed in a fourth.
function calibrationPoint(block, offset) {
  const lowBits = block[offset + 3];
  return [
    (block[offset] << 2) | ((lowBits >> 4) & 0b11),
    (block[offset + 1] << 2) | ((lowBits >> 2) & 0b11),
    (block[offset + 2] << 2) | (lowBits & 0b11)
  ];
}

/** Returns `fallback` when the stored calibration makes no sense. */
export function accelCalibration(block, fallback) {
  const zero = calibrationPoint(block, 0);
  const oneG = calibrationPoint(block, 4);
  return zero.every((value, axis) => oneG[axis] > value) ? { zero, oneG } : fallback;
}

export const accelerationInG = (raw, { zero, oneG }) => raw.map((value, axis) => (value - zero[axis]) / (oneG[axis] - zero[axis]));

/** The four lights the camera tracks, as { x, y } from 0 to 1 or null. Basic format, 10 bytes. */
export function cameraLights(data, offset) {
  const light = (x, y) => (y >= CAMERA_HEIGHT ? null : { x: x / (CAMERA_WIDTH - 1), y: y / (CAMERA_HEIGHT - 1) });
  const lights = [];
  for (const pair of [offset, offset + 5]) {
    const highBits = data.getUint8(pair + 2);
    lights.push(light((((highBits >> 4) & 0b11) << 8) | data.getUint8(pair), (((highBits >> 6) & 0b11) << 8) | data.getUint8(pair + 1)));
    lights.push(light(((highBits & 0b11) << 8) | data.getUint8(pair + 3), (((highBits >> 2) & 0b11) << 8) | data.getUint8(pair + 4)));
  }
  return lights;
}

// The camera sees 42 degrees, but Dolphin's emulated pointer crosses the screen in 25.
const POINTER_GAIN = 1.7;
const clampUnit = (value) => Math.max(-1, Math.min(1, value));

/** Pointer from -1 to 1 with +y down; `middle` is the sensor bar's middle as the camera sees it. */
export function pointerOf(middle) {
  if (!middle) return null;
  return { x: clampUnit((1 - 2 * middle.x) * POINTER_GAIN), y: clampUnit((2 * middle.y - 1) * POINTER_GAIN) };
}

const midpoint = (one, other) => ({ x: (one.x + other.x) / 2, y: (one.y + other.y) / 2 });
const distance = (one, other) => Math.hypot(one.x - other.x, one.y - other.y);

function unitVector(x, y) {
  const length = Math.hypot(x, y);
  return length > 0 ? { x: x / length, y: y / length } : null;
}

/** Unit vector of the remote's right side on screen, +y down, from the sensor bar or gravity. */
export function horizonOf(lights, acceleration) {
  // +x is the remote's left side, so a clockwise turn raises it.
  const fromGravity = acceleration ? unitVector(acceleration[2], acceleration[0]) : null;
  const seen = lights.filter(Boolean);
  if (seen.length < 2) return fromGravity;
  const across = [...seen].sort((one, other) => one.x - other.x);
  const [first, last] = [across[0], across.at(-1)];
  // Back to camera pixels, which are square.
  const fromBar = unitVector((last.x - first.x) * CAMERA_WIDTH, (last.y - first.y) * CAMERA_HEIGHT);
  // The bar alone cannot tell the remote from the same one upside down.
  if (fromBar && fromGravity && fromBar.x * fromGravity.x + fromBar.y * fromGravity.y < 0) return { x: -fromBar.x, y: -fromBar.y };
  return fromBar;
}

export function createSensorBarTracker() {
  let left = null;
  let right = null;
  return (lights) => {
    const seen = lights.filter(Boolean);
    if (seen.length === 0) return null;
    if (seen.length > 1) {
      const across = [...seen].sort((one, other) => one.x - other.x);
      left = across[0];
      right = across.at(-1);
      return midpoint(left, right);
    }
    // A lone light becomes the nearer end of the last bar: as the middle the pointer would jump.
    const [light] = seen;
    if (!left) return light;
    const span = { x: right.x - left.x, y: right.y - left.y };
    if (distance(light, left) <= distance(light, right)) {
      left = light;
      right = { x: light.x + span.x, y: light.y + span.y };
    } else {
      right = light;
      left = { x: light.x - span.x, y: light.y - span.y };
    }
    return midpoint(left, right);
  };
}

export function nunchukCalibration(block) {
  const axis = (offset, fallback) => {
    const [max, min, center] = block.slice(offset, offset + 3);
    return min < center && center < max ? { max, min, center } : fallback;
  };
  return {
    accel: accelCalibration(block, NUNCHUK_ACCEL_FALLBACK),
    stick: { x: axis(8, NUNCHUK_STICK_FALLBACK.x), y: axis(11, NUNCHUK_STICK_FALLBACK.y) }
  };
}

/** Stick from -1 to 1 with +y up, acceleration in g. A pressed button reads as 0. */
export function nunchukOf(data, offset, calibration) {
  const last = data.getUint8(offset + 5);
  const tilt = (value, { max, min, center }) => clampUnit(value >= center ? (value - center) / (max - center) : (value - center) / (center - min));
  const pressed = [];
  if (!(last & 0x02)) pressed.push("C");
  if (!(last & 0x01)) pressed.push("Z");
  return {
    pressed,
    stick: { x: tilt(data.getUint8(offset), calibration.stick.x), y: tilt(data.getUint8(offset + 1), calibration.stick.y) },
    acceleration: accelerationInG([
      (data.getUint8(offset + 2) << 2) | ((last >> 2) & 0b11),
      (data.getUint8(offset + 3) << 2) | ((last >> 4) & 0b11),
      (data.getUint8(offset + 4) << 2) | ((last >> 6) & 0b11)
    ], calibration.accel)
  };
}

/** Converts a remote's state() for wiiInputLevels, passing motion and camera through untouched. */
export function remoteInputs(state) {
  const { nunchuk } = state;
  const pressed = [...state.buttons, ...(nunchuk?.pressed ?? [])];
  const analog = {};
  if (nunchuk) {
    analog["Stick Up"] = Math.max(0, nunchuk.stick.y);
    analog["Stick Down"] = Math.max(0, -nunchuk.stick.y);
    analog["Stick Left"] = Math.max(0, -nunchuk.stick.x);
    analog["Stick Right"] = Math.max(0, nunchuk.stick.x);
  }
  const real = {
    acceleration: state.acceleration,
    nunchukAcceleration: nunchuk?.acceleration ?? null,
    lights: state.lights
  };
  return { pressed, analog, real };
}

// Every output report also sets the motor, so the link has to remember its state.
function createLink(device) {
  let rumbling = false;
  // `take` returns undefined for a report that is not the expected reply.
  const waiting = new Set();

  function send(reportId, bytes) {
    const payload = Uint8Array.from(bytes);
    if (rumbling) payload[0] |= RUMBLE_BIT;
    return device.sendReport(reportId, payload);
  }

  function ask(reportId, bytes, take) {
    return new Promise((resolve, reject) => {
      const entry = { take, resolve: null };
      const giveUp = (error) => {
        clearTimeout(timer);
        waiting.delete(entry);
        reject(error);
      };
      const timer = setTimeout(() => giveUp(new Error(`Wii Remote: no reply to report 0x${reportId.toString(16)}`)), REPLY_TIMEOUT_MS);
      entry.resolve = (reply) => {
        clearTimeout(timer);
        resolve(reply);
      };
      waiting.add(entry);
      send(reportId, bytes).catch(giveUp);
    });
  }

  async function acknowledged(reportId, bytes) {
    const error = await ask(reportId, bytes, (id, data) => (id === IN.ack && data.getUint8(2) === reportId ? data.getUint8(3) : undefined));
    if (error !== 0) throw new Error(`Wii Remote: report 0x${reportId.toString(16)} refused (${error})`);
  }

  const address = (at) => [(at >> 16) & 0xff, (at >> 8) & 0xff, at & 0xff];

  return {
    deliver(reportId, data) {
      for (const entry of waiting) {
        const reply = entry.take(reportId, data);
        if (reply === undefined) continue;
        waiting.delete(entry);
        entry.resolve(reply);
        return;
      }
    },
    setRumble(on) {
      if (on === rumbling) return Promise.resolve();
      rumbling = on;
      // Fails when the remote has disconnected, which also stops the motor.
      return send(OUT.rumble, [0]).catch(() => {});
    },
    // For reports whose first byte holds flags. Resolves when the remote acknowledges it.
    command: (reportId, bytes) => acknowledged(reportId, [bytes[0] | ACK_BIT, ...bytes.slice(1)]),
    writeRegisters(at, bytes) {
      const padding = new Array(MEMORY_BLOCK_BYTES - bytes.length).fill(0);
      return acknowledged(OUT.write, [REGISTERS, ...address(at), bytes.length, ...bytes, ...padding]);
    },
    // Up to 16 bytes, the most that fit in one reply.
    async read(space, at, size) {
      const reply = await ask(OUT.read, [space, ...address(at), 0, size], (id, data) => {
        if (id !== IN.readData || data.getUint16(3) !== (at & 0xffff)) return undefined;
        const error = data.getUint8(2) & 0x0f;
        return error ? { error } : { bytes: new Uint8Array(data.buffer, data.byteOffset + 5, size).slice() };
      });
      if (reply.error) throw new Error(`Wii Remote: memory 0x${at.toString(16)} cannot be read (${reply.error})`);
      return reply.bytes;
    },
    status: () => ask(OUT.status, [0], (id) => (id === IN.status ? true : undefined))
  };
}

/** Opens a granted remote and keeps it configured as extensions are plugged and removed. */
export async function openWiiRemote(device, { now = () => performance.now() } = {}) {
  if (!device.opened) await device.open();
  const link = createLink(device);
  const shake = createShakeDetector();
  const nunchukShake = createShakeDetector();

  // A DolphinBar always lists four remotes; only connected ones send reports.
  let answered = false;
  let statusDueAt = 0;
  let leds = LED_1;
  let ledLit = false;
  let calibration = null;
  let cameraOn = false;
  let cameraSet = false;
  let extensionPlugged = false;
  let extension = null;
  let extensionTries = 0;
  let nunchukBlock = null;
  let reporting = false;

  let buttons = [];
  let acceleration = null;
  let lights = [null, null, null, null];
  const followBar = createSensorBarTracker();
  let barMiddle = null;
  let nunchuk = null;
  let battery = null;
  let batteryLow = false;

  function onStatus(data) {
    const flags = data.getUint8(2);
    statusDueAt = now() + STATUS_EVERY_MS;
    batteryLow = Boolean(flags & 0x01);
    // Dolphin's formula for the charge shown in the HOME Menu.
    battery = Math.max(0, Math.min(1, (data.getUint8(5) * 2.46) / 255 - 0.013));
    ledLit = (flags & 0xf0) === leds;
    if (!(flags & 0x08)) {
      cameraOn = false;
      cameraSet = false;
    }
    const plugged = Boolean(flags & 0x02);
    if (plugged === extensionPlugged && extension !== null) return;
    // The remote stops its data reports when an extension is plugged or removed.
    extensionPlugged = plugged;
    extension = plugged ? null : "none";
    extensionTries = 0;
    nunchukBlock = null;
    nunchuk = null;
    reporting = false;
  }

  async function identifyExtension() {
    if (extensionTries === EXTENSION_TRIES) {
      extension = "other";
      return;
    }
    extensionTries += 1;
    // Initialises the extension without encryption.
    await link.writeRegisters(EXTENSION_AT + 0xf0, [0x55]);
    await link.writeRegisters(EXTENSION_AT + 0xfb, [0x00]);
    const id = await link.read(REGISTERS, EXTENSION_AT + 0xfa, 6);
    // Unplugged while it was being identified.
    if (!extensionPlugged) return;
    extension = id[4] === 0x00 && id[5] === 0x00 ? "nunchuk" : "other";
  }

  // Same order as Dolphin's driver.
  function nextTask() {
    if (now() >= statusDueAt) return link.status();
    if (!ledLit) {
      const lit = leds;
      // The player may have changed while waiting, and then the LED has to be set again.
      return link.command(OUT.leds, [lit]).then(() => { ledLit = lit === leds; });
    }
    if (!calibration) {
      return link.read(EEPROM, ACCEL_CALIBRATION_AT, 10).then((block) => { calibration = accelCalibration(block, REMOTE_ACCEL_FALLBACK); });
    }
    if (!cameraOn) {
      return link.command(OUT.camera2, [ENABLE_BIT]).then(() => link.command(OUT.camera, [ENABLE_BIT])).then(() => { cameraOn = true; });
    }
    if (!cameraSet) {
      return link.writeRegisters(CAMERA_AT, CAMERA_SENSITIVITY.block1)
        .then(() => link.writeRegisters(CAMERA_AT + 0x1a, CAMERA_SENSITIVITY.block2))
        .then(() => link.writeRegisters(CAMERA_AT + 0x33, [CAMERA_BASIC_MODE]))
        // Starts tracking.
        .then(() => link.writeRegisters(CAMERA_AT + 0x30, [0x08]))
        .then(() => { cameraSet = true; });
    }
    if (extension === null) return identifyExtension();
    if (extension === "nunchuk" && !nunchukBlock) {
      return link.read(REGISTERS, NUNCHUK_CALIBRATION_AT, MEMORY_BLOCK_BYTES).then((block) => { nunchukBlock = nunchukCalibration(block); });
    }
    if (!reporting) return link.command(OUT.reporting, [CONTINUOUS_BIT, EVERYTHING_REPORT]).then(() => { reporting = true; });
    return null;
  }

  let task = null;
  const tasks = setInterval(() => {
    if (task) return;
    // A step that fails is retried on the next tick.
    task = nextTask()?.catch(() => {}).finally(() => { task = null; }) ?? null;
  }, TASK_TICK_MS);

  function onReport({ reportId, data }) {
    answered = true;
    if (reportId === IN.status) onStatus(data);
    link.deliver(reportId, data);
    if (reportId !== IN.extensionOnly && data.byteLength >= 2) buttons = coreButtons(data);
    if (reportId !== EVERYTHING_REPORT || data.byteLength < EVERYTHING_BYTES) return;

    acceleration = accelerationInG(rawAcceleration(data), calibration ?? REMOTE_ACCEL_FALLBACK);
    shake.sample(acceleration, now());
    lights = cameraLights(data, CAMERA_OFFSET);
    barMiddle = followBar(lights);
    if (extension !== "nunchuk" || !nunchukBlock) return;
    nunchuk = nunchukOf(data, EXTENSION_OFFSET, nunchukBlock);
    nunchukShake.sample(nunchuk.acceleration, now());
  }
  device.addEventListener("inputreport", onReport);

  return {
    name: device.productName,
    state: () => ({
      answered,
      ready: Boolean(calibration) && cameraSet && reporting,
      buttons,
      acceleration,
      shaking: shake.shaking(now()),
      lights,
      pointer: pointerOf(barMiddle),
      horizon: horizonOf(lights, acceleration),
      nunchuk: nunchuk && { ...nunchuk, shaking: nunchukShake.shaking(now()) },
      extension,
      battery,
      batteryLow
    }),
    setRumble: link.setRumble,
    // 0 is player 1. There is no LED past the fourth.
    setPlayer(player) {
      const wanted = player < PLAYERS ? LED_1 << player : 0;
      if (wanted === leds) return;
      leds = wanted;
      ledLit = false;
    },
    async close() {
      clearInterval(tasks);
      device.removeEventListener("inputreport", onReport);
      await link.setRumble(false);
      await device.close();
    }
  };
}

/** Follows every granted Wii Remote as it comes and goes; call request() only when `supported`. */
export function wireWiiRemotes({ hid = globalThis.navigator?.hid, now } = {}) {
  // HIDDevice -> remote, or null while it opens.
  const opened = new Map();

  async function open(device) {
    opened.set(device, null);
    try {
      opened.set(device, await openWiiRemote(device, { now }));
    } catch {
      // In use by another program or just disconnected: refresh() tries again.
      opened.delete(device);
    }
  }

  async function refresh() {
    if (!hid) return;
    const granted = (await hid.getDevices()).filter(isWiiRemote);
    for (const [device, remote] of opened) {
      if (granted.includes(device)) continue;
      opened.delete(device);
      await remote?.close();
    }
    await Promise.all(granted.filter((device) => !opened.has(device)).map(open));
  }

  const onChange = () => void refresh();
  hid?.addEventListener("connect", onChange);
  hid?.addEventListener("disconnect", onChange);

  return {
    supported: Boolean(hid),
    // In the order they were granted, which is also the player number each one shows.
    remotes() {
      const answering = [...opened.values()].filter((remote) => remote?.state().answered);
      answering.forEach((remote, player) => remote.setPlayer(player));
      return answering;
    },
    refresh,
    // The browser only allows this from a click.
    async request() {
      await hid.requestDevice({ filters: WII_REMOTE_FILTERS });
      await refresh();
    },
    async forget() {
      await Promise.all([...opened.keys()].map((device) => device.forget()));
      await refresh();
    },
    async stop() {
      hid?.removeEventListener("connect", onChange);
      hid?.removeEventListener("disconnect", onChange);
      const remotes = [...opened.values()];
      opened.clear();
      await Promise.all(remotes.map((remote) => remote?.close()));
    }
  };
}
