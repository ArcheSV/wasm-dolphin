import assert from "node:assert/strict";
import test from "node:test";

import { CONF_GAP, CONF_POINTER, CONF_ROOT } from "../src/aot-discovery.js";
import { regionHash } from "../src/aot-plan.js";
import { OS_MODULE_LIST_HEAD, R_PPC_ADDR32, R_PPC_REL24, parseRel, planRel, readLinkedModules, relocateModulePlan } from "../src/aot-rel.js";
import { asm, assemble, buildRel } from "./aot-asm.mjs";
import { REL_ID, linkedMemory, rel } from "./helpers/aot-linked-rel.mjs";

test("aot rel: header, sections and relocations are parsed", () => {
  const r = parseRel(rel().bytes);
  assert.equal(r.header.id, REL_ID);
  assert.deepEqual(r.sections.map((s) => [s.exec, s.size]), [[false, 0], [true, 28], [false, 4]]);
  assert.deepEqual(r.imports[0].relocs.map((x) => [x.section, x.offset, x.type]), [[1, 4, R_PPC_REL24], [2, 0, R_PPC_ADDR32]]);
  assert.throws(() => parseRel(new Uint8Array(16)), /incomplete/);
});

test("aot rel: discovery follows relocated calls and vtables, in (section, offset) form", () => {
  const { bytes, labels } = rel();
  const plan = planRel(bytes, { name: "m.rel" });
  const byEntry = new Map(plan.functions.map((f) => [f.entry, f]));
  assert.equal(byEntry.get(labels.prolog).confidence, CONF_ROOT);
  assert.equal(byEntry.get(labels.helper).confidence, CONF_ROOT, "the call resolved through REL24");
  assert.equal(byEntry.get(labels.vfunc).confidence, CONF_POINTER, "reached through the relocated vtable");
  assert.ok(plan.functions.every((f) => f.section === 1));
  assert.deepEqual(plan.sections[1].relocWords, [4]);
});

test("aot rel: a function only found in a gap may end on a tail call into the DOL", () => {
  // tail is reachable from nothing: gap filling has to accept its relocated "b" out of the module.
  const c = assemble(0, [
    "prolog", asm.blr(),
    0,
    "tail", asm.li(3, 1), asm.b(0, 0)
  ]);
  const bytes = buildRel({
    id: REL_ID,
    text: c.words,
    prolog: c.labels.prolog,
    dolRelocs: [{ section: 1, offset: c.labels.tail + 4, type: R_PPC_REL24, addend: 0x80004000 }]
  });
  const tail = planRel(bytes).functions.find((f) => f.entry === c.labels.tail);
  assert.ok(tail, "the gap function is planned");
  assert.equal(tail.confidence, CONF_GAP);
});

test("aot rel: a linked module is relocated and fingerprinted from memory; another one is refused", () => {
  const plan = planRel(rel().bytes);
  const { read32, A1, labels } = linkedMemory();
  const [linked] = readLinkedModules(read32);
  assert.equal(linked.id, REL_ID);
  assert.equal(linked.sections[1].address, A1);
  const placed = relocateModulePlan(plan, linked, read32);
  const helper = placed.functions.find((f) => f.entry === labels.helper);
  assert.ok(helper);
  assert.deepEqual(helper.ranges, [[labels.helper, labels.helper + 8]]);
  assert.equal(helper.hash, regionHash(read32, helper.ranges));
  assert.equal(relocateModulePlan(plan, { ...linked, id: 99 }, read32), null);
  const other = linkedMemory({ corrupt: true });
  assert.equal(relocateModulePlan(plan, readLinkedModules(other.read32)[0], other.read32), null, "different code under the same id");
});

test("aot rel: a corrupt module list ends the walk without throwing", () => {
  const loop = new Map([[OS_MODULE_LIST_HEAD, 0x80600000], [0x80600000, 1], [0x80600004, 0x80600000], [0x8060000c, 0], [0x80600010, 0x80600040]]);
  assert.equal(readLinkedModules((a) => loop.get(a) ?? 0).length, 1);
  assert.deepEqual(readLinkedModules(() => 0), []);
});

test("aot rel: imports sharing a relocation run without END are refused, not quadratic (review P1-2)", () => {
  const S = 1 << 20, u = new Uint8Array(S), v = new DataView(u.buffer), half = S / 2;
  v.setUint32(0x10, 0x40);
  v.setUint32(0x28, 0x40);
  v.setUint32(0x2c, half - 0x40);
  for (let o = 0x40; o + 8 <= half; o += 8) { v.setUint32(o, 1); v.setUint32(o + 4, half); }
  for (let r = half; r + 8 <= S; r += 8) u[r + 2] = 1;
  const t0 = performance.now();
  assert.throws(() => parseRel(u), /overlap/);
  assert.ok(performance.now() - t0 < 1000);
});
