/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
// Companion commands that do not ask for escalation, run under the macOS
// workspace-write seatbelt. Cancel is included once on purpose: the sandbox
// must refuse the signal, then the same command outside the sandbox must
// finish the job.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createChildEnv } from "../support/child-env.mjs";
import { resolveExpectedPluginDataRoot } from "../../scripts/lib/codex-paths.mjs";
import { getProcessIdentity } from "../../scripts/lib/process.mjs";
import { readJobFile, writeJobFile } from "../../scripts/lib/state.mjs";

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const COMPANION = path.join(PROJECT_ROOT, "scripts", "claude-companion.mjs");
const SANDBOX_CONFIG = 'sandbox_mode="workspace-write"';

function isInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function restoreEnv(key, previous) {
  if (previous === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = previous;
  }
}

function outputOf(result) {
  return [
    `status=${result.status} signal=${result.signal ?? ""} error=${result.error?.message ?? ""}`,
    `stdout:\n${result.stdout ?? ""}`,
    `stderr:\n${result.stderr ?? ""}`,
  ].join("\n");
}

function runCompanion(cwd, env, args, sandboxed) {
  const command = sandboxed ? "codex" : process.execPath;
  const commandArgs = sandboxed
    ? ["sandbox", "-c", SANDBOX_CONFIG, "--", process.execPath, COMPANION, ...args]
    : [COMPANION, ...args];
  return spawnSync(command, commandArgs, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
}

function assertExitZero(result, label) {
  assert.equal(result.error ?? null, null, `${label}\n${outputOf(result)}`);
  assert.equal(result.status, 0, `${label}\n${outputOf(result)}`);
}

async function assertReaped(pid) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal(error?.code, "ESRCH");
      return;
    }
    await delay(50);
  }
  assert.fail(`sleeper ${pid} was still alive after the unsandboxed cancel`);
}

describe("macOS workspace-write seatbelt", () => {
  it(
    "runs unescalated companion commands, then finalizes cancel outside the sandbox",
    {
      skip: process.platform === "darwin"
        ? false
        : "macOS seatbelt only",
      timeout: 120_000,
    },
    async () => {
      const scratch = fs.mkdtempSync(path.join(os.homedir(), "cc-sandbox-"));
      const home = path.join(scratch, "home");
      const workdir = path.join(scratch, "work");
      const codexHome = path.join(workdir, "codex-home");
      const emptyGitconfig = path.join(workdir, "empty.gitconfig");
      const previousCodexHome = process.env.CODEX_HOME;
      const previousGitConfig = process.env.GIT_CONFIG_GLOBAL;
      let sleeper = null;

      try {
        fs.mkdirSync(home, { recursive: true });
        fs.mkdirSync(codexHome, { recursive: true });
        fs.writeFileSync(emptyGitconfig, "");
        process.env.CODEX_HOME = codexHome;
        process.env.GIT_CONFIG_GLOBAL = emptyGitconfig;

        const dataRoot = resolveExpectedPluginDataRoot();
        assert.equal(path.basename(path.dirname(dataRoot)), "data");
        assert.equal(codexHome.split(path.sep).includes(".codex"), false);
        assert.equal(isInside(workdir, home), false);
        assert.equal(isInside("/tmp", home), false);
        assert.equal(isInside("/private/tmp", home), false);
        if (process.env.TMPDIR) {
          assert.equal(isInside(process.env.TMPDIR, home), false);
        }
        assert.equal(isInside(os.tmpdir(), home), false);
        assert.equal(isInside(workdir, dataRoot), true);

        fs.writeFileSync(
          path.join(codexHome, "config.toml"),
          [
            'sandbox_mode = "workspace-write"',
            "",
            "[sandbox_workspace_write]",
            `writable_roots = [${JSON.stringify(dataRoot)}]`,
            "",
          ].join("\n")
        );

        const env = createChildEnv({
          HOME: home,
          CODEX_HOME: codexHome,
          GIT_CONFIG_GLOBAL: emptyGitconfig,
        });
        const init = spawnSync("git", ["init", "-q"], {
          cwd: workdir,
          env,
          encoding: "utf8",
        });
        assert.equal(init.status, 0, init.stderr || init.error?.message);

        sleeper = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
        sleeper.unref();
        const pid = sleeper.pid;
        assert.equal(typeof pid, "number");
        writeJobFile(workdir, "job-done", {
          id: "job-done",
          status: "completed",
          title: "done",
          summary: "finished cleanly",
          createdAt: new Date().toISOString(),
        });
        writeJobFile(workdir, "job-run", {
          id: "job-run",
          status: "running",
          title: "running",
          pid,
          pidIdentity: getProcessIdentity(pid),
          pgid: pid,
          createdAt: new Date().toISOString(),
        });

        const status = runCompanion(workdir, env, ["status"], true);
        assertExitZero(status, "status");
        assert.match(status.stdout, /job-run/);

        const result = runCompanion(workdir, env, ["result", "job-done"], true);
        assertExitZero(result, "result");
        assert.match(result.stdout, /job-done/);
        assert.match(result.stdout, /completed/);

        const resume = runCompanion(workdir, env, ["task-resume-candidate", "--json"], true);
        assertExitZero(resume, "task-resume-candidate");
        assert.equal(JSON.parse(resume.stdout).available, false);

        for (const kind of ["review", "task"]) {
          const routing = runCompanion(
            workdir,
            env,
            ["background-routing-context", "--kind", kind, "--json"],
            true
          );
          assertExitZero(routing, `background-routing-context ${kind}`);
          const payload = JSON.parse(routing.stdout);
          assert.equal(typeof payload.jobId, "string");
          assert.ok(payload.jobId.length > 0);
        }

        const setup = runCompanion(workdir, env, ["setup", "--json"], true);
        assertExitZero(setup, "setup");
        assert.equal(typeof JSON.parse(setup.stdout), "object");

        const blocked = runCompanion(workdir, env, ["cancel", "job-run"], true);
        assertExitZero(blocked, "sandboxed cancel");
        assert.match(blocked.stdout, /Cancel failed for job-run\./);
        assert.match(
          blocked.stdout,
          /rerun `\$cc:cancel` with escalated permissions\./
        );
        assert.equal(readJobFile(workdir, "job-run").status, "cancel_failed");

        const retried = runCompanion(workdir, env, ["cancel", "job-run"], false);
        assertExitZero(retried, "unsandboxed cancel");
        assert.match(retried.stdout, /Cancelled job-run\./);
        assert.doesNotMatch(retried.stdout, /Cancel failed/);
        assert.equal(readJobFile(workdir, "job-run").status, "cancelled");
        await assertReaped(pid);
      } finally {
        if (sleeper?.pid) {
          try {
            process.kill(sleeper.pid, "SIGKILL");
          } catch {
            // Already reaped.
          }
        }
        restoreEnv("CODEX_HOME", previousCodexHome);
        restoreEnv("GIT_CONFIG_GLOBAL", previousGitConfig);
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }
  );
});
