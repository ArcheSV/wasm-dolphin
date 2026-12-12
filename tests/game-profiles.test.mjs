import assert from "node:assert/strict";
import test from "node:test";

import { lookupGameProfile } from "../src/game-profiles.js";

const PROFILES = {
  ABC: { remote: "sideways" },
  ABCP01: { renderer: "hardware" },
  XYZ: { renderer: "software" },
  XYZE01: { renderer: "hardware" }
};

test("a game id finds its title's entry and its own, the id's winning", () => {
  assert.deepEqual(lookupGameProfile(PROFILES, "ABCP01"), { remote: "sideways", renderer: "hardware" });
  assert.deepEqual(lookupGameProfile(PROFILES, "abce01"), { remote: "sideways" });
  assert.deepEqual(lookupGameProfile(PROFILES, "XYZE01"), { renderer: "hardware" });
  assert.deepEqual(lookupGameProfile(PROFILES, "XYZJ01"), { renderer: "software" });
});

test("no table, no id or no entry: no profile", () => {
  assert.equal(lookupGameProfile(null, "ABCP01"), null);
  assert.equal(lookupGameProfile(PROFILES, null), null);
  assert.equal(lookupGameProfile(PROFILES, "QQQE01"), null);
  assert.equal(lookupGameProfile({ __proto__: { ABC: { remote: "sideways" } } }, "ABCP01"), null, "inherited keys are not entries");
});
