// Copyright 2026 wasm-dolphin contributors
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Emscripten zeroes .bss and mmap'd memory, which brings the whole range into RAM.
const patch = await readFile(new URL("../patches/dolphin-wasm/snapshot/0230-memory-out-of-ram-until-used.patch", import.meta.url), "utf8");
const sliceOf = (file) => {
  const start = patch.indexOf(`diff --git a/${file} `);
  assert.ok(start >= 0, file);
  const next = patch.indexOf("\ndiff --git ", start + 1);
  return patch.slice(start, next < 0 ? undefined : next);
};

test("the RAM, MEM2, L1 and fake VMEM views are one block past the break, not in .bss", () => {
  const memmap = sliceOf("Source/Core/Core/HW/Memmap.cpp");
  assert.match(memmap, /^-alignas\(65536\) u8 s_static_ram_and_exram\[/m);
  assert.match(memmap, /^-alignas\(65536\) u8 s_static_fake_vmem\[/m);
  assert.match(memmap, /^\+u8\* const s_static_views = static_cast<u8\*>\(Common::AllocatePastBreak\(STATIC_VIEWS_SIZE\)\);/m,
    "taken while the constructors run, before any thread");
  assert.match(memmap, /^\+  if \(!s_static_views\)\n\+    return nullptr;/m, "no block: MemArena views, as for a RAM size override");
  assert.match(memmap, /^\+    return s_static_views \+ STATIC_EXRAM_OFFSET;/m, "MEM2 still 256 MiB past RAM");
});

test("GameCube ARAM is taken past the break on the first GameCube boot, not kept in .bss for every game", () => {
  const dsp = sliceOf("Source/Core/Core/HW/DSP.cpp");
  assert.match(dsp, /^-    alignas\(65536\) static u8 s_static_aram\[ARAM_SIZE\];/m);
  assert.match(dsp, /^\+    static u8\* const s_static_aram = static_cast<u8\*>\(Common::AllocatePastBreak\(ARAM_SIZE\)\);/m);
  assert.match(dsp, /^\+    if \(!s_static_aram\)\n\+      PanicAlertFmt\(/m);
});

test("the CPU vertex and index buffers are not zeroed", () => {
  const header = sliceOf("Source/Core/VideoCommon/VertexManagerBase.h");
  assert.match(header, /^-  std::vector<u8> m_cpu_vertex_buffer;\n-  std::vector<u16> m_cpu_index_buffer;/m);
  assert.match(header, /^\+  Common::UniqueBuffer<u8> m_cpu_vertex_buffer;\n\+  Common::UniqueBuffer<u16> m_cpu_index_buffer;/m,
    "WebGPU stages every draw in it and a frame writes about 1 MiB of the 16");
});

test("memory past the break is aligned without reading the break first", () => {
  const util = sliceOf("Source/Core/Common/MemoryUtil.cpp");
  assert.match(util, /^\+  void\* const block = sbrk\(static_cast<intptr_t>\(size \+ alignment\)\);/m,
    "another thread's malloc may move the break between sbrk(0) and the call");
  assert.doesNotMatch(util, /^\+[^/]*sbrk\(0\)/m);
});

test("the code space comes from past the break, is reused by the next boot, and is poisoned only where written", () => {
  const util = sliceOf("Source/Core/Common/MemoryUtil.cpp");
  assert.match(util, /^\+  if \(void\* const block = TakeExecutableBlock\(size\)\)\n\+    return block;/m);
  assert.match(util, /^\+  if \(GiveBackExecutableBlock\(ptr\)\)\n\+    return true;/m, "never munmap'd: it was not mmap'd");
  assert.match(util, /^\+    if \(s_executable_block_taken \|\| size > s_executable_block_size\)\n\+      return nullptr;/m, "a second space at once, or a larger one, falls back to mmap");

  // A non-executable CodeBlock allocates with AllocateMemoryPages, a zeroed mmap.
  const header = sliceOf("Source/Core/Core/PowerPC/CachedInterpreter/CachedInterpreterEmitter.h");
  assert.match(header, /^\+#ifdef __EMSCRIPTEN__\n(?:\+\/\/.*\n)+\+inline constexpr bool CACHED_INTERPRETER_CODE_EXECUTABLE = true;/m);
  assert.match(header, /^\+    : public Common::CodeBlock<CachedInterpreterEmitter, CACHED_INTERPRETER_CODE_EXECUTABLE>/m);

  const emitter = sliceOf("Source/Core/Core/PowerPC/CachedInterpreter/CachedInterpreterEmitter.cpp");
  assert.match(emitter, /^\+  m_written_end = std::max\(m_written_end, m_code\);/m);
  assert.match(emitter, /^\+  u8\* const end = std::clamp\(m_written_end, region, region \+ region_size\);/m);
  assert.match(emitter, /^\+CachedInterpreterCodeBlock::~CachedInterpreterCodeBlock\(\)\n\+\{\n\+  if \(region\)\n\+    PoisonMemory\(\);/m,
    "handed back poisoned, so the next boot never runs this core's code");
});
