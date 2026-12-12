// Copyright 2026 wasm-dolphin contributors
// SPDX-License-Identifier: GPL-2.0-or-later
//
// The worker sends a number, so the names must follow the order of Dolphin's VertexLoaderType.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { sourceContractTest } from "./helpers/source-contract.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const WORKER_NAMES = /dolphinVertexLoader: Math\.max\(0, \[([^\]]+)\]\.indexOf\(vertexLoader\)\),/;

test("vertexloader goes URL → host → adapter → worker → Module → base config", async () => {
  const host = await read("../src/core-host.js");
  assert.match(host, /this\.vertexLoader = new URLSearchParams\(window\.location\.search\)\.get\("vertexloader"\) \?\? "";/);
  assert.match(host, /\n {12}vertexLoader: this\.vertexLoader,\r?\n/);
  const adapter = await read("../src/upstream-worker-adapter.js");
  assert.match(adapter, /this\.vertexLoader = String\(vertexLoader \|\| ""\);/);
  assert.match(adapter, /\n {6}vertexLoader: this\.vertexLoader,\r?\n/);
  const worker = await read("../src/upstream-discio-worker.js");
  assert.match(worker, /\n {8}vertexLoader: payload\.vertexLoader,\r?\n/);
  assert.match(worker, WORKER_NAMES);
  const core = await read("../core/upstream/dolphin_web_core.cpp");
  assert.match(core, /Module\['dolphinVertexLoader'\]/);
  assert.match(core, /Config::SetBase\(Config::GFX_VERTEX_LOADER_TYPE, static_cast<VertexLoaderType>\(vertex_loader\)\);/);
});

test("the adapter carries vertexLoader, empty by default", async () => {
  const { UpstreamWorkerAdapter } = await import("../src/upstream-worker-adapter.js");
  assert.equal(new UpstreamWorkerAdapter({}).vertexLoader, "");
  assert.equal(new UpstreamWorkerAdapter({ vertexLoader: "compare" }).vertexLoader, "compare");
});

sourceContractTest("the worker's loader names follow Dolphin's VertexLoaderType", async () => {
  const names = (await read("../src/upstream-discio-worker.js")).match(WORKER_NAMES)[1];
  const config = await read("../vendor/dolphin/Source/Core/VideoCommon/VideoConfig.h");
  const enumerators = config.match(/enum class VertexLoaderType : int\s*\{([^}]+)\}/)[1];
  assert.deepEqual(
    names.split(",").map((name) => name.trim().replaceAll('"', "")),
    enumerators.split(",").map((name) => name.trim().toLowerCase()).filter(Boolean)
  );
});
