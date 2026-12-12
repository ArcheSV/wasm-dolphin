import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Settings the player can change from the page's HOME Menu during a game.

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("?speed= and ?oc= read from any query, the embed's own or one the page sends later", async () => {
  const { requestedCpuOverclock, requestedEmulationSpeed } = await import("../src/core-host.js");
  assert.equal(requestedEmulationSpeed("?speed=1.5"), 1.5);
  assert.equal(requestedEmulationSpeed("?speed=unlimited"), 0);
  assert.equal(requestedEmulationSpeed(""), 1);
  assert.equal(requestedCpuOverclock(new URLSearchParams("oc=2")), 2);
  assert.equal(requestedCpuOverclock("?oc=9"), 1);
});

test("setSpeed asks a running worker and keeps the factors for the next boot", async () => {
  const { UpstreamWorkerAdapter } = await import("../src/upstream-worker-adapter.js");
  const adapter = new UpstreamWorkerAdapter();
  assert.deepEqual(await adapter.setSpeed({ emulationSpeed: 0, cpuOverclock: 1.5 }), { applied: false, reason: "core-not-loaded" });
  assert.deepEqual([adapter.emulationSpeed, adapter.cpuOverclock], [0, 1.5]);
  const sent = [];
  adapter.loaded = true;
  adapter.request = async (type, payload) => { sent.push([type, payload]); return {}; };
  await adapter.setSpeed({ emulationSpeed: 2 });
  assert.deepEqual(sent, [["setSpeed", { emulationSpeed: 2, cpuOverclock: 1.5 }]]);
});

test("setWiiNunchuk reaches a running worker only; before, the boot plugs it", async () => {
  const { UpstreamWorkerAdapter } = await import("../src/upstream-worker-adapter.js");
  const adapter = new UpstreamWorkerAdapter();
  const posted = [];
  adapter.post = (type, payload) => posted.push([type, payload]);
  adapter.setWiiNunchuk(false);
  assert.deepEqual(posted, []);
  adapter.loaded = true;
  adapter.setWiiNunchuk(false);
  assert.deepEqual(posted, [["setWiiNunchuk", { attached: false }]]);
});

test("the worker and the core take the Nunchuk, the speed and the clock with the game running", async () => {
  const worker = await read("../src/upstream-discio-worker.js");
  assert.match(worker, /case "setWiiNunchuk":\s*api\?\.setWiiNunchukAttached\?\.\(payload\.attached \? 1 : 0\)/);
  assert.match(worker, /case "setSpeed":[^]*?setCpuOverclock[^]*?setEmulationSpeed/);

  const core = await read("../core/upstream/dolphin_web_core.cpp");
  const body = (name) => core.match(new RegExp(`\\n(?:int|void) ${name}\\([^)]*\\)\\n\\{([^]*?)\\n\\}`))[1];
  assert.match(body("SetWiiNunchukAttached"), /GetStateLock\(\)[^]*SetSelectedAttachment\(extension\)/);
  for (const [name, setting] of [["SetCpuOverclock", "MAIN_OVERCLOCK"], ["SetEmulationSpeed", "MAIN_EMULATION_SPEED"]]) {
    assert.doesNotMatch(body(name), /if \(s_runtime_initialized \|\|/, `${name} no longer refuses a running core`);
    assert.match(body(name), new RegExp(`if \\(s_runtime_initialized\\)\\s*Config::SetBase\\(Config::${setting}, factor\\)`));
  }
});

test("the embed swaps the Nunchuk and applies the query's running settings when the page sends them", async () => {
  const embed = await read("../src/embed.js");
  assert.match(embed, /type === "controls"[^]*?if \(isWiiGame\(\) && nunchuk !== nunchukAttached\)[^]*?host\.setWiiNunchuk\(nunchuk\)/);
  assert.match(embed, /type === "settings" && message\.query !== settingsQuery[^]*?applyRunningSettings/);
  assert.match(embed, /function applyRunningSettings\(params\)[^]*?host\.setEnhancements\([^]*?host\.setSpeed\(/);
});
