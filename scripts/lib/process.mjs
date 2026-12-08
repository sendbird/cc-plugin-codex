/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import process from "node:process";

export function runCommand(command, args = [], options = {}) {
  const spawnSyncImpl = options.spawnSyncImpl ?? spawnSync;
  const result = spawnSyncImpl(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer,
    stdio: options.stdio ?? "pipe",
    shell: false
  });

  return {
    command,
    args,
    status: result.status ?? 0,
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

export function runCommandChecked(command, args = [], options = {}) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result;
}

export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  const result = runCommand(command, versionArgs, options);
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return { available: false, detail: "not found" };
  }
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

// Wine taskkill.c sets 128 with STRING_SEARCH_FAILED when the process is
// missing. Chromium's process_utils.py uses the same code
// (TASKKILL_PROCESS_NOT_FOUND_ERR). Microsoft's taskkill page does not
// document it. Exit 128 is also reported for a failed /PID /T /F while the
// process is still alive, so 128 means "not found" only when the pid is gone.
// Localized taskkill text is not consulted.
const TASKKILL_NOT_FOUND_STATUS = 128;

export function terminateProcessTree(pid, options = {}) {
  if (!Number.isFinite(pid)) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);

  if (platform === "win32") {
    const result = runCommandImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      cwd: options.cwd,
      env: options.env
    });

    if (!result.error && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    if (
      !result.error &&
      result.status === TASKKILL_NOT_FOUND_STATUS &&
      !isProcessAlive(pid, { killImpl })
    ) {
      return { attempted: true, delivered: false, method: "taskkill", result };
    }

    if (result.error?.code === "ENOENT") {
      try {
        killImpl(pid);
        return { attempted: true, delivered: true, method: "kill" };
      } catch (error) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "kill" };
        }
        throw error;
      }
    }

    if (result.error) {
      throw result.error;
    }

    throw new Error(formatCommandFailure(result));
  }

  try {
    killImpl(-pid, "SIGTERM");
    return { attempted: true, delivered: true, method: "process-group" };
  } catch (error) {
    if (error?.code !== "ESRCH") {
      try {
        killImpl(pid, "SIGTERM");
        return { attempted: true, delivered: true, method: "process" };
      } catch (innerError) {
        if (innerError?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "process" };
        }
        throw innerError;
      }
    }

    return { attempted: true, delivered: false, method: "process-group" };
  }
}

export function formatCommandFailure(result) {
  const parts = [`${result.command} ${result.args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  if (stderr) {
    parts.push(stderr);
  } else if (stdout) {
    parts.push(stdout);
  }
  return parts.join(": ");
}

/**
 * Get stable process identity for PID reuse detection.
 * Returns a string that is immutable for the process lifetime: the process
 * start time, which a reused PID cannot share. On macOS this is `lstart` alone;
 * `comm` is left out because a legitimate `exec` (a shell wrapper launching
 * Claude) changes it while the process lives on.
 */
// PowerShell wraps a .NET throw, so the message is localized and a typed
// catch can miss the inner Win32Exception. Exit 5 is ERROR_ACCESS_DENIED.
// Exit 2 is GetProcessById's ArgumentException (the process is gone).
const WINDOWS_IDENTITY_DENIED_STATUS = 5;

function windowsIdentityCommand(pid) {
  return `
try {
  $p = [System.Diagnostics.Process]::GetProcessById(${pid})
  [Console]::Out.Write($p.StartTime.ToUniversalTime().Ticks)
} catch {
  $ex = $_.Exception
  $denied = $false
  $missing = $false
  while ($null -ne $ex) {
    if ($ex -is [System.ComponentModel.Win32Exception] -and $ex.NativeErrorCode -eq 5) { $denied = $true }
    if ($ex -is [System.ArgumentException]) { $missing = $true }
    $ex = $ex.InnerException
  }
  if ($denied) { exit ${WINDOWS_IDENTITY_DENIED_STATUS} }
  if ($missing) { exit 2 }
  throw
}`.trim();
}

export function getProcessIdentity(pid, options = {}) {
  const platform = options.platform ?? process.platform;

  if (platform === "win32") {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      throw new TypeError("PID must be a positive safe integer.");
    }
    const runCommandImpl = options.runCommandImpl ?? runCommand;
    // Process start time is stable for the lifetime of a Windows PID.
    const result = runCommandImpl("powershell.exe", [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      windowsIdentityCommand(pid),
    ]);
    if (result.error) throw result.error;
    if (result.status === WINDOWS_IDENTITY_DENIED_STATUS) {
      throw Object.assign(new Error(formatCommandFailure(result)), { code: "EACCES" });
    }
    if (result.status !== 0) {
      throw new Error(formatCommandFailure(result));
    }
    return result.stdout.trim();
  }

  if (platform === "darwin") {
    const row = runCommandChecked("ps", ["-o", "lstart=", "-p", String(pid)]);
    return row.stdout.trim();
  }

  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const closeParen = stat.lastIndexOf(")");
  const fields = stat.slice(closeParen + 2).split(" ");
  return fields[19]; // starttime field
}

/**
 * Whether a probed identity matches a recorded one. Up to v1.5.0 the macOS
 * identity was `lstart` followed by `comm`; a job recorded then is matched on its
 * start time, so updating the plugin does not reap a job that is still running.
 */
function identityMatches(actual, expected) {
  if (actual === expected) return true;
  return typeof expected === "string"
    && actual.length > 0
    && expected.startsWith(actual)
    && /^\s+\S/.test(expected.slice(actual.length));
}

export function validateProcessIdentity(pid, expectedIdentity, options = {}) {
  const identityImpl = options.identityImpl ?? getProcessIdentity;
  try {
    return identityMatches(identityImpl(pid), expectedIdentity);
  } catch (error) {
    // A denied probe (sandboxed `ps`, unreadable /proc entry) means the identity
    // cannot be established, not that the process is gone. Fall back to the
    // zero-signal liveness probe, which still reports ESRCH for a dead PID.
    // PID-reuse detection is only given up when identity is unknowable at all.
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      return isProcessAlive(pid, options);
    }
    return false;
  }
}

export function isProcessAlive(pid, options = {}) {
  const killImpl = options.killImpl ?? process.kill.bind(process);
  try {
    killImpl(pid, 0);
  } catch (error) {
    return error?.code === "EPERM";
  }
  // kill(pid, 0) succeeds for a zombie until its parent reaps it. Cancel runs
  // in another process, so that parent can stay blocked and the zombie must
  // count as dead. An injected killImpl still reaches this stat: a missing
  // pid is not a zombie.
  return !isZombieProcess(pid, options);
}

function isZombieProcess(pid, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return false;
  if (platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen < 0) return false;
      return stat.slice(closeParen + 2).trimStart().startsWith("Z");
    } catch {
      return false;
    }
  }
  const result = runCommand("ps", ["-o", "stat=", "-p", String(pid)], options);
  if (result.error || result.status !== 0) return false;
  return result.stdout.trim().startsWith("Z");
}

// kill(-pgid, 0) has already succeeded. On Linux that is also true for an
// unreaped zombie leader, and cancel is not the parent that would reap it.
// A group that ps lists as zombies only is dead. No ps row means trust the
// probe: the leader may already be reaped while a child is still in the
// group, and a mocked probe has no real ps row.
export function succeededGroupProbeIsLive(pgid, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") return true;
  const result = runCommand("ps", ["-axo", "pid=,pgid=,stat="], options);
  if (result.error || result.status !== 0) return true;
  const group = Number(pgid);
  let sawGroup = false;
  for (const line of result.stdout.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3 || Number(parts[1]) !== group) continue;
    sawGroup = true;
    if (!parts[2].startsWith("Z")) return true;
  }
  return !sawGroup;
}
