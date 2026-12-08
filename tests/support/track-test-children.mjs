/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
// Preloaded by the test scripts. Records every async child and fails the file
// if one is still alive after that file's own after() hooks. spawnSync is
// excluded: it cannot outlive the call.
import { ChildProcess, execFileSync } from "node:child_process";
import process from "node:process";
import { after } from "node:test";

const pids = new Set();
const originalSpawn = ChildProcess.prototype.spawn;

ChildProcess.prototype.spawn = function spawnAndRecord(options) {
  const result = originalSpawn.call(this, options);
  if (typeof this.pid === "number" && this.pid > 0) {
    pids.add(this.pid);
  }
  return result;
};

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function describePid(pid) {
  if (process.platform === "win32") {
    return String(pid);
  }
  try {
    const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    }).trim();
    return command ? `${pid} ${command}` : String(pid);
  } catch {
    return String(pid);
  }
}

after(() => {
  const alive = [...pids].filter(isAlive);
  if (alive.length === 0) {
    return;
  }
  const file = process.argv.find((arg) => arg.endsWith(".test.mjs")) ?? "unknown test";
  throw new Error(
    `test left processes running (${file}): ${alive.map(describePid).join("; ")}`
  );
});
