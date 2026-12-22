# Region translator (P4, patch 0075)

The JIT side of the region recompiler: one WASM function body ("fragment")
per function of the compilation plan, which the region assembler
(`src/aot-region-module.js`) links into a region module. The interface is in
the P4 section of the plan; this note is how the translator meets it.

## Fragment

`(param i32 state) (result i32)`, the block type. Returned to
`RunWasmRegion`:

| value | meaning |
| --- | --- |
| 0 | continue at `state.pc`: state flushed, downcount accounted |
| 1 | the core runs a block at `state.pc`: it is not an entry, or the region left at an op whose rare arm it does not carry (a side exit; state flushed, cycles up to that op accounted) |
| 2 | halted: exception vectored, helper stop, invalidation |
| other | a guest return to that pc, which the calling fragment compares with its continuation |

Shape:

```
(local ...)                       ; union of the block emitter's locals
loop $dispatch
  ; entry dispatch on state.pc: a chain of compares over the fragment's
  ; declared entries (function entry, extra entries, returns after an
  ; internal bl), each `br`-ing to its block's label; no match -> return 1
  block $b0 ... block $bN
    ...
  end
  ; block k body, emitted by the block emitter in fragment mode
  ; block end: pc = npc, downcount -= cycles(k)
  ;   downcount <= 0           -> return 0
  ;   next pc is in this fragment -> br $dispatch
  ;   direct b/bl to another function -> reloc `jump` (return_call)
  ;   blr / bctr / bctrl         -> reloc `dispatch` (return_call)
end
```

The entry dispatch is a compare chain first (fragments are functions, a few
to a few dozen blocks); a `br_table` over a dense remap comes later if
profiles show it matters.

## Block emitter in fragment mode

The block emitter builds one module per block today. In fragment mode
(a `WasmFragmentRelocs` collector installed):

- helper calls carry a 5-byte LEB index and a reloc by name (done, step 1);
- a block's early exits, which return 1 ("halted") to `RunWasmBlock` today,
  return 2 instead: the region convention;
- the tail that `RunWasmBlock` does in C++ for a completed block
  (`pc = npc`, downcount, performance monitor) is emitted in WASM;
- locals are the fixed groups the emitter already declares, so every block
  of a fragment shares one declaration.

Block bytes outside fragment mode stay identical (cache keys unchanged);
the oracle tests and the homebrew fuzz check it at every step.

## Steps

1. Helper call relocs and the state layout export. Done.
2. Fragment mode in the block emitter: early exits return 2, the completed
   block tail in WASM (pc = npc, downcount -= the block's cycles; the
   performance monitor is not updated yet). `_DolphinWeb_AotTranslateForTest`
   returns the block at an entry as `{entry, entries: [entry], code, relocs}`.
   `tests/aot-region-core.test.mjs` runs the N-slice equivalence on the core:
   per plan function, the block at its entry is a fragment, regions are
   assembled by `src/aot-region-module.js`, compiled and run by the core with
   its real helpers, and the full oracle state and all of RAM must match the
   interpreter (downcount included; a call that does not return within its
   cycle budget is compared at the downcount where the regions ran out, one
   that ends in an exception at the exception). Test exports:
   `DolphinWeb_AotTestSetUp`, `AotTestRam`, `AotTestReset`, `AotTestState`,
   `AotTestInterpretOne`, `AotRunRegionForTest`, `JitHelperName`,
   `AotTestStackPointer`/`StackRestore` (after a trap). Done.
3. A function per fragment: the blocks reachable from its entry through
   static successors inside its plan ranges (at most 64), each block start an
   entry (return points after a `bl` included). Discovery resumes after an
   instruction the direct tier does not take (it runs outside the region,
   which picks up again after it). The fragment is a loop over a compare
   chain on state.pc; after a block: pc = npc, downcount -= cycles, return 0
   once downcount <= 0, a closing b/bl to a PC outside the fragment leaves
   through a `jump` reloc, anything else goes round the loop; a PC the
   fragment does not hold leaves through the `dispatch` reloc. A region
   holding several functions declares each PC once (first fragment wins).
   Done. cpufuzz, 12 seeds: 0 mismatch, 44-55 % of guest cycles in regions
   (2 % with the entry block alone).

   Found on the way, block JIT: the inline `mtmsr` applied MSR without taking
   exceptions held pending or the FP exception FE0/FE1 enable, which
   `Interpreter::mtmsr` and `FastMtmsr` take at once. It now leaves to the
   system helper when one is pending (oracle test).
4. Oracle region mode (`tests/aot-region-oracle.test.mjs`): the oracle's random
   programs as one fragment each, from its random states, with a full and a
   small cycle budget (the region stops between blocks with downcount below
   0; the interpreter is compared at that downcount). A cut prefix is
   analysed alone: whole-block analysis let an op skip FPRF/CR/GPR state a
   later op past the cut overwrites, visible at a region block boundary.
   800 programs, 1 218 runs (DSI, FP program exceptions and downcount exits
   in the middle of regions), 0 mismatch. Done. `icbi` invalidation of
   region code is step 5's (the dispatcher owns region lifetimes).
5. Regions in the dispatcher. `DolphinWeb_AotQueueRegion(bytes, entries,
   ranges, members)` from any thread, which also hashes the bytes (their
   module-cache key); the CPU thread maps queued modules at a slice boundary
   (during the first 3 s, slices of up to 8 ms; then up to 8 per slice while
   the estimate, size x the measured cost per byte, stays under 2.5 ms; a region with an entry HLE hooks, or whose code no
   longer matches the plan's hashes, is left out). With `jitoffthread=1` it
   never compiles one cold: a module not handed over before the boot is
   asked for with a compile request (no bytes: discio holds the Module under
   the key), and the region is installed once the
   worker set its ready byte, its synchronous compile then a hit in V8's
   native module cache (the block JIT runs the code meanwhile; a request
   never answered compiles synchronously after 5 s, counted as
   `installFallbacks`; the first 256 installs are sampled, time, size and
   path, in `DolphinWeb_JitRegionInstallSamples`, read with the stats). `ExecuteOneBlock` runs the region holding the pc before looking for
   a block, with translation and FP on only; block chaining stops at a
   region entry. `JitInterface::InvalidateICache(Line)` drops the regions
   covering the code (a page map rejects the rest in one lookup);
   `ClearCache` has them hashed again before they next run. On with `aot=1`, their only producer
   (`wasmjit` already carries 0/1/2). Stats: `DolphinWeb_JitRegionStats`,
   layout v1 agreed with the harness (88 bytes, off until enabled). Tests:
   `tests/aot-region-dispatch.test.mjs`. Done; the live check needs P7.
6. The FP analyses over a region, each behind its own flag.

## Open follow-ups (review of #43)

The three P1s and the trivial P2s are fixed in #43; the rest is tracked here.

- [ ] **Translator off the CPU thread reads CPU-thread state**: `Analyze` consults `HLE::TryReplaceFunction(symbol_db)`, `GetMode()` and breakpoints unsynchronised. Give the translator its own read-only view (or snapshot them on the CPU thread).
- [ ] **Analyzer options**: the translator's `PPCAnalyzer` does not take the JIT's options (e.g. DivByZeroExceptions, set by 2 game INIs), and they are not in the region cache key. Mirror the JIT's options and add them to `codegenMask`.
- [ ] **Emit diagnostics counters** (`s_wasm_emit_*`, `s_wasm_emit_fail_*`) are incremented by the translator and the CPU thread at once: thread_local or atomic.
- [ ] **Return code 1 after a mid-region `dispatch` exit** (an op outside the tier at `resume_pc`): code already ran, 1 claims nothing did. Harmless today; it skews `regionNotEntry`.
- [ ] **DropRegion rebuilds the entry filter** from ~135k entries per dropped region: O(N·135k) for a wide invalidation. Rebuild once per invalidation; free dropped handles; clear regions and the queue on shutdown.
- [ ] **Shared entry not remapped** when the first region holding it is dropped (speed only).
- [ ] **Oracle region mode forces `Exceptions=0`** at entry: no pending exception enters a region in the tests. Add cases.
- [ ] **No oracle case for icbi on the running region** (only lane 10 covers it).
- [ ] **Time shares**: validate the sampled shares against a V8 CPU profile once (< 5 points).
- [ ] **FP analyses over a region** (known-single, FPRF once per region, FPSCR in a local), each behind its own flag with oracle + race-perf pair (plan P4, next PR).
- [ ] **Flag name**: plan says `wasmjit=region`, shipped as `aot=1`; `docs/jit-flags.md` not updated.
- [ ] **One compiler worker**: blocks and regions not in the module map share a single worker, FIFO. Regions never queue there today (their live Module is in the map under their bytes' key), but a full map (49 152 entries) would send them behind every block. A second worker, or a priority lane for regions already hit, needs the client's watchdog and stats per worker: not trivial.
- [ ] **Bimodal hitch bursts on main** (not P4, found while reviewing #37): in about one race-perf run in six, on main as on a candidate, single dropped frames (36–47 ms) every ~20 VI in two segments of the race savestate (viSinceLoad ~1370–1720 and ~1920–2090); the other runs have 0–2. Measures: `measures/jit-robustness/race-perf/p37-review-vs-main-1300` and `p37-hitches-1500` (`cold.hitchList`). Next: `--pcsample` restricted to those VI ranges, runs with and without a burst compared (after #43).
- [x] **Late ready signal on the last region** (pair 16:00): a state load (`ClearCache`) zeroed the ready table and forgot the requests in flight; a mark that landed before it was lost and the region waited out the 5 s. Waiting regions now ask again after a cache clear. (#58; review: the re-post goes through the plan-hash and HLE checks and the slice budget, region posts also mark the request table for reset, and a region whose code is invalidated while it waits is dropped.)

### From the final review of #43 (P2)

- [ ] **Cold compile counted as Ready**: a ready byte set by another key of the slot, or a full module map, makes the CPU thread's compile of a region a cold one while `InstallPath::Ready` is recorded. Check the pthread's map before trusting the byte; count such installs apart.
- [ ] **Budget escapes**: the first module of a slice and the fallback compile are never refused by the slice budget. Bound both (defer a module whose estimate alone exceeds the slice target to a slice with nothing else).
- [ ] **Boot window on a first launch**: the 3 s window starts at the first install, which on a first launch (regions from the optimisation, minutes in) falls in the middle of play. Open it only for installs that come from the cache before the first image.
- [ ] **Hand-over before boot races**: `retain` does not receive the bytes, so the region's byte key is registered by an async digest that may land after the pthread barrier. Pass the bytes (or the key) to `retain` and await it before the barrier.
- [ ] **Modules kept for the session**: every region Module stays alive in discio's map (127 MB of wire bytes for a GameCube racing game) for the whole session. Release a region's Module once installed on every pthread, or cap by bytes.

Order after #43 (Main, 2026-10-20): TTFF aot=1 vs off on main; the late ready signal; the FP analyses; the dispatch share (22 % of host time).
- [ ] **Orphan request after a late mark** (review of #58, P3): when discio marks an old request after a cache clear but before the re-post, the region installs synchronously with the in-flight key still set, and the re-post's answer later leaves a stale 1 in the slot; a block sharing it compiles cold once. Same family as "Cold compile counted as Ready".

## Region chaining (patch 0102, 2026-10-21)

On the race with `aot=1` (night KPI, 2026-10-21), regions ran ~800 000 times
a second for ~245 guest cycles each: every jump or return out of a region
went back through `Run`, `ExecuteOneBlock` and `TryRunRegion` (a filter, the
mode checks and a `s_region_at` find in ~135 000 nodes), and the dispatcher
took 22 % of the CPU thread (`dispatchTimeShare`).

- The exit stub of a region module (`src/aot-region-module.js`), reached by
  a jump out of the region and by a `dispatch` (blr, bctr, bctrl) to a PC
  that is not one of its entries, calls `env.region_chain(state)`: the core
  answers the table index of the region mapped at `state.pc`, and the stub
  tail-calls its dispatcher with `return_call_indirect` through `env.table`
  (the core's function table). 0 returns to the dispatcher, as before.
- `RegionChainNext` chains under the dispatcher's own conditions: downcount
  left (an interrupt or an event ends the slice through downcount), an
  entry mapped at pc, translation and FP on, no performance monitor, the
  region verified since the last cache clear. Halts (code 2) never pass
  through the stub. A dropped region leaves `s_region_at`, so nothing
  chains into it; its handle is never freed.
- A direct-mapped cache (8192 slots) sits in front of `s_region_at` for the
  dispatcher, block chaining and chaining; it is cleared whenever the map
  changes.
- `?regionchain=0` turns chaining off (`DolphinWeb_JitSetRegionChaining`):
  the same core and modules, every exit back to the dispatcher (A/B).
- Counters: `DolphinWeb_JitRegionChainStats` (chained, out of time, no
  region, refused), reset with the region stats; race-perf reports them in
  `p4.diagnostics.regionChain`. `regionCalls` now counts dispatcher calls,
  a chain of regions being one.
- The assembler emits the chaining stub only for a core that exports the
  helper (`assembleRegion(..., { chain })`, set by `coreAssembleOptions`);
  otherwise its bytes are those of before 0102. Chained modules are keyed
  `region-v2:` (the stub imports `region_chain` and `table`), so a module
  assembled without chaining is never taken from the cache for a chaining
  core, and the other way round. The translated code does not change:
  `AOT_COMPILER_VERSION` stays as it is.
- Tests: `tests/aot-region-module.test.mjs` (two modules chained through a
  shared table, refusal), `tests/aot-region-dispatch.test.mjs` (one region
  per function: a whole call in one dispatch, downcount cuts and a loop
  across regions that never exits at the interpreter's state, no chaining
  into a dropped region).

## Function names (2026-10-22)

A region module carries a `name` section: the module is `r<lowest entry PC>`,
its functions `r<id>_dispatch`, `r<id>_inner`, `r<id>_exit` and
`r<id>_f<entry PC>` per fragment (8 hex digits each). Profiles (V8's
DevTools profiles, perf maps, jitdump) then show which region and which
guest function runs instead of `wasm-function[N]`. V8's code generation
ignores the section; the cache key holds the members, not the bytes, so a
module cached before it is still used (without names). `names: false` in
`assembleRegion` leaves it out.

## Heap layout guard (patch 0078, 2026-10-21)

Region code, like block code, embeds absolute addresses of the core's heap:
the emulated RAM and L1 (`WasmStateLayout.ram_base`, `l1_base`, read by the
fastmem paths). A block is regenerated live and keyed by the SHA-256 of its
bytes, so a moved RAM is a cache miss; a region is translated once and kept.
On a second launch with `aot=1`, P7 queued every cached region before the
boot: 127 MB copied into the core's heap before the core allocated the
emulated RAM, which then sat elsewhere. The cached regions read and wrote the
old address; the game diverged (a loop of "Invalid read" at frame ~130, a
million console lines, the browser process at 7-14 GB).

- `DolphinWeb_AotTranslate`'s sixth word is `WasmLayoutHash` of the layout
  the code was emitted for (every field: offsets and the RAM/L1 addresses);
  the region module carries it in a `region-layout` custom section.
- `DolphinWeb_AotQueueRegion` takes it (ninth argument); the install refuses
  a region whose layout differs from the session's, or that has none
  (`DolphinWeb_AotLayoutRefused` counts them). Compiler version 2: modules of
  version 1 have no layout.
  `DolphinWeb_AotLayoutWords` returns the layout's fields (which one moved).
- Checked live (2026-10-21, 3 relaunches of a seeded profile): 143 regions
  installed from the cache, 0 "Invalid read", ~6 900 frames in 40 s, peak
  3.9 GB. One earlier relaunch found the RAM elsewhere (all 143 refused, the
  game correct and slower): the heap is not always laid out the same, which
  is what position-independent code removes.
- Discio copies no region into the core's heap before the core has
  allocated the emulated RAM (`DolphinWeb_AotRamReady`, polled after the boot
  is submitted), and none whose layout already differs from the core's
  (counted with the core's refusals as `layoutRefused`).
- Installed regions keep their layout: a cache clear (a new boot) has them
  checked again, layout included, before they run; `CachedInterpreter::Shutdown`
  forgets every region, installed, waiting or queued (review of #62).
- After a refusal the session runs without those regions and nothing
  retranslates them: the cache keeps its modules, a relaunch under the same
  moved layout refuses again (counted per launch). The code's other absolute
  address, the `frsqrte_expected` table, is static data of the binary,
  covered by the core hash in the cache identity.
- Lane 11 of P4/P7 (`harness/probes/aot-second-launch.mjs`): seed, then launch
  again on the seed's origin (checked); pass when modules came from the
  region cache and were installed, 0 "Invalid read"; `refused-layout` (the
  heap moved, the game still correct) is told apart.
- [ ] **Retranslate after a layout refusal**: compare a cached module's
  layout with the core's once the RAM exists, mark the key not done, translate
  it again and overwrite the entry (review of #62, P1-3).
- [x] **Position-independent region code** (patch 0084): the machine code
  is main's (`i32.const base; offset; i32.add`), but the `i32.const` of each
  RAM or L1 base is a 5-byte padded signed LEB listed as a heap site (reloc
  kind 3; the module's `region-heap` section: the bases it holds and its
  sites, each with its form, `const` or a memarg `offset`). Discio patches a
  cached module's sites to this session's bases (`patchRegionHeap`) and
  compiles the patched bytes off the CPU thread before it queues them;
  `DolphinWeb_AotQueueRegion` takes the bases the sites hold, and the core
  refuses a region whose bases are not this session's, at install and when an
  installed one is checked again (a RAM allocated again under it, #62 P1-1).
  `WasmLayoutHash` leaves the two addresses out; the other fields stay
  guarded. Block modules are unchanged. Compiler version: 3 was reserved for
  0084; 0087 (merged first) bumps it to 5, which covers it.
  Measured on the race with aot=1 (Spark pairs) before this form: imported
  globals −0.8 %, locals copied at fragment entry −0.6 %, the base folded into
  the memarg offset −1.3 % (ARM rematerialises a large offset at every
  access; the `offset` form is kept for x64, where it folds into the
  addressing mode, untested without an x86 machine).
  Discio queues a module with the bases its final bytes hold (none without a
  section, which the core refuses), and the core checks the module's own
  `region-heap` section and every site against this session's bases. When the
  heap moved, the cache loader's compile of each unpatched module is thrown
  away: counted with the patched ones (`heapPatched`, `heapPatchedBytes`,
  `heapPatchFailed` in the region stats reply), up to the whole cache.
  Tests: a module patched for another heap runs there; a module with another
  session's bases is refused, and runs once patched back; a module without
  its section, with a site changed, or whose section claims other bases is
  refused by the core; a malformed section throws; the RAM moved under
  an installed region drops it; every fragment site holds the base, and no
  immediate holds a heap address outside the sites.
- [x] **35 regions dropped on every second launch** (KPI, d18249e, and locally): installed during the OS init, they were dropped by invalidations (icbi or DMA) over their ranges, and the code then ran in the block JIT for the session. Patch 0085: an invalidation over an installed region marks it unverified instead; before it next runs it is checked against the plan's hashes (as after a cache clear), and dropped only if its code changed. A region with a member that has no hash, or an HLE hook installed at an entry since, is dropped (a hook changes no byte); a forced invalidation (breakpoints) drops at once, as before; a region already due for a check is skipped by later invalidations. `DolphinWeb_AotRegionRechecks` counts the regions kept for a check, the checks passed and the regions invalidations looked at.
- [ ] **Second-launch TTFF +0.8 s** (first core frame 1.55 s against 0.72 s cold): the region cache read and compiled before the boot (`installBeforeBoot`). Load fewer modules before the boot, the rest after (target 10 s, today 2.05 s).

## FPU ops interpreted inside a region (patch 0105, 2026-10-22)

An FPU op the direct tier does not emit (the Rc forms, `mffs`, `mtfsf`,
the paired-single ops 0087 leaves to helpers, ...) used to end the
region's block: the region left for one op, the cached interpreter ran the
rest of the block, and the block chain came back at the next region entry
(~240 000 times a second on the race before 0087). In region translation it
is now a helper call, `EmitFpCall` or `EmitInterpretCall` (the mixed tier's
`allow_interpret_fallback`): dirty GPRs are stored before it, its outputs
are reloaded after it, and a halt returns 2. That is every FPU op that
cannot end a block (`RegionInterpretsInline`), the paired-single loads and
stores included: `psq_lx`, `psq_stx`, `psq_lux`, `psq_stux`, and
`psq_lu`/`psq_stu` with rA = 0 now run inside the region. System, cache and
branch ops, which may change the MSR, the translation or the code, still end
the region, which does not check the CPU's mode between its blocks. In
region code the fallback only takes those ops: any other op the emitter
refuses fails the block. Compiler version 6.

## Lazy CR and fused compare-branch (patch 0111, 2026-10-22)

A compare (`cmp*`, Rc=1) in region code was a three-way `if/else` that
wrote two words and read `xer_so_ov` (51 wasm instructions). It is now
one i64 store: A - B with both operands extended (signed or not), and bit
59 (SO) cleared. In Dolphin's format that reads as the interpreter's: LT
is bit 62, GT is (s64) > 0, EQ is a zero low word. A `bc` later in the
block on that field compares the operands again, as long as no op in
between writes them or the field (`regsOut`, `crOut`, `system` and the HLE
calls). The store stays, so every exit sees the exact CR.

SO must be clear for this. Regions refuse to run while XER.SO is set
(TryRunRegion, RegionWouldRun, RegionChainNext, and each fragment at its
entry, which returns 1), and the ops that can set it (`mtxer`, `mcrxr`,
the OE forms) run outside them. A zero difference is stored with bit 63
set, as the interpreter does: block code reads GT as "bit 63 clear"
(`mfcr`), so an EQ field must never be 0. In a V8
microbenchmark the lazy store without the fused branch was slower on
unpredictable branches (+14 to +30 %), so the two ship together. Compiler
version 10 (7 to 9 are taken by 0108 to 0110).

## MMU mode (patch 0091, with dispatch's 0090, 2026-10-22)

Under the MMU (bMMU, set by a game's INI) no wasm code of ours runs. The
slow paths of the emitter's loads and stores (the `read_u32` ... `write_u16`
helpers) take a DSI and go on with 0. The block JIT already refuses every
block when `jo.memcheck` is set, which the MMU mode sets
(`TryWriteWasmBlock`). Regions now do the same: the translator refuses
(`BuildRegionFragment`), and so does the install, even for a region from the
cache translated in a session without the MMU (`RegionInstallable`,
counted by `DolphinWeb_AotRegionsSkippedMmu`). MMU games keep the
CachedInterpreter with `aot=1`. Lifted once faults are delivered from our
code (deferred delivery on the slow paths: backlog).

## Memory-access counts (patch 0117, 2026-10-22)

`DolphinWeb_MemAccessStats(reset)` returns a 192-byte struct, layout v1
agreed with the harness (`race-perf --mem-stats`): guest instructions,
memory instructions by kind (integer, FP and paired-quantized loads and
stores), slow accesses by kind, `cyclesCovered`/`cyclesTotal`, the regions'
estimates and `staticSaturations`. `reset >= 0` zeroes it and turns counting
on at the next slice boundary; the CPU thread writes the struct whole at each
boundary, so read it as a seqlock (copies until two agree). The first reset
clears the JIT cache: race-perf resets, waits `--mem-warm` seconds, then
resets again for its window, so recompiles stay out of it. Slow accesses are
counted once per instruction, after it ran, and not when it faulted.

- **Blocks**: every block end (`EndBlock`, a `RunWasmBlock` that ends its
  block) carries an index into interned static counts taken where its
  downcount is, so the counts and the cycles they cover agree. Executions
  that leave a block early (an exception, a halted wasm block) are not
  counted and show in `cyclesCovered`.
- **Slow accesses**: served by Dolphin's MMU or interpreter instead of a
  direct RAM access: the emitter's `read_*`/`write_*`, `lfs`/`lfd`/`stfs`
  helpers, memory instructions the helpers hand to the interpreter, the
  cached interpreter's fast instructions outside MEM1, and the memory
  instructions a cached-interpreter block interprets (static, every
  execution). They include those of regions.
- **Regions**: their cycles times their code's static accesses and
  instructions per cycle, computed while counting (at install, or for every
  installed region when counting starts). Added with the region stats on
  only, so region dispatch is main's otherwise; race-perf resets both.
- **Flags** (v1's spares, offsets 160 to 184): block instructions that write
  a CR field, read one, set XER[CA], read it (the analyzer's `crOut`, `crIn`,
  `outputCA`, `wantsCA`), for the lazy-CR lever
  (research/deep-cr-flags.md). Blocks only, like the accesses.

Cost with stats off: none on the block path. The counts ride on a
`CountMemBlock` callback written before each block end only while stats are
on; the reset clears the JIT cache so every block is emitted again with it
(a first version that tested a flag in `EndBlock` cost 2 % on the race). The
slow-path counters sit in the MMU arms and the helpers. Tests:
`tests/mem-access-stats.test.mjs` (the Node core has no CachedInterpreter
instance: block counts are checked in a browser run).

## Installs in the throttle sleep (patch 0107, 2026-10-22)

Installing a region is a synchronous `new WebAssembly.Module` on the CPU
thread: a hit in V8's native module cache, but V8 reads all the wire bytes to
find it, about 1.7 ms per MB measured on the bench (modules up to 5.8 MB:
slices of 9-14 ms past the boot). The estimate is now 1.7 ms/MB (was 0.7).
When the game is speed-capped, CoreTiming's throttle sleeps several ms per
frame: `SleepUntil` first installs ready regions while the next module's
estimate fits before the deadline (1 ms margin), then sleeps the rest. At a
slice boundary, boot window included (with #86 the region cache loads after
the first image, so the boot window is play), every ready module waits for
such a window, 2 s at most from when a slice first found it installable (not
from its post: with #86 every module is posted at once). A scene that never
sleeps still gets it, then in slices of the slice target (not the boot's). Only
a running CachedInterpreter installs in its sleeps. The installability checks
(heap sites, plan hashes) count in the slice or sleep time. Counters:
`DolphinWeb_AotRegionSleepInstalls` [installs, ms x 100, worst lateness past
a sleep's deadline after its installs x 100, slice installs after the wait
ran out], reset with the session's regions, in the region stats reply as
`regionSleep`; sleep installs stay out of `installMaxSliceMs`. The lateness
is the proof that no frame paid: 0 when every sleep kept its deadline.
Patch 0122: with larger modules (continuation fragments) the estimate ran
short, up to 2.2 ms past a deadline. The installability checks are now learned
per byte too and added to the estimate, both rates learn from every module of
64 KB or more (not 256 KB), and in a sleep the time left is read again before
each install, the next module counted ×1.5 plus the 1 ms margin. If p95 > 3 ms remains, the
next lever is a size cap with split modules (coordinated with dispatch: lever
C and #75's chaining are intra-module).

## Continuation fragments (2026-10-23)

A function whose first fragment is capped (64 blocks, or 96 000 bytes of
code: the byte cap of 0115) used to leave its other blocks to the dispatcher
and the block JIT at every pass: in a CPU-bound intro scene 77 % of the CPU
thread's time, 2.2 M region exits per 4 s to PCs of the same function that no
fragment held. `translateWithContinuations` (aot-orchestrator.js) now decodes
the function's direct branches from guest memory and follows its frontier:
the leaders (targets of b/bc without link, bc fall-throughs, inside its
ranges) that a branch in a held block reaches and no fragment holds. Each
starts a continuation fragment of the same module: the jump there is a
direct return_call, `claimEntries` keeps each PC's first owner. A literal
after a block end is in no block, so it is never followed. Each continuation
stays under 96 000 bytes on its own (fewer blocks until it fits, a single
block over it is refused); at most 31 continuations and 2 MB per function,
1 MB per module (it must still fit a throttle sleep), and the translator
yields to the worker inside a function's continuations. The formation (2) is
hashed into the region key, so a cache formed before is translated again.
Measured (Mac, aot=1, seeded, video=null, emulated window 6 guest s): the
intro scene +31.3 % (regionCycleShare 0.55 → 0.90), the race at its cap with
+1.9 % CPU headroom. A block whose first op the translator refuses (dcbz)
stays an exit.

## Byte swaps as rotates (patch 0126, 2026-10-23)

In region code, a 32-bit byte swap (32-bit guest loads and stores) is
`(rotl(x, 8) & 0x00ff00ff) | (rotr(x, 8) & 0xff00ff00)`, the form LLVM
emits: 11 wasm instructions instead of 21 (local.get, constants, shifts,
masks and ors). Blocks keep the old form,
so their bytes and cache keys don't change. Compiler version 17. (Written
as 0108 on the region stack; renumbered after 0111 so the series applies
in order.)

## Branch hints (patch 0131, 2026-10-23)

Region code is bound by the instruction cache on the bench's arm64 host:
with regions the front end stalls 55 % of cycles (29.5 % without), with
1.85× the L1i refills per instruction. The core now marks the `if`s of
region code whose outcome it knows:
- **likely:** the RAM fast path of integer and lmw/stmw accesses and of float loads, lfd/stfd and stfiwx, a dcbz in RAM, and the exact-FP fast path (not stfs: to the gather pipe, its hottest target, it takes the inline else-if arm);
- **unlikely:** a halt after a helper, the gather pipe filling up, XER.SO set at fragment entry, and the downcount running out.

The hints travel as reloc kind 4 (offset of the `if`, 1 when likely) and
patch nothing. The assembler counts a hint that does not land on an `if`
(`hintsDropped`, 0 on every oracle program), and a second hint on the same
`if`. V8 drops the whole section, silently, on any broken rule (offsets
strictly increasing, size 1, nothing left over): the tests read every
oracle module's section with those rules (`tests/helpers/branch-hints.mjs`). The assembler writes them as a `metadata.code.branch_hint`
custom section (wasm branch hinting, on by default in V8) before the code
section. TurboFan then lays the cold arms out of line, away from the hot
path. An engine that doesn't know the section ignores it.

The psq paths are left unhinted: their float fast path depends on the
game's GQR types. The bytes of the bodies are unchanged. Compiler version
23 (rebuilt from the never-measured 0110 of 2026-10-22).

## The fragment's head as a br_table (patch 0133, 2026-10-23)

A fragment used to find its block by a chain at the loop head:
`if (pc == start₀) { body₀ } if (pc == start₁) { body₁ } …`. Reaching block k
took k failed compares, each a taken jump on its own cache line between two
bodies: up to 64 lines of dispatch per fragment, while V8 never turns such a
chain into a switch (research/deep-icache-layout.md §4.1).

Now each body follows the end of its own `block`, the blocks nested in the
order of emission:

```
loop $L  block $D  block $b(N-1) … block $b0
  br_table on rotr(pc − lowest start, 2)   ; a non-start, misaligned or out-of-span pc → $D
end body₀  end body₁ …  end body(N-1)  end($D) return_call dispatch  end($L)
```

- **Head.** One `br_table` (TurboFan emits a jump table: one indirect branch, the table on the data side).
- **Sparse blocks.** When the blocks fill less than a quarter of their span (span > 4 × blocks), the head is a compact `br_if` chain: a sparse table would cost wasm bytes and a big jump table for few blocks.
- **Body tail.** It keeps the new pc in the dispatch-pc local. It branches directly (`br_if $bj`) to a later body that its npc names (a static successor), and goes back to the head otherwise.
- **Unchanged.** The per-block tail (pc, downcount, its exits) and the entries.

Compiler version 25.

## Frame in locals (patch 0135, was 0128, 2026-10-23)

A fragment block used to end with `pc ← npc` through the state, then a
load, subtract, store and reload of downcount: 2 loads and 3 stores per
block. A fragment now keeps pc (56), npc (57) and downcount (58) in locals:
- Its blocks write npc to the local.
- The block tail is `pc = npc ; downcount -= cycles ; br_if (downcount <= 0) $X`.
- pc, npc and downcount are written back before every return and every
  tail call. Running out of downcount branches to one shared exit `$X`
  around the loop, which writes them back once: the first version wrote them
  back in every block's tail and lost 0.9 % of cycles on the race (front
  end). `$X` is only reached by those `br_if`, all hinted unlikely (0131), so
  V8 lays it out of line: it defers a block only when all its predecessors
  are unlikely edges. An exiting block (sc, rfi…), a jump out and the
  dispatch write them back themselves.

Every helper call that takes the state stores downcount before it and
reloads it after: an exception takes the cycles spent, and a memory helper
reaching MMIO reads the time (`CoreTiming::GetTicks` reads downcount) or
schedules an event, which may lower it. `fma` takes no state: nothing
around it. A helper
other than the memory and FPU ones (`system`, the HLE calls) also gets pc
and npc stored before it and npc reloaded after it. A helper that halts
leaves its own pc, npc and downcount in the state, and the fragment
returns 2 without writing them back: memory and FPU helpers never halt
in a region (no DSI without the MMU, under which no region is installed,
0090/0091; MSR.FP is never clear in one, 0121), and the MMU mode is fixed at
boot. The downcount check's branch hint (0131) sits on its `br_if`.
Compiler version 27.

## Guest calls as wasm calls (patch 0142, 2026-10-24)

A guest return (`blr`) used to leave the fragment through the region
dispatcher's binary search, then a `return_call` into the caller's fragment
and its head `br_table`. When the caller sat in another module, it went
through `region_chain` and a `call_indirect` too. None of those jumps is
predicted by the host's return stack. On the race scene returns and computed
branches are 19 % of block transitions and 31 % of their time
(research/deep-return-prediction.md, option R1; the native Dolphin "BLR
optimization").

- **Call.** A block ending in `bl` to a function outside the fragment writes
  its frame back, then makes a wasm `call` (reloc kind 5) to the callee's
  fragment in the module, else to the exit stub, which chains on to the
  callee's region. On return:
  - code 3 with `state.pc` at the call's continuation: the caller goes on
    there (a direct `br` to that block, or its head);
  - any other code, or another pc: passed up. 0 always means "continue at
    `state.pc`", so a return elsewhere (LR rewritten, a `longjmp`) unwinds to
    the dispatcher, as before.
- **Return.** A block ending in a taken `bclr` marks its way to the
  fragment's head (a local). When the head finds no block of the fragment
  for that pc and a call made by a region is pending (depth > 0), the
  fragment writes its frame back and returns 3. A return inside the
  fragment (a self-recursion, whose calls are local jumps) stays there; other
  exits (bctr) go to the dispatcher as before.
- **Depth.** `PowerPCState::region_call_depth` counts these calls; at 64 a
  call is a `return_call` as before (a Chrome worker holds ~960 frames of a
  fragment's locals in Liftoff). `TryRunRegion` sets it to 0 before every
  run: no unwind path can leave it high.
- **Exits, and why no state generation is checked.** 3 comes only from a
  `bclr` block reached with no exit in between. Everything that invalidates
  code or changes the mode (sc, rfi, mtmsr, isync after icbi, a halting
  helper, events and exceptions when downcount runs out) returns 0 or 2, and
  every call passes it up: no caller goes on after its code may have changed.
  `TryRunRegion` already takes any code but 1 as "ran"; the test export maps 3
  to 0.
- **Counters** (`DolphinWeb_RegionCallStats`, in race-perf's region stats as
  `regionCalls`): calls past the cap and returns elsewhere count always, on
  their cold paths; calls, the depth reached and returns passed up to the
  CPU loop (counted by `TryRunRegion`) only while the harness samples. Off, a
  call costs one state load and a hinted branch.

Compiler version 31 (first numbered 0139, compiler version 29).

## Icache flash invalidate re-checks every region (patch 0145, 2026-10-24)

`mtspr HID0` with ICFI flash-invalidates the instruction cache: Dolphin
clears its whole block cache (`JitInterface::ClearSafe`). Regions were left
verified, so a game that rewrote code and only flash-invalidated kept running
stale regions. `ClearSafe` now calls `DolphinWeb_UnverifyRegions`
(`UnverifyAllRegions`, as a state load): each region is hashed against its
plan at its next entry and dropped if its code changed. The `mtspr` is not a
region op, so the region leaves before it and its callers pass that up
(0142). No compiler version: the generated code is the same.

## Hashed region dispatch (2026-10-24)

A host profile of the heavy scene (product path, wgpu) put 10 % of the CPU
thread in the region dispatchers `r<id>_dispatch` and `r<id>_inner`. Each was
a binary search over the module's entries, up to 4,721 of them, so about 12
compares whose branches the host mispredicts.

- **Lookup.** slot = hash(pc) into a table of the next power of two of twice
  the entries. Then one `br_table` (a jump table) goes to that slot's
  compares, at most a few, against the full pc. A pc that is not an entry,
  whatever its slot, still returns 1 from `f` or leaves through the exit
  stub. Up to 4 entries, the dispatcher stays a row of compares.
- **Hash.** It is `(pc >>> 2) & mask`, or `imul(pc >>> 2, M) >>> (32 - bits)`
  with M from `DISPATCH_HASH_MULS`. The first one with the fewest compares in
  its fullest slot, then in all, wins. It depends on the entries alone, so a
  module's bytes depend only on its members.
- **Key.** `dispatch:2;` in the module's cache key (`REGION_DISPATCH`), so a
  module cached with the binary search is assembled again.
- **Cost.** Over the whole disc, the 143 modules grow from 140.25 to 142.13 MB
  (+1.3 %); formation is unchanged. A dispatch costs 16–17 ns instead of
  26–30 ns in V8 at 1,400–2,400 entries (JS call included). In JSC it costs
  13 / 20 / 22 ns instead of 24 / 32 / 50 ns at 1,400 / 2,400 / 4,800 entries,
  from the 5th pass on, so the large `br_table` does not hold back tier-up.
  Only the first pass, before V8 tiers up (Liftoff), is 1.2–1.4× slower.

## Region links (2026-11-12)

A jump or a call from one module to another went through the exit stub: an
imported call into the core (`RegionChainNext`: the chaining cache of 0187,
the mode tests), then a `return_call_indirect` shared by every exit of the
module. A scene of a 3D platformer makes about 9.5 million of those a second
at full speed, against 226 million guest instructions: one every 24. Measured
alone in Node on the built core (`loop: bl leaf`, one function per module), a
call and its return cost 9.4 ns, against 3.4 ns when both are in one module.

The chaining cache now sits in the CPU state (`PowerPCState::region_links`,
32,768 links of 16 bytes), where a module reads it at constant offsets from
its `state` parameter:

- **Link.** `{tag, handle, epoch}` in the slot `(pc >>> 2) & (count - 1)`.
  The tag is `pc | 1`, so a zeroed link is no pc's and the state needs no
  initialiser. It holds while its epoch is `region_link_epoch`.
- **Epoch.** `MoveChainEpoch` (every change of 0187's epoch) zeroes the
  state's copy; `TryRunRegion` and `RegionChainNext` publish the current one
  again, and only while chaining and the cache are on. 0 is never an epoch.
- **Static targets.** The assembler gives each target outside the module a
  stub, `r<id>_to<pc>`: its link's tag, epoch and the mode (MSR.IR and DR
  set, no performance monitor), then `return_call_indirect` to the handle;
  on a miss, the exit stub as before, where the core fills the link. One stub
  per target: its indirect jump has a single target.
- **Computed targets.** `dispatch` relocs go to `r<id>_link`, the same test on
  `state.pc`, then the exit stub. The core answers for any pc a region holds,
  the module's own included, so the module's dispatcher is off this path.
- **What the stubs do not test.** Downcount (a block's tail left through the
  shared exit when it ran out), XER.SO (each fragment tests it at its entry)
  and `RegionGuardsHold` (nothing inside a fragment changes those bits, 0121).
- **Key.** `link:1:<layout>;` in the module's key, only with links. Bit 19 of
  the mask (`?regionlinks=0`, the assembler's alone) turns them off, for A/B
  on one core; they are off without the chaining cache (bit 18).
- **Counters.** `chained`, `noRegion` and `refused` now count the exits that
  asked the core: a link followed is in none of them.

Cost in Node, a call and its return between modules: 9.4 ns → 5.5 ns; a
`bctrl` and its `blr` between modules: 17.2 ns → 9.7 ns. A module grows by
about 45 bytes per target outside it.

In a game (the 3D platformer's hub scene, x64 desktop, capped speed, three
alternated rounds on launches from the cache): CPU
thread load 86.9 % with `?regionlinks=0`, 75.0 % with links, the FP hints
below in both.

## Hints on the FPU ops' own tests (compiler version 38, 2026-11-12)

0131 hinted the FP paths on their first `if`, the MSR test. In a region that
test is the constant 1 (0121), so the hint said nothing, and the `if` that
does decide (zero or normal results, in range, not a NaN) had none: the
helper call of every FPU op stayed in line. A function of 428 instructions
with paired singles came to 122 KB of wasm with 347 such arms. The hints now
sit on the tests themselves: the arithmetic family, `frsp`, `fctiwz`,
`fcmpu`/`fcmpo`, `ps_sum`, `fres`/`ps_res`, `frsqrte`, the sign ops' and the
merges' FPU test, the NaN and denormal arms of the conversions, FPRF's VE|ZE
test, and in the float stores the locked cache (unlikely) and the gather pipe
(likely once RAM and the locked cache are ruled out). `psq`: the first test
(the float type) stays unhinted, as before; the last one, whose other arm is
the helper, is likely.

Same scene and method: CPU thread load 92.7 % on the core before, 86.9 %
with the hints.

## The byte cap of a launch from the cache (2026-11-12)

A launch loads the cached region modules in compile order until 192 MB of
them are retained (`maxBootBytes`); what is past the cap is not loaded, and
that code runs in the block JIT for the whole session. The first launch is
not capped: it installs every module it compiles. A GameCube disc's regions
(143 modules, 142 MB on the race) fit; a Wii disc's do not. A 3D platformer:
389 modules installed at its first launch, 372 at every later one, the 17
left out holding functions called from everywhere (the compiler's register
save and restore runs among them). Measured on its hub scene, harness stats
on: 853,000 exits to code with no region in 20 s at the first launch,
2.93 million at the second; region cycle share 0.983 against 0.963.

`regionBootBytes(navigator.deviceMemory)` (src/aot-orchestrator.js) now
gives 1 GB where the browser reports 8 GB or more, and 192 MB elsewhere
(deviceMemory is Chromium's alone and never above 8, so Safari and Firefox
keep the cap). Link stubs add about 2 % to a module, so they push more
modules over a cap that binds.

## A bctrl is a guest call (compiler version 39, 2026-11-14)

0142 made a `bl` a wasm call. A `bctrl` (a call through a pointer: a virtual
method, a callback) stayed a jump: a `return_call` to the region's dispatch.
Its callee's `blr` then returned 3 to the nearest wasm call further up, the
one that called the `bctrl`'s own function: `state.pc` was not that call's
continuation, so it passed the 3 up, and so did every call under it, down to
the CPU loop, which entered the continuation again from the dispatcher. In a
3D platformer's first area, two thirds of the dispatcher's entries were
returns passed up this way (`region_call_stats[3]`).

A block that ends in an unconditional `bctrl` is now a call block like a
`bl`'s (`FragmentBlock::call_computed`): the same depth count, cap and return
test, with the call going to the region's dispatch of `state.pc` (reloc kind
6, `callDispatch`: `r<id>_link` with links, the internal dispatcher without).
Past the depth cap it is the `return_call` it was. A conditional `bcctrl`
stays a jump.

In Node on the built core, per pass of `loop: bl mid` where `mid` saves LR,
makes a `bctrl` to a leaf and returns: 163.7 ns before (every pass unwinds to
the CPU loop and comes back in through the dispatcher), 14.4 ns now. A
`bctrl` in the loop itself: 12.9 ns before, 7.5 ns now.

## Direct branches (compiler versions 40 to 42, 2026-11-14)

A block that ended in a `bc` wrote npc under the branch's test (`if (taken)
npc = target else npc = next`), and the fragment's tail found the successor
again from that value: `pc = npc`, one `pc == start` compare per later
successor, else the head and its `br_table`. V8 does not thread a phi of two
constants through the compare, so a conditional branch cost its own test, a
materialised pc, the compares and, on the way back of every loop, the head's
indirect jump, the one branch site every block of the fragment shares. And
every block stored the GPRs it had written and the next one loaded them
again: V8 does not forward a store to a load of linear memory, so a value
that crossed a block's end went through memory, some five cycles on whatever
depended on it (a loop counter, a pointer being walked).

With bit 23 of the mask (`DOLPHIN_WEB_ENABLE_REGION_DIRECT_BRANCHES`, on by
default, `?regionbranches=0` turns it off):

- **The block leaves the `bc` to the fragment.** `BuildWasmCachedInterpreterBlock`
  emits the ops before it, stores the dirty GPRs, then leaves the branch's
  test (CTR counted down first when the branch does) in an i32 scratch local.
  A `bc` that links or that tests nothing is emitted as before.
- **The tail branches on the test itself.** Each arm sets the pc it knows,
  leaves through the shared exit when the cycles ran out, and goes straight
  to its successor. A block with one known successor (it runs on into the
  next instruction, or ends in a `b` without link) leaves for it the same
  way, with no pc compared. 0157's rule holds: into a block with FPU ops
  from one without, only with FP on.
- **The GPRs stay in their locals.** At a block's end every GPR it keeps in a
  local is the one in the state: the dirty ones stored, the others never
  written, or loaded again after the helper that wrote them. So a block has
  a second label, `$p`, past its GPR loads: a block that leaves straight for
  it loads only the GPRs the target keeps and it does not, and branches to
  `$p`. The stores stay (any exit finds the state whole); nothing waits on
  them. The head, a call's continuation (the callee wrote the state) and
  0157's guarded branch still come in at `$b`, through the loads.
- **Bodies in address order.** In the order the blocks were found, a block
  that ran on into one found before it went "back", through the head. In
  address order the only branches back are loops'. `entries` still lists the
  fragment's entry first.
- **A loop is a wasm loop.** A block that a later one branches back to heads
  a loop, the blocks from it to the last that goes back to it (a loop that
  starts inside another is made to end inside it):

      end $Ek  <k's GPR loads>  loop $Sk  block .. (its other blocks' labels)
        pc is not k's: <br_table among those blocks>
        <the rest of k>  end $b(k+1) ..  end($Sk)

  The way back to `k` is `br $Sk` with `k`'s GPRs in their locals: one
  compare of the pc, no head. Any other way into the loop (the head, a
  branch from outside into its middle) is by `$Ek` with the pc. A loop of
  one block has no label inside it: it is opened right after its loads and
  takes not even the compare. Downcount is tested on every pass, as before.
- **A loop without calls keeps all its GPRs.** In a loop none of whose
  blocks makes a guest call or calls a helper that may write any GPR, the
  only writes to the state's GPRs are its blocks', each through its local.
  So every GPR any of its blocks uses (`loop_gprs`) is loaded where the loop
  is entered and stays the state's in its local for as long as the loop
  runs, also across the blocks that do not use it: `kept[k]` is what a block
  hands on, and a branch inside the loop loads nothing. Not with the x64
  register shape (0184), whose blocks write straight to the state the GPRs
  they leave out of locals.
- **Labels by name.** `BuildRegionFragment` keeps the stack of open labels
  and a branch finds its depth there, so a tail is the same code wherever
  its block sits.

Debug: bit 0 of the mask (`?disable=1`) makes region code check, wherever a
block is entered past its loads, that each GPR local it is handed is the
state's, and trap when one is not. The oracles run clean with it.

In Node on the built core, bit 23 off and on, ns per pass of a counted loop:
empty 0.90 -> 0.56; with 8 integer ops 1.31 -> 0.93; with 4 `lwz` 3.43 ->
2.86; with an if/else inside (4 blocks) 2.16 -> 1.65; an inner `bdnz` loop of
8 passes 11.0 -> 8.6 for the 8. Calls are unchanged (4.03 and 4.10 for a call
in one module). What a pass of a tight loop still pays: the stores of the
GPRs it wrote, and downcount, one subtraction and one test per block.

## Machine code size (2026-11-14)

A game runs about 3.2 ns per guest instruction in region code, where the
pieces measured alone add up to under 1 ns. The difference is the size of the
code: a scene's profile is flat over some 2,500 functions, and V8 makes 406
bytes of x64 per guest instruction of a region module (3.4 times its wasm
bytes), so the hot code is tens of megabytes: past the second-level cache of
any processor and, on one with 24 MB of third-level cache, past that too.

How it is measured, without running a game (Node prints what V8's optimising
compiler made of each function):

    node --no-liftoff --no-wasm-lazy-compilation --trace-wasm-compilation-times ...

on modules assembled as the product assembles them (100 functions, chaining,
fragment entries, link stubs). `--print-wasm-code` prints the code itself.

What the bytes are, per guest instruction of each kind, with V8's inlining
off (`--no-wasm-inlining`):

| Instruction | x64 bytes |
|---|---|
| `add`, `addi`, `rlwinm` | under 10 |
| `lwz`, `lbz`, `lhz` | 111 |
| `stw` | 152 |
| `lfs` | 491, now 391 |
| `stfs` | 898, now 587 |
| `lfd`, `stfd` | about 395 |
| `fadds` / `fmuls` | 207 / 293 |
| a `cmpwi` and its `bc` (a block's end) | 284 |
| a `bl` and its continuation | 361 |

Two findings:

- **V8's inlining doubles the code**: 406 bytes per guest instruction with it,
  192 without. What it inlines are the link stubs (under its 500 wire byte
  limit) at every call and jump out of a module, and through each the exit
  stub. Whether that pays in a game is not measured yet.
- **The float accesses were three copies each.** `stfs` emitted the
  double-to-single conversion in each of its arms (RAM, the locked cache, the
  gather pipe) and `lfs` the single-to-double one in two. In region code
  (`EmitRegionLfs`, `EmitRegionStfs`, compiler version 45) the conversion is
  emitted once, around the choice of memory.

## MEM2 at its view offset from RAM (compiler version 44, 2026-11-14)

A Wii access chose between MEM1 and MEM2 twice: once in its range test, and
again to move the host address into MEM2 (`EmitMem2Rebase`: a compare, a
select and an add on the way to the load). RAM and MEM2 are now one static
block (`s_static_ram_and_exram` in Memmap.cpp) with MEM2 at 0x10000000 from
RAM, as its addresses are from RAM's: the host address is the RAM base plus
the view offset for both, and the rebase is not emitted (`delta == 0`). The
224 MB in between are never touched: address space of the 1.5 GiB wasm
memory, of which a Wii game's heap leaves 880 MB unused.

## What V8 does with a block's code (compiler version 46, 2026-11-14)

Read in the machine code (`--print-wasm-code`):

- **A load of linear memory is never dropped**, used or not: it may trap. A
  block loaded every GPR it reads or writes; the loads of the ones it only
  writes, or writes first, stayed as instructions with no use (five in a row
  into one register at a block's start). `GprsAssignedFirst` walks the
  block's own code: a GPR local whose first appearance is an assignment
  outside every `block`, `loop` and `if` is assigned on every path before any
  read, so it needs no load. `live_in` is what is left; a block's loads, the
  loads on a way into `$p` and a loop's entry (`needs`) are of those alone.
  An instruction the walk does not know keeps every load.
- **A test turned into 0 or 1 and compared again is selected step by step**:
  `test; setz; movzx; cmp 1; jz` for a `beq`. `EmitSplitBranchTest` leaves
  the compare itself as the test (an `i32.eqz` when BO wants the bit clear),
  and the new CTR of a `bdnz` in a scratch local instead of read back from
  the state.
- **A cold arm stays in line without its hint**: Node (V8 12.4) does not read
  `metadata.code.branch_hint`, so there every helper call sits in the hot
  path; sizes are the same, the layout is the browser's to check.

Debug bit 0 now also checks, at each block's end, that every GPR the block
keeps in a local is the state's.

Sizes after 44, 45 and 46: 189 bytes of x64 per guest instruction without
V8's inlining (192 before), 399 with it (406); a `cmpwi` and its `bc`, 266
(284). In Node, the loop with an if/else inside: 1.65 -> 1.57 ns a pass.

## The cache key's bit that turned direct MEM2 off (compiler version 47, 2026-11-14)

A scene of a Wii game made 2.7 million memory accesses a second through the
slow path (`DolphinWeb_SlowMemoryAccess`, the helper that asks the MMU), most
of them reads at MEM2 addresses: ordinary RAM, which a region reads in line.

The cause was in the key of the cache of translated code. `DolphinWeb_AotKeyParts`
marks in the mask it reports what changes the code beyond the mask itself:
FPRF emulation on bit 31, and whether `f32x4.relaxed_madd` fuses on bit 30.
The product hands that same mask back to `DolphinWeb_AotTranslate`, and bit 30
of a disable mask is `DOLPHIN_WEB_DISABLE_DIRECT_MEM2`. So wherever the
processor fuses (every x64 with FMA under Chrome), every region of every Wii
game was translated with MEM2 through the helper. Block code compiled by the
JIT was not affected (it reads the session's own mask), which is why the bug
showed only as a cost.

The fused-madd marker is now bit 2 (`AOT_KEY_FUSED_MADD`), one no switch uses,
and the translation clears both markers before it reads the mask
(`AOT_KEY_FPRF | AOT_KEY_FUSED_MADD`). `tests/fused-madd.test.mjs` pins the
bit. A marker added to the key later must take a bit no `DOLPHIN_WEB_*`
switch has, and be cleared there too.

Measured in the scene, same machine, alternated with the previous core: 73.0
and 73.9 % of the CPU thread against 75.9 and 77.0 %.

What is left on the slow path there: about 0.9 million integer stores a
second to the gather pipe (0xCC008000), which only `stfs`/`stfd` and the
paired stores write in line.

### Tried and removed: integer stores to the gather pipe in line

The same arm the float stores have (append to the pipe's buffer, call
`fastcheck_gpfifo` when it is full), for `stw`, `sth` and `stb`. The scene
froze right after the state loaded (CPU thread at 7 %, slow accesses at
addresses that are no RAM). Bisected with a mask bit to that arm alone;
flushing at 32 bytes instead of 480, and not counting `fastcheck_gpfifo` as
a call that keeps the GPR locals, changed nothing; the wasm read correct. The
cause was not found and the change is not in the tree. Whoever tries again:
compare against the JIT's own integer pipe store, which runs the same scene.

## Machine code size: what a game says (2026-11-14)

The four variants were alternated on a second machine whose CPU thread is the
limit in that scene (99.9 % busy, speed under 100 %): compiler version 45,
the same without V8's inlining (`--js-flags=--no-wasm-inlining`), the same
without direct branches (`regionbranches=0`) and compiler version 43.

| Variant | Speed, two rounds |
|---|---|
| 45 | 91.9 / 94.1 % |
| 45, no V8 inlining | 93.5 / 92.5 % |
| 45, no direct branches | 91.0 / 92.1 % |
| 43 | 84.1 / 94.7 % |

All within the noise of one another. Halving the machine code (no inlining)
buys nothing there, so the size of the code is not what that scene pays; and
the gains of 40 to 46, clear in Node on single loops and calls, do not show
in a game at this resolution. The measure that moved the game was a count of
work it should not do at all (the slow-path accesses above).

## Where region code spends its time, block by block (2026-11-15)

Debug bit 1 (`?disable=2`): each block of a region writes its start to
`RegionBlockProfile::pc` and counts its run in `runs[(start / 4) mod 2^21]`
(`DolphinWeb_RegionBlockProfile`). `validationBlockProfile` (worker,
harness only) zeroes the counts and samples `pc` from a worker of its own in
a busy loop (`startPcSampler` with `spin`), about 40,000 samples a second
without touching the CPU thread; `stop` returns the samples by block and the
runs of every block. The tool that reads it (`blockprof.mjs`, outside the
tree) gives the time by how a block ends, by what it holds, the costliest
blocks and a least-squares cost per kind of instruction.

The first area of a Wii platformer, compiler version 47, 30 s:

- Region code is 77 % of the CPU thread; 215 million guest instructions a
  second in 46 million block runs (4.65 instructions a run), 3.6 ns per
  instruction, 16.7 ns per block run.
- By how a block ends: a call 40 % of the time (25 % of the instructions),
  a return 30 % (29 %), a conditional branch 18 % (36 %).
- Least squares: 9.1 ns per block run whatever it holds, 14.4 ns more for a
  call; a load or a store 3.7 to 3.9 ns, an integer op nothing measurable.
- Half the calls (4.9 of 10.2 million a second) go to a function that is one
  straight run of at most 24 instructions to its `blr`: a getter, a setter,
  three loads and an add.

So the cost is the way between blocks, above all through a call and its
return, not the instructions.

## A blr under a call returns from where it is; leaves inline (compiler version 48, 2026-11-15)

- **Return.** A `blr` went back to the fragment's head, which looked its
  target up among the fragment's blocks, found none, and left by `$D`,
  whose test saw a return under a wasm call and returned 3. It now returns
  3 itself when the call depth is not 0, unless the fragment holds a `bl` to
  one of its own blocks (its return may be in the fragment).
- **Leaves inline.** A block that ends in a `bl` to a function that is a
  straight block to an unconditional `blr` (at most 24 instructions, no
  `mtlr`, nothing the region does not take) runs the leaf's code itself:
  the leaf's live-in GPRs loaded from the state (the call block's end left
  it whole), its code, then the frame at the continuation, LR being the
  continuation the `bl` wrote. Downcount: the call block's cycles, then the
  whole leaf's (with its `blr`); out of cycles before the leaf, the frame is
  at the leaf's start, as after a real call; after it, at the continuation.
  A leaf with FPU ops makes the calling block an FPU block (0157).
- **The leaf's code is the region's.** The translator lists each leaf
  (relocs 7 and 8: its range and FNV-1a 64); the assembler writes them in
  the custom section `region-leaves`; `DolphinWeb_AotQueueRegion` adds each
  as a member of the region. Its hash is checked at install, a write over it
  checks the region again (dropped if it changed), and an HLE hook at its
  start refuses the region as one at an entry does.
- `DolphinWeb_AotInlineLeavesForTest(0)` turns leaves off for the tests of
  real calls and chains between regions, whose callees are leaves.

In Node: a call to a leaf 8.3 -> 1.65 ns; spread over 500 leaves of their
own, as in a game, 11.4 -> 3.1 ns a call.

In a game, alternated on a second machine whose CPU thread is the limit in
that scene (three rounds and the fills): 48 ran at 99.1, 102.3, 104.3 and
101.9 % with the thread at 98 %, 47 at 96.6, 97.9, 99.3 and 100.1 % with it
at 99.9 %; about 5 % less work per emulated second, in every round. The
machine code of a module grows about 10 % (399 -> 437 bytes of x64 per guest
instruction) with the copies of the leaves.

## Integer stores to the gather pipe in line (compiler version 49, 2026-11-26)

`diag` of a Wii platformer's 3D scene after 48: 2 million integer stores a
second still went through the store helper, nearly all to the gather pipe
(the GX commands and indexed vertices a game writes with `stb`, `sth` and
`stw` to 0xCC008000). The float stores had an arm for the pipe since 0122;
the integer ones called `write`/`write8`/`write16` and, in C++, MMU::Write,
WriteToHardware and GPFifo::Write8/16/32.

`EmitWriteOutsideRam` (region code only) is the else arm of an integer store
outside RAM: an aligned store to the pipe's page appends the value
big-endian at `gather_pipe_ptr`, moves the pointer on, and calls
`fastcheck_gpfifo` once 32 bytes wait, CheckGatherPipe's threshold (the GPU
gets the bytes when the helper gave them; the float arm keeps the JIT's 480).
Anything else calls the helper as before.

The first try (2026-11-14) hung the same scene after the state loaded; its
code was not kept, so the cause is not known. This one was written with a
test first: `integer stores to the gather pipe leave the interpreter's bytes
in it (49)` runs stb, stw, sth, their indexed forms and stwu against the
pipe and compares the bytes with the interpreter's
(`DolphinWeb_AotTestGatherPipe` gives the test CPU's pipe). In the scene the
slow integer stores went from 2 million to 49,000 a second, and the game
runs.

## mftb and the dcbx ops in regions (compiler version 50, 2026-11-26)

After 49 the same scene still left region code for the CPU loop some 40,000
times a second, at instructions the direct tier does not take: a
DCFlushRange loop (`dcbf; addi; bdnz`, 11,600 a second), the time base read
of OSGetTime (`mftb` three times and a compare, 8,000), DCStoreRange's and
DCInvalidateRange's loops. Each exit is the CPU loop, a block of the block
JIT and a chain back into a region.

`RegionTakesSystemOp`: a region holds `mftb`, `dcbst`, `dcbf` and `dcbi`,
emitted as the system helper's call (its frame stores downcount first, so
the time base is the core's clock at that block; the block JIT reads it the
same way). A dcbx heading a flush loop, as TryWriteDcbxLoop finds them
(`DcbxLoopExtra`), passes the loop in the helper's fifth word
(`SYSTEM_DCBX_LOOP`, the cycles of a pass, the counted form's GPR): the helper
runs every pass but the last in one invalidation, as FastDcbxLoop, and the
last pass runs on in the region.

In the scene, exits to the CPU loop went from 40,600 to 27,700 a second:
the `mftb` and `dcbi` ones are gone. DCFlushRange and DCStoreRange end in
`sc`, which leaves anyway, so their exits moved from the loop to the `sc`.

## sc and its handler in place (compiler version 51, 2026-11-26)

DCFlushRange and DCStoreRange end in `sc`, which a Wii or GameCube game uses
as a write barrier: the OS handler at 0xC00 moves HID0 and back, `isync`,
`sync`, `rfi` to the instruction past the `sc`. Each was an exit: the
exception taken in the CPU loop, the handler run by the block JIT in real
mode, the `rfi`, a chain back into a region; 14,000 a second in the scene.

A region now holds `sc`. The system helper takes the exception as
Interpreter::sc does (CheckExceptions with EXCEPTION_SYSCALL), then runs the
handler with the interpreter's own SingleStepInner, at most 16
instructions. Back at the instruction past the `sc`, in the MSR the region
ran in and with nothing pending, it returns 0 and the block goes on there
(`static_next`, npc written after the call). Anything else (a longer
handler, a game's own, a pending exception) returns 1: the region stops with
the state where the interpreter left it, and the CPU loop runs on from
there. Both ways are the interpreter's semantics; nothing assumes what the
handler holds.

The test runs `sc` twice with the OS's handler written at 0xC00 (state,
cycles, one dispatch, nothing interpreted) and with a 21-instruction handler
(the region stops in it, the end state and cycles the same).

Exits to the CPU loop in the scene: 27,700 -> 12,800 a second (40,600 at
48). What is left is OSLoadContext's `mtxer` and `rfi` (thread switches) and
`mtdec`.

What 49 to 51 bought, 51 against 48 alternated: on this machine 0.578 and
0.559 against 0.552, 0.543 and 0.583 of CPU thread per emulated second; on
the second machine a tie in the first area (thread at 99 %) and, in the title
scene (thread at 72-73 %), 72.5 % against 73.4 % busy. Two million helper
calls and 28,000 exits a second were 1-3 % of the thread: the time is in the
region code itself. Telling what in it (cache misses, mispredictions, the
store-to-load chains of the state) needs the processor's counters.

## Tried and reverted: a compare's CR field stored only on the way out (2026-11-26)

The processor's counters (a WPR recording, 1 s of the scene) put the CPU
thread at 1.46 instructions a cycle, 2.0 mispredictions and 7.8 instruction
cache misses per thousand instructions, some 20 machine instructions per
guest instruction, and at least 6.5 MiB of hot code. In a hot loop (a string
search: `lbzu; cmpwi; bne` and `cmplw; bne`), 9 of the ~25 machine
instructions of each block computed and stored a CR field that the next
block overwrote before reading.

Compiler version 52 left out the store of a compare right before the closing
bc when both arms' blocks write the field first with nothing before that may
stop the region, and stored it on the arm's way out when the cycles ran out
(the only point the state can be seen). The tests held (199 stops of a
compare loop, the oracles' budget and exception ends). In Node no loop got
faster, and in the game, 52 against 51 alternated on this machine: 0.748,
0.702, 0.726 against 0.707, 0.732, 0.704. Nothing; reverted. With halving the
machine code (`--no-wasm-inlining`, at most 3 %), the second test that says
the thread's time does not follow the count of machine instructions in hot
code.
