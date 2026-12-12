// Copyright 2026 wasm-dolphin contributors
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Builds and runs tools/vertex-loader-parity.cpp, which checks the columnar vertex loader.

import { existsSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { verifyWasmToolchain } from "./wasm-toolchain.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = resolve(root, "build/vertex-loader-parity");
const dolphin = resolve(root, "vendor/dolphin");

const LOADER_SOURCES = [
  "VertexLoader.cpp",
  "VertexLoaderBase.cpp",
  "VertexLoaderColumnar.cpp",
  "VertexLoader_Color.cpp",
  "VertexLoader_Normal.cpp",
  "VertexLoader_Position.cpp",
  "VertexLoader_TextCoord.cpp"
].map((name) => resolve(dolphin, "Source/Core/VideoCommon", name));

// Same flags as the core build (tools/configure-upstream-wasm.mjs), without LTO.
const COMPILER_ARGS = [
  "-std=c++23",
  "-O3",
  "-fno-exceptions",
  "-fno-strict-aliasing",
  "-DNDEBUG",
  "-D_M_GENERIC=1",
  "-D_ARCH_32=1",
  "-DFMT_HEADER_ONLY",
  `-I${resolve(dolphin, "Source/Core")}`,
  `-I${resolve(dolphin, "Externals/fmt/fmt/include")}`,
  `-I${resolve(dolphin, "Externals/picojson")}`,
  ...LOADER_SOURCES,
  resolve(root, "tools/vertex-loader-parity.cpp"),
  "-sENVIRONMENT=node",
  "-sEXIT_RUNTIME=1",
  "-sALLOW_MEMORY_GROWTH=1"
];

function quoteShellArg(value) {
  return `"${String(value).replaceAll('"', '\\"')}"`;
}

function run(command, args) {
  const isWindowsBatch = process.platform === "win32" && /\.(bat|cmd)$/i.test(command);
  const result = spawnSync(
    isWindowsBatch ? [command, ...args].map(quoteShellArg).join(" ") : command,
    isWindowsBatch ? [] : args,
    { cwd: root, encoding: "utf8", stdio: "inherit", shell: isWindowsBatch, windowsHide: true }
  );
  if (result.error || result.status !== 0) {
    if (result.error) console.error(result.error.message);
    process.exit(result.status || 1);
  }
}

const toolchain = verifyWasmToolchain();
mkdirSync(outputDir, { recursive: true });
const emxx = toolchain.paths.emcc.replace(/emcc(\.bat)?$/i, "em++$1");

// The columnar loader has a SIMD path, used by the core, and a plain C++ one.
for (const [variant, simdFlags] of [["simd", ["-msimd128"]], ["scalar", []]]) {
  // Emscripten outputs CommonJS, but .js files in this package are ES modules.
  const output = resolve(outputDir, `parity-${variant}.cjs`);
  console.log(`Building the vertex loader parity harness (${variant})`);
  run(emxx, [...simdFlags, ...COMPILER_ARGS, "-o", output]);
  if (!existsSync(output)) throw new Error(`The parity build did not produce ${output}`);

  console.log(`Running the vertex loader parity harness (${variant})`);
  run(toolchain.paths.node, [output]);
}
