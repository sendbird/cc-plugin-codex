/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";

import {
  runCommand,
  runCommandChecked,
  binaryAvailable,
  terminateProcessTree,
  formatCommandFailure,
  isProcessAlive,
  validateProcessIdentity,
  getProcessIdentity,
} from "../scripts/lib/process.mjs";

// node may not be on PATH in this test environment; find it once
const NODE_BIN = process.execPath;

// ---------------------------------------------------------------------------
// runCommand
// ---------------------------------------------------------------------------

describe("runCommand", () => {
  it("runs a simple command and captures stdout", () => {
    const result = runCommand(NODE_BIN, [
      "-e",
      "process.stdout.write('hello')",
    ]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), "hello");
    assert.equal(result.signal, null);
    assert.equal(result.error, null);
  });

  it("captures stderr", () => {
    const result = runCommand(NODE_BIN, ["-e", "process.stderr.write('oops')"]);
    assert.equal(result.stderr, "oops");
  });

  it("reports non-zero exit code", () => {
    const result = runCommand(NODE_BIN, ["-e", "process.exit(42)"]);
    assert.equal(result.status, 42);
  });

  it("reports ENOENT for missing command", () => {
    const result = runCommand("definitely-not-a-real-command-xyz");
    assert.ok(result.error);
    assert.equal(result.error.code, "ENOENT");
  });

  it("preserves command and args in result", () => {
    const args = ["-e", "", "a", "b"];
    const result = runCommand(NODE_BIN, args);
    assert.equal(result.command, NODE_BIN);
    assert.deepEqual(result.args, args);
  });

  it("accepts input via options.input", () => {
    const result = runCommand(
      NODE_BIN,
      ["-e", "process.stdin.pipe(process.stdout)"],
      { input: "stdin data" },
    );
    assert.equal(result.stdout, "stdin data");
  });

  it("does not route commands through a shell", () => {
    let capturedOptions = null;
    const result = runCommand("echo", ["hello"], {
      spawnSyncImpl: (_command, _args, options) => {
        capturedOptions = options;
        return {
          status: 0,
          signal: null,
          stdout: "hello\n",
          stderr: "",
          error: null,
        };
      },
    });

    assert.equal(result.status, 0);
    assert.equal(capturedOptions?.shell, false);
  });

  it("passes maxBuffer through to spawnSync", () => {
    let capturedOptions = null;
    const result = runCommand("echo", ["hello"], {
      maxBuffer: 1234,
      spawnSyncImpl: (_command, _args, options) => {
        capturedOptions = options;
        return {
          status: 0,
          signal: null,
          stdout: "hello\n",
          stderr: "",
          error: null,
        };
      },
    });

    assert.equal(result.status, 0);
    assert.equal(capturedOptions?.maxBuffer, 1234);
  });
});

// ---------------------------------------------------------------------------
// runCommandChecked
// ---------------------------------------------------------------------------

describe("runCommandChecked", () => {
  it("returns result for successful command", () => {
    const result = runCommandChecked(NODE_BIN, [
      "-e",
      "process.stdout.write('ok')",
    ]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), "ok");
  });

  it("throws on non-zero exit code", () => {
    assert.throws(
      () => runCommandChecked(NODE_BIN, ["-e", "process.exit(1)"]),
      (err) => err instanceof Error && err.message.includes("exit=1")
    );
  });

  it("throws the actual Error for ENOENT", () => {
    assert.throws(
      () => runCommandChecked("no-such-binary-xyz"),
      (err) => err.code === "ENOENT"
    );
  });
});

// ---------------------------------------------------------------------------
// binaryAvailable
// ---------------------------------------------------------------------------

describe("binaryAvailable", () => {
  it("returns available:true for known binary (node)", () => {
    const result = binaryAvailable(NODE_BIN, ["--version"]);
    assert.equal(result.available, true);
    assert.ok(result.detail.startsWith("v"));
  });

  it("returns available:false for missing binary", () => {
    const result = binaryAvailable("not-real-binary-xyz");
    assert.equal(result.available, false);
    assert.equal(result.detail, "not found");
  });

  it("returns available:false when command exits non-zero", () => {
    const result = binaryAvailable(NODE_BIN, ["-e", "process.exit(1)"]);
    assert.equal(result.available, false);
  });
});

// ---------------------------------------------------------------------------
// formatCommandFailure
// ---------------------------------------------------------------------------

describe("formatCommandFailure", () => {
  it("formats command with exit code", () => {
    const msg = formatCommandFailure({
      command: "git",
      args: ["push"],
      status: 128,
      signal: null,
      stdout: "",
      stderr: "fatal: not a repo",
    });
    assert.ok(msg.includes("git push"));
    assert.ok(msg.includes("exit=128"));
    assert.ok(msg.includes("fatal: not a repo"));
  });

  it("formats command with signal", () => {
    const msg = formatCommandFailure({
      command: "sleep",
      args: ["100"],
      status: null,
      signal: "SIGKILL",
      stdout: "",
      stderr: "",
    });
    assert.ok(msg.includes("signal=SIGKILL"));
  });

  it("falls back to stdout when stderr is empty", () => {
    const msg = formatCommandFailure({
      command: "test",
      args: [],
      status: 1,
      signal: null,
      stdout: "some output",
      stderr: "",
    });
    assert.ok(msg.includes("some output"));
  });
});

// ---------------------------------------------------------------------------
// terminateProcessTree
// ---------------------------------------------------------------------------

describe("terminateProcessTree", () => {
  it("returns attempted:false for non-finite PID", () => {
    assert.deepEqual(terminateProcessTree(NaN), {
      attempted: false,
      delivered: false,
      method: null,
    });
    assert.deepEqual(terminateProcessTree(Infinity), {
      attempted: false,
      delivered: false,
      method: null,
    });
  });

  describe("unix path", () => {
    it("sends SIGTERM to process group on success", () => {
      let killedPid = null;
      let killedSignal = null;
      const result = terminateProcessTree(12345, {
        platform: "linux",
        killImpl: (pid, sig) => {
          killedPid = pid;
          killedSignal = sig;
        },
      });
      assert.equal(result.attempted, true);
      assert.equal(result.delivered, true);
      assert.equal(result.method, "process-group");
      assert.equal(killedPid, -12345); // negative = process group
      assert.equal(killedSignal, "SIGTERM");
    });

    it("falls back to direct kill on EPERM for group", () => {
      let directPid = null;
      const result = terminateProcessTree(12345, {
        platform: "linux",
        killImpl: (pid, sig) => {
          if (pid < 0) {
            const err = new Error("EPERM");
            err.code = "EPERM";
            throw err;
          }
          directPid = pid;
        },
      });
      assert.equal(result.delivered, true);
      assert.equal(result.method, "process");
      assert.equal(directPid, 12345);
    });

    it("returns delivered:false when process group ESRCH", () => {
      const result = terminateProcessTree(12345, {
        platform: "linux",
        killImpl: () => {
          const err = new Error("ESRCH");
          err.code = "ESRCH";
          throw err;
        },
      });
      assert.equal(result.attempted, true);
      assert.equal(result.delivered, false);
    });
  });

  describe("win32 path", () => {
    it("uses taskkill on windows", () => {
      let capturedArgs = null;
      const result = terminateProcessTree(12345, {
        platform: "win32",
        runCommandImpl: (cmd, args) => {
          capturedArgs = args;
          return { error: null, status: 0, stdout: "", stderr: "" };
        },
      });
      assert.equal(result.delivered, true);
      assert.equal(result.method, "taskkill");
      assert.deepEqual(capturedArgs, ["/PID", "12345", "/T", "/F"]);
    });

    it("falls back to kill when taskkill ENOENT", () => {
      let killCalled = false;
      const result = terminateProcessTree(12345, {
        platform: "win32",
        runCommandImpl: () => ({
          error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
          status: null,
          stdout: "",
          stderr: "",
        }),
        killImpl: (pid) => {
          killCalled = true;
        },
      });
      assert.equal(killCalled, true);
      assert.equal(result.delivered, true);
      assert.equal(result.method, "kill");
    });

    it("treats taskkill exit 128 as not found when the process is gone", () => {
      const result = terminateProcessTree(99999, {
        platform: "win32",
        runCommandImpl: () => ({
          error: null,
          status: 128,
          stdout: "",
          stderr: "오류: 프로세스를 찾을 수 없습니다.",
        }),
        killImpl: () => {
          const error = new Error("ESRCH");
          error.code = "ESRCH";
          throw error;
        },
      });
      assert.equal(result.attempted, true);
      assert.equal(result.delivered, false);
      assert.equal(result.method, "taskkill");
    });

    it("does not treat taskkill exit 128 as not found when the process is still alive", () => {
      assert.throws(() =>
        terminateProcessTree(12345, {
          platform: "win32",
          runCommandImpl: () => ({
            error: null,
            status: 128,
            stdout: "",
            stderr: "ERROR: The process \"12345\" not found.",
          }),
          killImpl: () => {},
        })
      );
    });

    it("does not trust an English not-found message when taskkill exits 1", () => {
      assert.throws(() =>
        terminateProcessTree(12345, {
          platform: "win32",
          runCommandImpl: () => ({
            error: null,
            status: 1,
            stdout: "",
            stderr: "ERROR: The process \"12345\" not found.",
          }),
          killImpl: () => {
            const error = new Error("ESRCH");
            error.code = "ESRCH";
            throw error;
          },
        })
      );
    });
  });
});

// ---------------------------------------------------------------------------
// isProcessAlive
// ---------------------------------------------------------------------------

describe("isProcessAlive", () => {
  it("returns true for current process", () => {
    assert.equal(isProcessAlive(process.pid), true);
  });

  it("returns false for non-existent PID", () => {
    // PID 99999999 is extremely unlikely to exist
    assert.equal(isProcessAlive(99999999), false);
  });

  it("treats EPERM as alive when the sandbox denies the probe", () => {
    const permissionError = Object.assign(new Error("operation not permitted"), {
      code: "EPERM",
    });

    assert.equal(
      isProcessAlive(12345, {
        killImpl: () => {
          throw permissionError;
        },
      }),
      true,
    );
  });

  it("treats ESRCH as dead when the process does not exist", () => {
    const missingError = Object.assign(new Error("no such process"), {
      code: "ESRCH",
    });

    assert.equal(
      isProcessAlive(12345, {
        killImpl: () => {
          throw missingError;
        },
      }),
      false,
    );
  });

  it("treats an unreaped zombie as dead", { skip: process.platform === "win32" }, async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      detached: true,
      stdio: "ignore",
    });
    const pid = child.pid;
    try {
      process.kill(pid, "SIGKILL");
      const deadline = Date.now() + 2000;
      let dead = false;
      while (Date.now() < deadline) {
        if (!isProcessAlive(pid)) {
          dead = true;
          break;
        }
      }
      assert.equal(dead, true);
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch {}
      // The assertion needs the zombie. Reap it before the file ends.
      await new Promise((resolve) => {
        if (child.exitCode != null || child.signalCode != null) {
          resolve();
          return;
        }
        child.once("exit", resolve);
      });
    }
  });
});

// ---------------------------------------------------------------------------
// getProcessIdentity / validateProcessIdentity
// ---------------------------------------------------------------------------

describe("getProcessIdentity", () => {
  it("uses the process start time as the Windows identity", () => {
    let invocation = null;
    const identity = getProcessIdentity(12345, {
      platform: "win32",
      runCommandImpl: (command, args) => {
        invocation = { command, args };
        return { status: 0, stdout: "638935200000000000\r\n", error: null };
      },
    });

    assert.equal(identity, "638935200000000000");
    assert.equal(invocation?.command, "powershell.exe");
    assert.deepEqual(invocation?.args.slice(0, 4), [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
    ]);
    const command = invocation?.args[4];
    assert.match(command, /GetProcessById\(12345\)/);
    assert.match(command, /NativeErrorCode -eq 5/);
    assert.match(command, /exit 5/);
    assert.match(command, /ArgumentException/);
    assert.match(command, /exit 2/);
  });

  it("maps the Windows access-denied exit status to EACCES", () => {
    assert.throws(
      () =>
        getProcessIdentity(12345, {
          platform: "win32",
          runCommandImpl: () => ({
            command: "powershell.exe",
            args: ["-Command", "identity"],
            status: 5,
            stdout: "",
            stderr: "액세스가 거부되었습니다",
            error: null,
          }),
        }),
      (error) => error?.code === "EACCES",
    );
  });

  it("keeps a missing Windows process a failed probe", () => {
    assert.throws(
      () =>
        getProcessIdentity(12345, {
          platform: "win32",
          runCommandImpl: () => ({
            command: "powershell.exe",
            args: ["-Command", "identity"],
            status: 2,
            stdout: "",
            stderr: "",
            error: null,
          }),
        }),
      (error) => error?.code !== "EACCES" && error?.code !== "EPERM",
    );
  });

  it("rejects an invalid Windows pid before invoking PowerShell", () => {
    assert.throws(
      () =>
        getProcessIdentity("12345; Write-Output unsafe", {
          platform: "win32",
          runCommandImpl: () => {
            throw new Error("PowerShell should not run");
          },
        }),
      TypeError,
    );
  });

  it("returns a non-empty string for the current process", () => {
    const identity = getProcessIdentity(process.pid);
    assert.ok(typeof identity === "string");
    assert.ok(identity.length > 0);
  });

  it("returns same identity on repeated calls", () => {
    const id1 = getProcessIdentity(process.pid);
    const id2 = getProcessIdentity(process.pid);
    assert.equal(id1, id2);
  });
});

describe("validateProcessIdentity", () => {
  it("returns true when identity matches", () => {
    const identity = getProcessIdentity(process.pid);
    assert.equal(validateProcessIdentity(process.pid, identity), true);
  });

  it("returns false for mismatched identity", () => {
    assert.equal(validateProcessIdentity(process.pid, "bogus-identity"), false);
  });

  it("returns false for non-existent PID", () => {
    assert.equal(validateProcessIdentity(99999999, "any"), false);
  });

  it("falls back to the liveness probe when the identity probe is denied", () => {
    const deniedIdentity = () => {
      throw Object.assign(new Error("spawnSync ps EPERM"), { code: "EPERM" });
    };

    assert.equal(
      validateProcessIdentity(12345, "recorded-identity", {
        identityImpl: deniedIdentity,
        killImpl: () => {
          throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
        },
      }),
      true,
    );

    assert.equal(
      validateProcessIdentity(12345, "recorded-identity", {
        identityImpl: deniedIdentity,
        killImpl: () => {
          throw Object.assign(new Error("no such process"), { code: "ESRCH" });
        },
      }),
      false,
    );
  });

  // #105: a shell wrapper (CC_PLUGIN_CODEX_CLAUDE_BIN) that execs Claude keeps
  // its PID and start time, but on macOS `comm` changed, so the live job was
  // judged dead and auto-reaped.
  it("still validates a process after it execs another program", { skip: process.platform === "win32" }, async () => {
    const script = `printf pre; read -r go; exec "${NODE_BIN}" -e 'process.stdout.write("ready"); setTimeout(() => {}, 10000)'`;
    const child = spawn("/bin/sh", ["-c", script], { stdio: ["pipe", "pipe", "ignore"] });
    try {
      const [pre] = await once(child.stdout, "data");
      assert.equal(String(pre), "pre");
      const beforeExec = getProcessIdentity(child.pid);
      child.stdin.end("go\n");
      const [ready] = await once(child.stdout, "data");
      assert.equal(String(ready), "ready");
      assert.equal(isProcessAlive(child.pid), true);
      assert.equal(validateProcessIdentity(child.pid, beforeExec), true);
    } finally {
      child.kill("SIGTERM");
      if (child.exitCode == null && child.signalCode == null) {
        await new Promise((resolve) => child.once("exit", resolve));
      }
    }
  });

  it("rejects a recorded identity with a different start time", () => {
    assert.equal(
      validateProcessIdentity(12345, "Mon Oct 26 09:04:16 2026", {
        identityImpl: () => "Mon Oct 26 09:04:17 2026",
      }),
      false,
    );
  });

  it("matches an identity recorded with comm (v1.5.0 and earlier) on its start time", () => {
    const identityImpl = () => "Mon Oct 26 09:04:16 2026";
    assert.equal(validateProcessIdentity(12345, "Mon Oct 26 09:04:16 2026     /bin/zsh", { identityImpl }), true);
    assert.equal(validateProcessIdentity(12345, "Mon Oct 26 09:04:15 2026     /bin/zsh", { identityImpl }), false);
    assert.equal(validateProcessIdentity(12345, "Mon Oct 26 09:04:16 20260", { identityImpl }), false);
    assert.equal(validateProcessIdentity(12345, "  anything", { identityImpl: () => "" }), false);
    // ctime pads a single-digit day (`Mon Dec  7`), so this must not match Dec 17.
    const paddedDay = () => "Mon Dec  7 12:17:13 2026";
    assert.equal(validateProcessIdentity(12345, "Mon Dec  7 12:17:13 2026     /bin/zsh", { identityImpl: paddedDay }), true);
    assert.equal(validateProcessIdentity(12345, "Mon Dec 17 12:17:13 2026     /bin/zsh", { identityImpl: paddedDay }), false);
  });

  it("keeps a failed identity probe that is not a denial classified as dead", () => {
    assert.equal(
      validateProcessIdentity(12345, "recorded-identity", {
        identityImpl: () => {
          throw new Error("ps: exit=1");
        },
        killImpl: () => true,
      }),
      false,
    );
  });
});
