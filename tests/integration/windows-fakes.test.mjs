/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
// Windows CI does not install Codex. Companion integration here uses the
// checked-in claude.exe shim, which runs the fake Claude stub with node.exe.
// A shebang `claude` or a `.cmd` shim is not a valid target for the current
// spawn calls.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { isProcessAlive } from "../../scripts/lib/process.mjs";
import { createChildEnv } from "../support/child-env.mjs";

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const COMPANION = path.join(PROJECT_ROOT, "scripts", "claude-companion.mjs");
const SHIM = path.join(PROJECT_ROOT, "tests", "support", "windows-claude-shim.exe");
const STUB = path.join(PROJECT_ROOT, "tests", "support", "windows-claude-stub.mjs");

function outputOf(result) {
  return `status=${result.status} error=${result.error?.message ?? ""}\nstdout:\n${result.stdout ?? ""}\nstderr:\n${result.stderr ?? ""}`;
}

function runCompanion(args, env) {
  return spawnSync(process.execPath, [COMPANION, ...args], {
    cwd: PROJECT_ROOT,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
}

function runJson(args, env) {
  const result = runCompanion(args, env);
  assert.equal(result.status, 0, outputOf(result));
  return JSON.parse(result.stdout);
}

function installFake(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  fs.copyFileSync(SHIM, path.join(binDir, "claude.exe"));
  fs.copyFileSync(STUB, path.join(binDir, "claude-stub.mjs"));
  fs.writeFileSync(path.join(binDir, "node-path.txt"), process.execPath, "utf8");
}

function makeEnv(binDir, home) {
  return createChildEnv({
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, ".codex"),
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
  });
}

async function waitFor(env, workspaceDir, jobId, predicate) {
  const deadline = Date.now() + 20_000;
  let last = null;
  while (Date.now() < deadline) {
    last = runJson(["result", "--cwd", workspaceDir, "--json", jobId], env);
    if (predicate(last)) return last;
    await delay(50);
  }
  assert.fail(`timed out for ${jobId}: ${JSON.stringify(last)}`);
}

// The worker writes the terminal record and then exits. Until it is gone,
// Windows refuses to delete the workspace, because that is the worker's cwd.
async function waitForWorkerExit(active) {
  const { ownerPid } = active.storedJob;
  assert.ok(ownerPid > 0, `no worker pid in ${JSON.stringify(active)}`);
  const deadline = Date.now() + 20_000;
  while (isProcessAlive(ownerPid)) {
    assert.ok(Date.now() < deadline, `worker ${ownerPid} did not exit`);
    await delay(50);
  }
}

describe("windows companion fakes", { skip: process.platform === "win32" ? false : "Windows claude.exe shim only" }, () => {
  it("completes a background task through the claude.exe shim", async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cc-win-fake-"));
    const home = path.join(scratch, "home");
    const binDir = path.join(scratch, "bin");
    const workspaceDir = path.join(scratch, "work");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    installFake(binDir);
    const env = makeEnv(binDir, home);

    try {
      const launch = runJson(
        ["task", "--cwd", workspaceDir, "--background", "--json", "ping delay=2000"],
        env
      );
      assert.match(launch.jobId, /^task-/);
      const active = await waitFor(
        env,
        workspaceDir,
        launch.jobId,
        (payload) => payload.state === "active"
      );
      const done = await waitFor(
        env,
        workspaceDir,
        launch.jobId,
        (payload) => payload.state === "terminal"
      );
      assert.equal(done.job.status, "completed");
      assert.match(done.storedJob.result.rawOutput, /completed:ping delay=2000/);
      await waitForWorkerExit(active);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("cancels a background task through the claude.exe shim", async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cc-win-fake-"));
    const home = path.join(scratch, "home");
    const binDir = path.join(scratch, "bin");
    const workspaceDir = path.join(scratch, "work");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    installFake(binDir);
    const env = makeEnv(binDir, home);

    try {
      const launch = runJson(
        ["task", "--cwd", workspaceDir, "--background", "--json", "hold delay=8000"],
        env
      );
      const active = await waitFor(
        env,
        workspaceDir,
        launch.jobId,
        (payload) => payload.state === "active"
      );
      const cancel = runJson(["cancel", "--cwd", workspaceDir, "--json", launch.jobId], env);
      assert.equal(cancel.status, "cancelled");
      const done = await waitFor(
        env,
        workspaceDir,
        launch.jobId,
        (payload) => payload.state === "terminal"
      );
      assert.equal(done.job.status, "cancelled");
      await waitForWorkerExit(active);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
