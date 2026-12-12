import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { WII_INPUTS, changedWiiInputs, wiiInputLevels } from "../src/wii-input.js";

const core = readFileSync(join(resolve(import.meta.dirname, ".."), "core/upstream/dolphin_web_core.cpp"), "utf8");
const quoted = (text) => [...text.matchAll(/"([^"]+)"/g)].map(([, name]) => name);
const coreInputs = quoted(core.match(/WII_INPUT_NAMES = \{([\s\S]*?)\};/)[1]);
const mapping = core.match(/WIIMOTE_MAPPING = R"\(([\s\S]*?)\)";/)[1];

test("page side names the Wii Remote's inputs as the core does, in its order", () => {
  assert.deepEqual([...WII_INPUTS], coreInputs);
  assert.equal(Number(core.match(/std::array<const char\*, (\d+)> WII_INPUT_NAMES/)[1]), coreInputs.length);
});

// Dolphin silently reads an input that the device does not have as never pressed.
test("the Wii Remote's mapping reads inputs the device has, and every one of them", () => {
  const read = new Set();
  for (const line of mapping.split("\n").filter((line) => line.includes(" = ") && !line.startsWith("Device"))) {
    const expression = line.slice(line.indexOf(" = ") + 3);
    const names = [...expression.matchAll(/`([^`]+)`/g)].map(([, name]) => name);
    for (const name of names.length ? names : [expression.trim()]) read.add(name);
  }
  read.delete("Motor");
  assert.deepEqual([...read].sort(), [...coreInputs].sort());
});

test("each player's inputs reach the core after those of the players before", () => {
  const nothing = wiiInputLevels();
  const a = wiiInputLevels({ pressed: ["A"] });
  assert.deepEqual(changedWiiInputs(nothing, a), [[WII_INPUTS.indexOf("A"), 1]]);
  assert.deepEqual(changedWiiInputs(nothing, a, 2), [[2 * WII_INPUTS.length + WII_INPUTS.indexOf("A"), 1]]);
  assert.match(core, /s_wii_input_levels\[input \/ inputs\]\[input % inputs\]/);
  assert.match(core, /constexpr int WII_REMOTES = DolphinWeb::DirectPad::DIRECT_PAD_PORTS;/);
});

test("a real remote's accelerometer goes at the scale the mapping undoes", () => {
  const level = (levels, name) => levels[WII_INPUTS.indexOf(name)];
  const metresPerLevel = Number(mapping.match(/IMUAccelerometer\/Down = `Accel Down` \* ([\d.]+)/)[1]);
  const gravity = Number(mapping.match(/IMUAccelerometer\/Up = if\(`Real Remote`, `Accel Up` \* [\d.]+, ([\d.]+)\)/)[1]);
  for (const factor of mapping.matchAll(/Accel \w+` \* ([\d.]+)/g)) assert.equal(Number(factor[1]), metresPerLevel);

  const lights = [null, null, null, null];
  const atRest = wiiInputLevels({ real: { acceleration: [0, 0, 1], nunchukAcceleration: null, lights } });
  assert.ok(Math.abs(level(atRest, "Accel Up") * metresPerLevel - gravity) < 1e-4);
  assert.ok(Math.abs(level(atRest, "Nunchuk Accel Up") * metresPerLevel - gravity) < 1e-4);

  // +x left, +y back, +z face. The level saturates at 5 g.
  const swung = wiiInputLevels({ real: { acceleration: [-2, 3, -7], nunchukAcceleration: [1, -1, 0], lights } });
  const held = Object.fromEntries(WII_INPUTS.map((name, index) => [name, swung[index]]).filter(([, value]) => value > 0));
  assert.deepEqual(Object.keys(held), [
    "Real Remote", "Accel Down", "Accel Right", "Accel Backward", "Nunchuk Accel Left", "Nunchuk Accel Forward",
  ]);
  assert.equal(held["Accel Down"], 1);
  assert.ok(Math.abs(held["Accel Backward"] - 0.6) < 1e-6);
});
