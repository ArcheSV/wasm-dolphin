// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// Motion sensors and touchpad of Sony gamepads over WebHID, since the Gamepad API lacks them.
// Report layouts as in Linux's hid-playstation.c.

const SONY = 0x054c;
const DUALSHOCK_4 = Object.freeze([0x05c4, 0x09cc, 0x0ba0]);
const DUALSENSE = Object.freeze([0x0ce6, 0x0df2]);

export const MOTION_PAD_FILTERS = Object.freeze(
  [...DUALSHOCK_4, ...DUALSENSE].map((productId) => ({ vendorId: SONY, productId }))
);

export const isMotionPad = (device) =>
  device.vendorId === SONY && (DUALSHOCK_4.includes(device.productId) || DUALSENSE.includes(device.productId));

// Offsets by report id, USB then Bluetooth: gyro and acceleration are 3 LE int16, touch 4 bytes.
const REPORT_LAYOUTS = Object.freeze({
  dualShock4: Object.freeze({
    0x01: Object.freeze({ gyro: 12, acceleration: 18, touch: 34 }),
    0x11: Object.freeze({ gyro: 14, acceleration: 20, touch: 36 })
  }),
  dualSense: Object.freeze({
    0x01: Object.freeze({ gyro: 15, acceleration: 21, touch: 32 }),
    0x31: Object.freeze({ gyro: 16, acceleration: 22, touch: 33 })
  })
});
const RAW_PER_G = 8192;
// 2000 degrees per second over an int16.
const RAW_PER_DEG_S = 16.4;
// In both models; the height differs.
const TOUCHPAD_WIDTH = 1920;
const FINGER_LIFTED = 0x80;
const FINGER_ID = 0x7f;
// Over Bluetooth the reports carry no sensors until this feature report is read once.
const BLUETOOTH_CALIBRATION_REPORT = 0x05;

/** Acceleration in g, or null when the report has none. */
export function accelerationOf(productId, reportId, data) {
  const offset = layoutOf(productId, reportId)?.acceleration;
  if (offset === undefined || data.byteLength < offset + 6) return null;
  return [0, 2, 4].map((axis) => data.getInt16(offset + axis, true) / RAW_PER_G);
}

/** Degrees per second, anticlockwise about +x right, +y out of the face, +z towards the player. */
export function turnRateOf(productId, reportId, data) {
  const offset = layoutOf(productId, reportId)?.gyro;
  if (offset === undefined || data.byteLength < offset + 6) return null;
  return [0, 2, 4].map((axis) => data.getInt16(offset + axis, true) / RAW_PER_DEG_S);
}

/** First finger in touchpad widths from the top left; `finger` is null while nothing touches. */
export function touchOf(productId, reportId, data) {
  const offset = layoutOf(productId, reportId)?.touch;
  if (offset === undefined || data.byteLength < offset + 4) return null;
  // The DualShock 4 puts the number of touch packets two bytes before the first one.
  if (DUALSHOCK_4.includes(productId) && data.getUint8(offset - 2) === 0) return null;
  const contact = data.getUint8(offset);
  const middle = data.getUint8(offset + 2);
  return {
    finger: contact & FINGER_LIFTED ? null : contact & FINGER_ID,
    x: (((middle & 0x0f) << 8) | data.getUint8(offset + 1)) / TOUCHPAD_WIDTH,
    y: ((data.getUint8(offset + 3) << 4) | (middle >> 4)) / TOUCHPAD_WIDTH
  };
}

function layoutOf(productId, reportId) {
  return (DUALSENSE.includes(productId) ? REPORT_LAYOUTS.dualSense : REPORT_LAYOUTS.dualShock4)[reportId];
}

// A shake is held for SHAKE_HOLD_MS so that shaking reads as one press instead of a flicker.
const SHAKE_G = 0.7;
const SHAKE_HOLD_MS = 200;
const REST_FOLLOW_MS = 150;

// A slow average of the acceleration tracks gravity; what exceeds it is the player's push.
export function createShakeDetector() {
  let rest = null;
  let sampledAt = 0;
  let shakenAt = -Infinity;

  return {
    // `acceleration` in g, `now` in ms.
    sample(acceleration, now) {
      if (!rest) {
        rest = [...acceleration];
        sampledAt = now;
        return;
      }
      const push = Math.hypot(...acceleration.map((value, axis) => value - rest[axis]));
      if (push >= SHAKE_G) shakenAt = now;
      const follow = 1 - Math.exp(-(now - sampledAt) / REST_FOLLOW_MS);
      rest = rest.map((value, axis) => value + (acceleration[axis] - value) * follow);
      sampledAt = now;
    },
    shaking(now) {
      return now - shakenAt < SHAKE_HOLD_MS;
    }
  };
}

// Gyroscopes drift: as in Dolphin's IMUGyroscope, readings steady for STILL_MS become the zero.
const STILL_DEG_S = 2;
const STILL_MS = 3000;
// A longer gap between readings means the gamepad was disconnected.
const LONGEST_TURN_MS = 50;

/** Adds up turns to the right about the true vertical, so tilt does not matter, and upwards. */
export function createTurnMeter() {
  // The first reading is the best guess until the gamepad is seen at rest.
  let atRest = null;
  let still = null;
  let up = null;
  let sampledAt = null;
  let right = 0;
  let upwards = 0;

  function followRest(turnRate, now) {
    atRest ??= turnRate;
    const average = still?.sum.map((value) => value / still.count);
    if (!average || turnRate.some((value, axis) => Math.abs(value - average[axis]) > STILL_DEG_S)) {
      still = { since: now, sum: [0, 0, 0], count: 0 };
    }
    still.sum = still.sum.map((value, axis) => value + turnRate[axis]);
    still.count += 1;
    if (now - still.since >= STILL_MS) atRest = still.sum.map((value) => value / still.count);
  }

  return {
    // `turnRate` in degrees per second, `acceleration` in g, `now` in ms.
    sample(turnRate, acceleration, now) {
      followRest(turnRate, now);
      const elapsed = sampledAt === null ? 0 : now - sampledAt;
      sampledAt = now;
      const follow = 1 - Math.exp(-elapsed / REST_FOLLOW_MS);
      up = up ? up.map((value, axis) => value + (acceleration[axis] - value) * follow) : [...acceleration];
      if (elapsed > LONGEST_TURN_MS) return;

      const turn = turnRate.map((value, axis) => value - atRest[axis]);
      const speed = Math.hypot(...turn);
      const weight = Math.hypot(...up);
      if (speed <= STILL_DEG_S || weight === 0) return;
      // Subtract the tremor threshold so the pointer starts without a jump.
      const degrees = ((speed - STILL_DEG_S) / speed) * (elapsed / 1000);
      const [pitch, yaw, roll] = turn.map((value) => value * degrees);
      // Anticlockwise seen from above is a turn to the left.
      right -= (pitch * up[0] + yaw * up[1] + roll * up[2]) / weight;
      upwards += pitch;
    },
    take() {
      const turned = { right, up: upwards };
      right = 0;
      upwards = 0;
      return turned;
    }
  };
}

/** Adds up finger movement in touchpad widths. A new touch does not move the pointer. */
export function createSwipeMeter() {
  let last = null;
  let x = 0;
  let y = 0;

  return {
    sample(touch) {
      if (last && touch.finger !== null && touch.finger === last.finger) {
        x += touch.x - last.x;
        y += touch.y - last.y;
      }
      last = touch.finger === null ? null : touch;
    },
    touching: () => last !== null,
    take() {
      const slid = { x, y };
      x = 0;
      y = 0;
      return slid;
    }
  };
}

/** Calls `onReading` with { acceleration, turnRate, touch }. Resolves to a function that stops it. */
export async function watchPadSensors(device, onReading) {
  if (!device.opened) await device.open();
  let askedForSensors = false;
  const onReport = (event) => {
    const acceleration = accelerationOf(device.productId, event.reportId, event.data);
    if (acceleration) {
      onReading({
        acceleration,
        turnRate: turnRateOf(device.productId, event.reportId, event.data),
        touch: touchOf(device.productId, event.reportId, event.data)
      });
      return;
    }
    if (askedForSensors) return;
    askedForSensors = true;
    // If it refuses, it keeps sending short reports and simply has no sensors.
    device.receiveFeatureReport(BLUETOOTH_CALIBRATION_REPORT).catch(() => {});
  };
  device.addEventListener("inputreport", onReport);
  return () => {
    device.removeEventListener("inputreport", onReport);
    return device.close();
  };
}

const sum = (moves, axis) => moves.reduce((total, move) => total + move[axis], 0);

/** Follows granted gamepads; turned() (degrees) and slid() return movement since the last call. */
export function wirePadSensors({ hid = globalThis.navigator?.hid, now = () => performance.now() } = {}) {
  const watched = new Map();

  async function watch(device) {
    const entry = { detector: createShakeDetector(), turns: createTurnMeter(), swipes: createSwipeMeter(), stop: null };
    watched.set(device, entry);
    try {
      entry.stop = await watchPadSensors(device, ({ acceleration, turnRate, touch }) => {
        const at = now();
        entry.detector.sample(acceleration, at);
        if (turnRate) entry.turns.sample(turnRate, acceleration, at);
        if (touch) entry.swipes.sample(touch);
      });
    } catch {
      // In use by another program or just unplugged: refresh() tries again.
      watched.delete(device);
    }
  }

  async function refresh() {
    if (!hid) return;
    const granted = (await hid.getDevices()).filter(isMotionPad);
    for (const [device, entry] of watched) {
      if (granted.includes(device)) continue;
      watched.delete(device);
      await entry.stop?.();
    }
    // When another reader of the same gamepad stops, it closes the device for everyone.
    const closed = [...watched.keys()].filter((device) => !device.opened);
    await Promise.all(closed.map((device) => device.open().catch(() => {})));
    await Promise.all(granted.filter((device) => !watched.has(device)).map(watch));
  }

  const onChange = () => void refresh();
  hid?.addEventListener("connect", onChange);
  hid?.addEventListener("disconnect", onChange);

  return {
    supported: Boolean(hid),
    names: () => [...watched.keys()].map((device) => device.productName),
    shaking: () => [...watched.values()].some(({ detector }) => detector.shaking(now())),
    turned() {
      const turns = [...watched.values()].map(({ turns }) => turns.take());
      return { right: sum(turns, "right"), up: sum(turns, "up") };
    },
    slid() {
      const slides = [...watched.values()].map(({ swipes }) => swipes.take());
      return { x: sum(slides, "x"), y: sum(slides, "y") };
    },
    touching: () => [...watched.values()].some(({ swipes }) => swipes.touching()),
    refresh,
    // The browser only allows this from a click.
    async request() {
      await hid.requestDevice({ filters: MOTION_PAD_FILTERS });
      await refresh();
    },
    async forget() {
      const devices = [...watched.keys()];
      await Promise.all(devices.map((device) => device.forget()));
      await refresh();
    },
    async stop() {
      hid?.removeEventListener("connect", onChange);
      hid?.removeEventListener("disconnect", onChange);
      const entries = [...watched.values()];
      watched.clear();
      await Promise.all(entries.map((entry) => entry.stop?.()));
    }
  };
}
