/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createChildEnv } from "./support/child-env.mjs";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");
const PRELOAD = path.join(PROJECT_ROOT, "tests/support/track-test-children.mjs");

function runFixture(source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-plugin-orphan-"));
  const file = path.join(dir, "fixture.test.mjs");
  fs.writeFileSync(file, source);
  try {
    return spawnSync(
      process.execPath,
      ["--import", PRELOAD, "--test", file],
      { encoding: "utf8", env: createChildEnv() }
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function killReported(result) {
  const text = `${result.stdout}\n${result.stderr}`;
  const match = text.match(/test left processes running \([^)]*\): (.+)/);
  if (!match) {
    return;
  }
  for (const part of match[1].split(";")) {
    const parsed = Number(part.trim().split(/\s+/)[0]);
    if (!parsed) continue;
    try {
      process.kill(parsed, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

describe("tracked test children", () => {
  it("fails the file when a spawned process is still alive", () => {
    const result = runFixture(`
      import { spawn } from "node:child_process";
      import { it } from "node:test";
      it("leaks", () => {
        spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
          detached: true,
          stdio: "ignore",
        }).unref();
      });
    `);
    try {
      assert.notEqual(result.status, 0, result.stderr);
      assert.match(`${result.stdout}\n${result.stderr}`, /test left processes running \([^)]*\): \d+/);
    } finally {
      killReported(result);
    }
  });

  it("passes when the test reaps the child", () => {
    const result = runFixture(`
      import { spawn } from "node:child_process";
      import { it } from "node:test";
      it("reaps", async () => {
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
          stdio: "ignore",
        });
        child.kill("SIGKILL");
        await new Promise((resolve) => child.once("exit", resolve));
      });
    `);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  });
});
