// A small REL module and the guest memory after the OS has linked it.
import { OS_MODULE_LIST_HEAD, R_PPC_ADDR32, R_PPC_REL24 } from "../../src/aot-rel.js";
import { asm, assemble, buildRel } from "../aot-asm.mjs";

export const REL_ID = 7;

// prolog calls helper through a REL24 relocation; vfunc is only an ADDR32 in section 2, a vtable.
function code(base) {
  return assemble(base, [
    "prolog", asm.stwu(1, 1, -16), (pc, l) => asm.bl(pc, l.helper), asm.blr(),
    "helper", asm.li(3, 1), asm.blr(),
    "vfunc", asm.li(3, 5), asm.blr()
  ]);
}

export function rel() {
  const c = code(0);
  const text = [...c.words];
  text[1] = 0x48000001; // on disc the call is not relocated yet: "bl ."
  return {
    bytes: buildRel({
      id: REL_ID,
      text,
      data: [0],
      prolog: c.labels.prolog,
      relocs: [
        { section: 1, offset: 4, type: R_PPC_REL24, targetSection: 1, addend: c.labels.helper },
        { section: 2, offset: 0, type: R_PPC_ADDR32, targetSection: 1, addend: c.labels.vfunc }
      ]
    }),
    labels: c.labels
  };
}

// Guest memory with the module at M, section 1 at A1 and section 2 at A2.
export function linkedMemory({ corrupt = false } = {}) {
  const M = 0x80500000, A1 = 0x80500100, A2 = 0x80500200;
  const mem = new Map();
  const c = code(A1);
  c.words.forEach((w, i) => mem.set(A1 + i * 4, w));
  if (corrupt) mem.set(c.labels.helper, asm.li(3, 2));
  mem.set(A2, c.labels.vfunc);
  mem.set(OS_MODULE_LIST_HEAD, M);
  mem.set(M, REL_ID);
  mem.set(M + 4, 0);
  mem.set(M + 0x0c, 3);
  mem.set(M + 0x10, M + 0x40);
  [[0, 0], [A1 | 1, c.words.length * 4], [A2, 4]].forEach(([o, s], i) => { mem.set(M + 0x40 + i * 8, o); mem.set(M + 0x44 + i * 8, s); });
  return { read32: (a) => mem.get(a) ?? 0, A1, labels: c.labels };
}
