/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  SESSION_ID_ENV,
  MAX_JOB_LOG_BYTES,
  nowIso,
  appendLogLine,
  appendLogBlock,
  createJobLogFile,
  createWorkerLogStdio,
  createJobRecord,
  runTrackedJob,
} from "../scripts/lib/tracked-jobs.mjs";
import { clearCurrentSession, ensureStateDir, listJobs, readJobFile, resolveJobFile, resolveJobLogFile, setCurrentSession, writeJobFile } from "../scripts/lib/state.mjs";
import { getProcessIdentity, isProcessAlive } from "../scripts/lib/process.mjs";

const PROJECT_CWD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createTempGitRepo() {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "tracked-jobs-session-"));
  const init = spawnSync("git", ["init", "--initial-branch=main"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  assert.equal(init.status, 0, init.stderr);
  return repoDir;
}

// ---------------------------------------------------------------------------
// SESSION_ID_ENV
// ---------------------------------------------------------------------------

describe("SESSION_ID_ENV", () => {
  it("is the expected environment variable name", () => {
    assert.equal(SESSION_ID_ENV, "CLAUDE_COMPANION_SESSION_ID");
  });
});

// ---------------------------------------------------------------------------
// nowIso (re-exported)
// ---------------------------------------------------------------------------

describe("nowIso (tracked-jobs re-export)", () => {
  it("returns a valid ISO timestamp", () => {
    const ts = nowIso();
    assert.ok(typeof ts === "string");
    const parsed = Date.parse(ts);
    assert.ok(Number.isFinite(parsed));
    assert.ok(Math.abs(Date.now() - parsed) < 5000);
  });
});

// ---------------------------------------------------------------------------
// appendLogLine
// ---------------------------------------------------------------------------

describe("appendLogLine", () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "log-test-"));
  });

  afterEach(() => {
    for (const f of fs.readdirSync(tmpDir)) {
      fs.unlinkSync(path.join(tmpDir, f));
    }
  });

  it("appends timestamped line to file", () => {
    const logFile = path.join(tmpDir, "test.log");
    fs.writeFileSync(logFile, "", "utf8");
    appendLogLine(logFile, "hello");
    const content = fs.readFileSync(logFile, "utf8");
    assert.match(content, /\[.+\] hello\n/);
  });

  it("appends multiple lines", () => {
    const logFile = path.join(tmpDir, "multi.log");
    fs.writeFileSync(logFile, "", "utf8");
    appendLogLine(logFile, "line 1");
    appendLogLine(logFile, "line 2");
    const lines = fs.readFileSync(logFile, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
  });

  it("skips null/empty messages", () => {
    const logFile = path.join(tmpDir, "skip.log");
    fs.writeFileSync(logFile, "", "utf8");
    appendLogLine(logFile, null);
    appendLogLine(logFile, "");
    appendLogLine(logFile, "  ");
    const content = fs.readFileSync(logFile, "utf8");
    assert.equal(content, "");
  });

  it("is a no-op when logFile is null", () => {
    // Should not throw
    appendLogLine(null, "hello");
  });

  it("trims oversized logs to the configured byte cap", () => {
    const logFile = path.join(tmpDir, "bounded.log");
    fs.writeFileSync(logFile, "", "utf8");

    appendLogLine(logFile, "header");
    appendLogLine(logFile, "x".repeat(MAX_JOB_LOG_BYTES));

    const content = fs.readFileSync(logFile, "utf8");
    assert.ok(Buffer.byteLength(content, "utf8") <= MAX_JOB_LOG_BYTES);
    assert.ok(content.includes("truncated"), "expected truncation marker");
    assert.ok(content.endsWith("\n"));
  });
});

// ---------------------------------------------------------------------------
// appendLogBlock
// ---------------------------------------------------------------------------

describe("appendLogBlock", () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "block-test-"));
  });

  afterEach(() => {
    for (const f of fs.readdirSync(tmpDir)) {
      fs.unlinkSync(path.join(tmpDir, f));
    }
  });

  it("appends a titled block", () => {
    const logFile = path.join(tmpDir, "block.log");
    fs.writeFileSync(logFile, "", "utf8");
    appendLogBlock(logFile, "Summary", "some body text");
    const content = fs.readFileSync(logFile, "utf8");
    assert.ok(content.includes("Summary"));
    assert.ok(content.includes("some body text"));
  });

  it("skips when body is null", () => {
    const logFile = path.join(tmpDir, "nobody.log");
    fs.writeFileSync(logFile, "", "utf8");
    appendLogBlock(logFile, "Title", null);
    assert.equal(fs.readFileSync(logFile, "utf8"), "");
  });

  it("skips when logFile is null", () => {
    appendLogBlock(null, "Title", "body"); // no-op
  });

  it("retains the newest block content when the file exceeds the byte cap", () => {
    const logFile = path.join(tmpDir, "bounded-block.log");
    fs.writeFileSync(logFile, "", "utf8");

    appendLogBlock(logFile, "Old", "a".repeat(MAX_JOB_LOG_BYTES));
    appendLogBlock(logFile, "New", "latest-body");

    const content = fs.readFileSync(logFile, "utf8");
    assert.ok(Buffer.byteLength(content, "utf8") <= MAX_JOB_LOG_BYTES);
    assert.ok(content.includes("latest-body"));
  });
});

// ---------------------------------------------------------------------------
// createJobLogFile
// ---------------------------------------------------------------------------

describe("createJobLogFile", () => {
  it("creates an empty log file and writes a title line", () => {
    const logFile = createJobLogFile(PROJECT_CWD, "test-log-job", "code review");
    assert.ok(fs.existsSync(logFile));
    const content = fs.readFileSync(logFile, "utf8");
    assert.ok(content.includes("Starting code review."));
    // Cleanup
    fs.unlinkSync(logFile);
  });

  it("creates log file without title", () => {
    const logFile = createJobLogFile(PROJECT_CWD, "test-no-title", null);
    assert.ok(fs.existsSync(logFile));
    const content = fs.readFileSync(logFile, "utf8");
    assert.equal(content, "");
    fs.unlinkSync(logFile);
  });
});

describe("createWorkerLogStdio", () => {
  it("redirects worker stdout and stderr to the job log", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-log-"));
    const logFile = path.join(dir, "worker.log");
    fs.writeFileSync(logFile, "", "utf8");

    const workerLog = createWorkerLogStdio(logFile);
    try {
      const result = spawnSync(
        process.execPath,
        ["-e", "console.log('worker out'); console.error('worker err')"],
        { stdio: workerLog.stdio }
      );
      assert.equal(result.status, 0);
    } finally {
      workerLog.close();
    }

    const content = fs.readFileSync(logFile, "utf8");
    assert.match(content, /worker out/);
    assert.match(content, /worker err/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// createJobRecord
// ---------------------------------------------------------------------------

describe("createJobRecord", () => {
  afterEach(() => {
    clearCurrentSession(PROJECT_CWD);
  });

  it("adds createdAt timestamp", () => {
    const record = createJobRecord({ id: "j1", kind: "review" });
    assert.ok(record.createdAt);
    assert.ok(Date.parse(record.createdAt) > 0);
  });

  it("preserves base fields", () => {
    const record = createJobRecord({ id: "j1", kind: "review", title: "My Review" });
    assert.equal(record.id, "j1");
    assert.equal(record.kind, "review");
    assert.equal(record.title, "My Review");
  });

  it("picks up sessionId from env", () => {
    const record = createJobRecord({ id: "j1" }, {
      env: { [SESSION_ID_ENV]: "sess-abc" },
    });
    assert.equal(record.sessionId, "sess-abc");
  });

  it("omits sessionId when env var is not set", () => {
    const record = createJobRecord({ id: "j1" }, { env: {} });
    assert.equal(record.sessionId, undefined);
  });

  it("falls back to the current session marker when env is unset", () => {
    const repoDir = createTempGitRepo();
    try {
      setCurrentSession(repoDir, "fallback-session");
      const record = createJobRecord({ id: "j1" }, { env: {}, cwd: repoDir });
      assert.equal(record.sessionId, "fallback-session");
    } finally {
      clearCurrentSession(repoDir);
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("supports custom sessionIdEnv", () => {
    const record = createJobRecord({ id: "j1" }, {
      env: { CUSTOM_SESSION: "custom-123" },
      sessionIdEnv: "CUSTOM_SESSION",
    });
    assert.equal(record.sessionId, "custom-123");
  });

  it("prefers an explicit sessionId override over env and marker fallbacks", () => {
    const repoDir = createTempGitRepo();
    try {
      setCurrentSession(repoDir, "marker-session");
      const record = createJobRecord(
        { id: "j1" },
        {
          env: { [SESSION_ID_ENV]: "env-session" },
          cwd: repoDir,
          sessionId: "owner-session",
        }
      );
      assert.equal(record.sessionId, "owner-session");
    } finally {
      clearCurrentSession(repoDir);
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// runTrackedJob
// ---------------------------------------------------------------------------

describe("runTrackedJob", () => {
  it("does not overwrite a concurrent cancelling transition when onSpawn races with cancel", async () => {
    const repoDir = createTempGitRepo();
    const job = {
      id: "tracked-race-job",
      workspaceRoot: repoDir,
      status: "queued",
      title: "race",
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    writeJobFile(repoDir, job.id, job);

    await runTrackedJob(
      job,
      async (onSpawn) => {
        const beforeSpawn = readJobFile(repoDir, job.id);
        writeJobFile(repoDir, job.id, {
          ...beforeSpawn,
          status: "cancelling",
          updatedAt: nowIso(),
        });
        onSpawn({ pid: 999999, pidIdentity: "fake-ident" });
        return {
          exitStatus: 1,
          threadId: null,
          turnId: null,
          payload: {},
          rendered: "failed",
          summary: "failed",
        };
      },
      {}
    ).catch(() => {});

    const finalJob = readJobFile(repoDir, job.id);
    assert.equal(finalJob.status, "cancelling");
    assert.equal(finalJob.pid, null);
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it("does not run a cancelled or cancelling job", async () => {
    const repoDir = createTempGitRepo();
    try {
      for (const status of ["cancelled", "cancelling"]) {
        const id = `tracked-${status}`;
        writeJobFile(repoDir, id, {
          id,
          workspaceRoot: repoDir,
          status,
          errorMessage: "Cancelled by user.",
          pid: null,
          createdAt: nowIso(),
        });
        let ran = false;
        await runTrackedJob(
          { id, workspaceRoot: repoDir, status: "queued" },
          async () => {
            ran = true;
            return {
              exitStatus: 0,
              payload: {},
              rendered: "resurrected",
              summary: "resurrected",
            };
          }
        );
        assert.equal(ran, false);
        const stored = readJobFile(repoDir, id);
        assert.equal(stored.status, status);
        assert.equal(stored.errorMessage, "Cancelled by user.");
      }
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("keeps a completed result while the owner is still finalizing", async () => {
    const repoDir = createTempGitRepo();
    const job = {
      id: "tracked-owner-alive",
      workspaceRoot: repoDir,
      status: "queued",
      title: "review",
      createdAt: nowIso(),
    };
    writeJobFile(repoDir, job.id, job);
    try {
      const execution = await runTrackedJob(job, async (onSpawn) => {
        onSpawn({ pid: 99999999, pidIdentity: "dead-claude" });
        const jobFile = resolveJobFile(repoDir, job.id);
        const stored = JSON.parse(fs.readFileSync(jobFile, "utf8"));
        const stale = new Date(Date.now() - 5000).toISOString();
        fs.writeFileSync(
          jobFile,
          JSON.stringify({
            ...stored,
            createdAt: stale,
            startedAt: stale,
            updatedAt: stale,
          })
        );
        listJobs(repoDir);
        return {
          exitStatus: 0,
          threadId: "sess",
          turnId: null,
          payload: { ok: true },
          rendered: "kept",
          summary: "kept",
        };
      });
      assert.equal(execution.exitStatus, 0);
      const finalJob = readJobFile(repoDir, job.id);
      assert.equal(finalJob.status, "completed");
      assert.equal(finalJob.rendered, "kept");
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

function spawnSleeper() {
  return spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    detached: true,
    stdio: "ignore",
  });
}

function stopProcess(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

describe("cancel uses the locked kill target", () => {
  const companion = path.join(PROJECT_CWD, "scripts", "claude-companion.mjs");

  it("kills the owner when claude has not spawned", async () => {
    const repoDir = createTempGitRepo();
    const child = spawnSleeper();
    const id = "cancel-owner-only";
    try {
      const ownerPidIdentity = getProcessIdentity(child.pid);
      writeJobFile(repoDir, id, {
        id,
        workspaceRoot: repoDir,
        status: "queued",
        pid: null,
        pidIdentity: null,
        ownerPid: child.pid,
        ownerPidIdentity,
        createdAt: nowIso(),
      });
      const result = spawnSync(
        process.execPath,
        [companion, "cancel", "--cwd", repoDir, "--json", id],
        { encoding: "utf8", env: process.env }
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).status, "cancelled");
      assert.equal(isProcessAlive(child.pid), false);
    } finally {
      stopProcess(child.pid);
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("kills a legacy pid when the job has no ownerPid", async () => {
    const repoDir = createTempGitRepo();
    const child = spawnSleeper();
    const id = "cancel-legacy-pid";
    try {
      writeJobFile(repoDir, id, {
        id,
        workspaceRoot: repoDir,
        status: "running",
        pid: child.pid,
        pidIdentity: getProcessIdentity(child.pid),
        createdAt: nowIso(),
      });
      const result = spawnSync(
        process.execPath,
        [companion, "cancel", "--cwd", repoDir, "--json", id],
        { encoding: "utf8", env: process.env }
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).status, "cancelled");
      assert.equal(isProcessAlive(child.pid), false);
    } finally {
      stopProcess(child.pid);
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("reports the locked status when cancel loses the race", async () => {
    const repoDir = createTempGitRepo();
    const id = "cancel-stale-status";
    const marker = path.join(repoDir, "read-marker");
    const preload = path.join(repoDir, "delay-first-job-read.mjs");
    writeJobFile(repoDir, id, {
      id,
      workspaceRoot: repoDir,
      status: "running",
      pid: null,
      createdAt: nowIso(),
    });
    fs.writeFileSync(
      preload,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        "const delayMs = Number(process.env.CANCEL_READ_DELAY_MS || 0);",
        "const marker = process.env.CANCEL_READ_MARKER;",
        "const orig = fs.readFileSync;",
        "let reads = 0;",
        "fs.readFileSync = function (filePath, ...rest) {",
        "  const data = orig.call(fs, filePath, ...rest);",
        "  if (",
        "    delayMs > 0 &&",
        "    typeof filePath === \"string\" &&",
        "    filePath.includes(`${path.sep}jobs${path.sep}`) &&",
        "    filePath.endsWith(\".json\")",
        "  ) {",
        "    reads += 1;",
        "    if (reads === 1 && marker) {",
        "      fs.writeFileSync(marker, \"1\");",
        "      const end = Date.now() + delayMs;",
        "      while (Date.now() < end) {}",
        "    }",
        "  }",
        "  return data;",
        "};",
        "",
      ].join("\n")
    );
    let stdout = "";
    let stderr = "";
    const child = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(preload).href,
        companion,
        "cancel",
        "--cwd",
        repoDir,
        "--json",
        id,
      ],
      {
        env: {
          ...process.env,
          CANCEL_READ_DELAY_MS: "400",
          CANCEL_READ_MARKER: marker,
        },
      }
    );
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const exitPromise = new Promise((resolve) => child.on("close", resolve));
    try {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(marker)) {
        if (Date.now() > deadline) {
          throw new Error(`cancel did not read the job: ${stderr}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      writeJobFile(repoDir, id, {
        id,
        workspaceRoot: repoDir,
        status: "completed",
        pid: null,
        createdAt: nowIso(),
      });
      assert.equal(await exitPromise, 0, stderr);
      assert.equal(JSON.parse(stdout).status, "completed");
    } finally {
      child.kill();
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
