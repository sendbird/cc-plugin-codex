/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * State management — adapted for Codex plugin.
 * Key changes from original:
 * - Plugin-owned state under the cc plugin data namespace
 * - Legacy claude-code namespace migration
 * - Workspace-hash isolation
 * - Config/job separation in filesystem
 * - CAS for job status transitions
 * - Workspace-scoped stop-review gate config
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  LEGACY_PLUGIN_DATA_NAMESPACES,
  resolvePluginDataRoot,
  resolvePluginStateRoot,
  canonicalPath,
  resolvePluginsDataRoot,
  samePath,
} from "./codex-paths.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";
import { isProcessAlive, validateProcessIdentity, getProcessIdentity } from "./process.mjs";

const STATE_VERSION = 1;
let ensuredPluginDataRoot = null;
const CONFIG_FILE_NAME = "config.json";
const JOBS_DIR_NAME = "jobs";
const CURRENT_SESSION_FILE_NAME = "current-session.json";
const CURRENT_SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CURRENT_SESSION_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const STOP_REVIEW_LAST_FILE_NAME = "stop-review-last.json";
const STOP_REVIEW_HISTORY_FILE_NAME = "stop-review-history.jsonl";
const TURN_BASELINE_FILE_PREFIX = "turn-baseline";
const MAX_TERMINAL_JOBS_PER_SESSION = 100;
export const MAX_STOP_REVIEW_HISTORY_ENTRIES = 200;
const REAP_GRACE_MS = 2_000;
// A queued job with no owner is still between spawn and the identity lookup.
// 30s is past that window, and short of leaving rescue blocked. A known dead
// owner keeps using REAP_GRACE_MS.
const QUEUED_OWNERLESS_REAP_MS = 30_000;
const TERMINAL_JOB_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "cancel_failed",
  "unknown",
]);
// An empty lock is the window between create and write. Do not steal it.
const LOCK_WRITE_GRACE_MS = 2_000;
const RESERVED_JOB_FILE_MAX_AGE_MS = 60 * 60 * 1000;
export const JOB_RESERVATION_SUFFIX = ".reserve";
export const ACTIVE_JOB_STATUSES = new Set(["queued", "running", "cancelling"]);
const NO_SESSION_RETENTION_BUCKET = "__no-session__";

export function nowIso() {
  return new Date().toISOString();
}

function defaultConfig() {
  return {
    version: STATE_VERSION,
    stopReviewGate: false,
  };
}

function movePath(sourcePath, destinationPath) {
  try {
    fs.renameSync(sourcePath, destinationPath);
  } catch (error) {
    if (error?.code !== "EXDEV") {
      throw error;
    }
    fs.cpSync(sourcePath, destinationPath, {
      recursive: true,
      force: true,
      errorOnExist: false,
    });
    fs.rmSync(sourcePath, { recursive: true, force: true });
  }
}

function removeIfEmpty(dirPath) {
  try {
    if (fs.readdirSync(dirPath).length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {}
}

function mergeDirectory(sourceDir, destinationDir) {
  fs.mkdirSync(destinationDir, { recursive: true, mode: 0o700 });

  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = path.join(sourceDir, entry.name);
    const destinationPath = path.join(destinationDir, entry.name);

    if (entry.isDirectory()) {
      if (fs.existsSync(destinationPath) && !fs.statSync(destinationPath).isDirectory()) {
        fs.rmSync(destinationPath, { recursive: true, force: true });
      }
      mergeDirectory(sourcePath, destinationPath);
      removeIfEmpty(sourcePath);
      continue;
    }

    if (!fs.existsSync(destinationPath)) {
      movePath(sourcePath, destinationPath);
      continue;
    }

    const sourceStat = fs.statSync(sourcePath);
    const destinationStat = fs.statSync(destinationPath);
    if (sourceStat.mtimeMs > destinationStat.mtimeMs) {
      fs.rmSync(destinationPath, { recursive: true, force: true });
      movePath(sourcePath, destinationPath);
    } else {
      fs.rmSync(sourcePath, { recursive: true, force: true });
    }
  }
}

function migrateLegacyPluginDataRoots() {
  const pluginsDataRoot = resolvePluginsDataRoot();
  const destinationRoot = resolvePluginDataRoot();
  fs.mkdirSync(pluginsDataRoot, { recursive: true, mode: 0o700 });

  for (const legacyNamespace of LEGACY_PLUGIN_DATA_NAMESPACES) {
    const legacyRoot = resolvePluginDataRoot(legacyNamespace);
    if (
      !fs.existsSync(legacyRoot) ||
      samePath(canonicalPath(legacyRoot), canonicalPath(destinationRoot))
    ) {
      continue;
    }

    if (!fs.existsSync(destinationRoot)) {
      movePath(legacyRoot, destinationRoot);
      continue;
    }

    mergeDirectory(legacyRoot, destinationRoot);
    fs.rmSync(legacyRoot, { recursive: true, force: true });
  }
}

function cleanupLegacyStateArtifacts(stateRoot) {
  if (!fs.existsSync(stateRoot)) {
    return;
  }

  for (const workspaceEntry of fs.readdirSync(stateRoot, { withFileTypes: true })) {
    if (!workspaceEntry.isDirectory()) {
      continue;
    }

    const workspaceDir = path.join(stateRoot, workspaceEntry.name);
    for (const child of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
      if (!child.isFile() || !child.name.startsWith("armed-")) {
        continue;
      }
      try {
        fs.unlinkSync(path.join(workspaceDir, child.name));
      } catch {}
    }
  }
}

function ensurePluginDataLayout() {
  const destinationRoot = resolvePluginDataRoot();
  if (ensuredPluginDataRoot === destinationRoot) {
    return;
  }
  migrateLegacyPluginDataRoots();
  cleanupLegacyStateArtifacts(resolvePluginStateRoot());
  ensuredPluginDataRoot = destinationRoot;
}

function resolveStateRoot() {
  ensurePluginDataLayout();
  return resolvePluginStateRoot();
}

// ---------------------------------------------------------------------------
// Workspace directory resolution
// ---------------------------------------------------------------------------

export function resolveWorkspaceHash(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonical = workspaceRoot;
  try {
    canonical = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonical = workspaceRoot;
  }
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

export function resolveStateDir(cwd) {
  return path.join(resolveStateRoot(), resolveWorkspaceHash(cwd));
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd) {
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true, mode: 0o700 });
}

// ---------------------------------------------------------------------------
// Config (separate from jobs — minimal write contention)
// ---------------------------------------------------------------------------

function resolveConfigFile(cwd) {
  return path.join(resolveStateDir(cwd), CONFIG_FILE_NAME);
}

function resolveCurrentSessionFile(cwd) {
  return path.join(resolveStateDir(cwd), CURRENT_SESSION_FILE_NAME);
}

function resolveStopReviewLastFile(cwd) {
  return path.join(resolveStateDir(cwd), STOP_REVIEW_LAST_FILE_NAME);
}

function resolveStopReviewHistoryFile(cwd) {
  return path.join(resolveStateDir(cwd), STOP_REVIEW_HISTORY_FILE_NAME);
}

function resolveTurnBaselineFile(cwd, sessionId = null) {
  const sessionKey = sessionId ? sanitizeId(sessionId, "session ID") : NO_SESSION_RETENTION_BUCKET;
  return path.join(resolveStateDir(cwd), `${TURN_BASELINE_FILE_PREFIX}.${sessionKey}.json`);
}

export function loadConfig(cwd) {
  const configFile = resolveConfigFile(cwd);
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
    if (parsed.version !== STATE_VERSION) {
      throw new Error(`Incompatible config version: ${parsed.version}`);
    }
    return { ...defaultConfig(), ...parsed };
  } catch {
    return defaultConfig();
  }
}

export function saveConfig(cwd, config) {
  ensureStateDir(cwd);
  const data = { ...defaultConfig(), ...config, version: STATE_VERSION };
  writeAtomic(resolveConfigFile(cwd), data);
  return data;
}

export function setConfig(cwd, key, value) {
  const config = loadConfig(cwd);
  config[key] = value;
  return saveConfig(cwd, config);
}

export function getConfig(cwd) {
  return loadConfig(cwd);
}

// ---------------------------------------------------------------------------
// Current session marker (fallback when Codex does not propagate env vars)
// ---------------------------------------------------------------------------

export function setCurrentSession(cwd, sessionId, options = {}) {
  sanitizeId(sessionId, "session ID");
  ensureStateDir(cwd);
  writeAtomic(resolveCurrentSessionFile(cwd), {
    sessionId,
    ...(options.hostOrigin ? { hostOrigin: String(options.hostOrigin) } : {}),
    updatedAt: nowIso(),
  });
}

function readCurrentSessionPayload(cwd) {
  const filePath = resolveCurrentSessionFile(cwd);
  try {
    const payload = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const updatedAt = Date.parse(payload.updatedAt);
    const ageMs = Date.now() - updatedAt;
    if (
      !Number.isFinite(updatedAt) ||
      ageMs > CURRENT_SESSION_MAX_AGE_MS ||
      ageMs < -CURRENT_SESSION_MAX_CLOCK_SKEW_MS
    ) {
      fs.unlinkSync(filePath);
      return null;
    }
    sanitizeId(payload.sessionId, "session ID");
    return payload;
  } catch {
    return null;
  }
}

export function getCurrentSession(cwd) {
  return readCurrentSessionPayload(cwd)?.sessionId ?? null;
}

export function getCurrentSessionMarker(cwd) {
  const payload = readCurrentSessionPayload(cwd);
  if (!payload) {
    return null;
  }
  return {
    sessionId: payload.sessionId,
    hostOrigin: typeof payload.hostOrigin === "string" ? payload.hostOrigin : null,
  };
}

export function clearCurrentSession(cwd, sessionId = null) {
  const filePath = resolveCurrentSessionFile(cwd);
  if (sessionId != null) {
    const current = getCurrentSession(cwd);
    if (current !== sessionId) {
      return;
    }
  }
  try {
    fs.unlinkSync(filePath);
  } catch {}
}

// ---------------------------------------------------------------------------
// Input sanitization
// ---------------------------------------------------------------------------

export function sanitizeId(id, label = "ID") {
  if (typeof id !== "string" || !/^[\w\-.]+$/.test(id)) {
    throw new Error(`Invalid ${label}: ${String(id).slice(0, 50)}`);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Job files (per-job isolation)
// ---------------------------------------------------------------------------

export function resolveJobFile(cwd, jobId) {
  sanitizeId(jobId, "job ID");
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}

export function resolveJobLogFile(cwd, jobId) {
  sanitizeId(jobId, "job ID");
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeAtomic(jobFile, { ...payload, updatedAt: nowIso() });
  return jobFile;
}

export function readJobFile(cwd, jobId) {
  const jobFile = resolveJobFile(cwd, jobId);
  try {
    return JSON.parse(fs.readFileSync(jobFile, "utf8"));
  } catch {
    return null;
  }
}

function readAllJobs(cwd) {
  const jobsDir = resolveJobsDir(cwd);
  if (!fs.existsSync(jobsDir)) return [];
  return fs
    .readdirSync(jobsDir)
    .filter((f) => f.endsWith(".json") && !f.endsWith(".lock"))
    .map((f) => {
      try {
        return JSON.parse(
          fs.readFileSync(path.join(jobsDir, f), "utf8")
        );
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort(
      (a, b) =>
        new Date(b.createdAt ?? 0).getTime() -
        new Date(a.createdAt ?? 0).getTime()
    );
}

export function listStoredJobs(cwd) {
  return readAllJobs(cwd);
}

export function listJobs(cwd) {
  const jobs = reapStaleJobs(cwd, readAllJobs(cwd));
  return partitionJobsForRetention(jobs).retained;
}

function getRetentionBucketKey(job) {
  if (typeof job.sessionId === "string" && job.sessionId.trim()) {
    return job.sessionId.trim();
  }
  return NO_SESSION_RETENTION_BUCKET;
}

function partitionJobsForRetention(jobs) {
  const terminalSeenBySession = new Map();
  const retained = [];
  const pruned = [];

  for (const job of jobs) {
    if (ACTIVE_JOB_STATUSES.has(job.status)) {
      retained.push(job);
      continue;
    }

    const bucketKey = getRetentionBucketKey(job);
    const terminalSeen = terminalSeenBySession.get(bucketKey) ?? 0;
    if (terminalSeen < MAX_TERMINAL_JOBS_PER_SESSION) {
      terminalSeenBySession.set(bucketKey, terminalSeen + 1);
      retained.push(job);
      continue;
    }

    pruned.push(job);
  }

  return { retained, pruned };
}

const REAPABLE_STATUSES = new Set(["queued", "running", "cancelling"]);

function mostRecentJobTimestamp(job) {
  const candidates = [job.updatedAt, job.startedAt, job.createdAt]
    .map((value) => Date.parse(value ?? ""))
    .filter(Number.isFinite);
  if (candidates.length === 0) {
    return null;
  }
  return Math.max(...candidates);
}

function isWithinReapGracePeriod(job, now = Date.now()) {
  const timestamp = mostRecentJobTimestamp(job);
  return Number.isFinite(timestamp) && now - timestamp < REAP_GRACE_MS;
}

function positivePid(pid) {
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

// ownerPid is the process that writes the terminal record. Jobs written before
// that field existed stored the same process in pid.
function jobOwner(job) {
  const ownerPid = positivePid(job.ownerPid);
  if (ownerPid) {
    return { pid: ownerPid, identity: job.ownerPidIdentity || null };
  }
  const pid = positivePid(job.pid);
  if (pid) return { pid, identity: job.pidIdentity || null };
  return null;
}

function ownerStillLive(owner) {
  if (!isProcessAlive(owner.pid)) return false;
  // A null identity is not a mismatch. Match the pid, as the reaper always has.
  if (!owner.identity) return true;
  return validateProcessIdentity(owner.pid, owner.identity);
}

function withinOwnerlessQueueWindow(job, now = Date.now()) {
  const timestamp = mostRecentJobTimestamp(job);
  return Number.isFinite(timestamp) && now - timestamp < QUEUED_OWNERLESS_REAP_MS;
}

/**
 * Detect zombie jobs whose owner has died and auto-transition them to "failed".
 * Called from listJobs() so every job-reading path benefits automatically.
 * A live owner is still finalizing, even when its claude pid has already exited.
 */
export function reapStaleJobs(cwd, jobs) {
  return jobs.map((job) => {
    if (!REAPABLE_STATUSES.has(job.status)) return job;
    const owner = jobOwner(job);
    if (!owner) {
      if (job.status !== "queued" || withinOwnerlessQueueWindow(job)) return job;
    } else if (isWithinReapGracePeriod(job) || ownerStillLive(owner)) {
      return job;
    }

    const errorMessage = owner
      ? `Process ${owner.pid} died without completing. Auto-reaped.`
      : "Queued job had no live owner. Auto-reaped.";
    try {
      const transitioned = transitionJob(cwd, job.id, [job.status], "failed", {
        errorMessage,
        completedAt: nowIso(),
        pid: null,
        pidIdentity: null,
        ownerPid: null,
        ownerPidIdentity: null,
        phase: "failed",
      });
      if (transitioned.transitioned) {
        return readJobFile(cwd, job.id) ?? job;
      }
      return readJobFile(cwd, job.id) ?? job;
    } catch {
      return job;
    }
  });
}

function withJobLock(cwd, jobId, fn) {
  const jobFile = resolveJobFile(cwd, jobId);
  const lockFile = `${jobFile}.lock`;
  fs.mkdirSync(path.dirname(jobFile), { recursive: true, mode: 0o700 });
  const fd = acquireJobLock(lockFile);
  try {
    return fn(jobFile);
  } finally {
    releaseJobLock(lockFile, fd);
  }
}

function readJobRecord(jobFile) {
  try {
    return JSON.parse(fs.readFileSync(jobFile, "utf8"));
  } catch {
    return null;
  }
}

export function upsertJob(cwd, jobPatch) {
  return withJobLock(cwd, jobPatch.id, (jobFile) => {
    const existing = readJobRecord(jobFile);
    const timestamp = nowIso();
    const job = existing
      ? { ...existing, ...jobPatch, updatedAt: timestamp }
      : { createdAt: timestamp, updatedAt: timestamp, ...jobPatch };
    writeAtomic(jobFile, job);
    return job;
  });
}

export function patchJob(cwd, jobId, patch) {
  return withJobLock(cwd, jobId, (jobFile) => {
    const existing = readJobRecord(jobFile);
    if (!existing) {
      return null;
    }
    const next = {
      ...existing,
      ...patch,
      id: jobId,
      updatedAt: nowIso(),
    };
    writeAtomic(jobFile, next);
    return next;
  });
}

// Records the detached worker once. Never touches the claude kill target, and
// never rewrites a terminal job or an owner that is already set.
export function recordJobOwner(cwd, jobId, ownerPid, ownerPidIdentity = null) {
  return withJobLock(cwd, jobId, (jobFile) => {
    const existing = readJobRecord(jobFile);
    if (!existing) return null;
    if (TERMINAL_JOB_STATUSES.has(existing.status) || existing.ownerPid != null) {
      return existing;
    }
    const next = {
      ...existing,
      ownerPid,
      ownerPidIdentity,
      updatedAt: nowIso(),
    };
    writeAtomic(jobFile, next);
    return next;
  });
}

// ---------------------------------------------------------------------------
// CAS (Compare-And-Swap) for job status transitions
// ---------------------------------------------------------------------------

const CAS_MAX_RETRIES = 3;
const CAS_RETRY_DELAY_MS = 100;

function sleepSync(ms) {
  const boundedMs = Math.max(0, Math.min(Number(ms) || 0, 1_000));
  if (typeof SharedArrayBuffer === "function" && typeof Atomics.wait === "function") {
    const shared = new SharedArrayBuffer(4);
    const view = new Int32Array(shared);
    Atomics.wait(view, 0, 0, boundedMs);
    return;
  }

  const start = Date.now();
  while (Date.now() - start < boundedMs) {
    // Bounded busy-wait fallback when SharedArrayBuffer is unavailable.
  }
}

// This process's start identity never changes. Failures are not cached.
let ownProcessIdentityCache;
function ownProcessIdentity() {
  if (ownProcessIdentityCache !== undefined) return ownProcessIdentityCache;
  try {
    ownProcessIdentityCache = getProcessIdentity(process.pid);
  } catch {
    return null;
  }
  return ownProcessIdentityCache;
}

function recoverStaleLock(lockFile, seenHolders) {
  if (!fs.existsSync(lockFile)) {
    seenHolders?.clear();
    return;
  }
  try {
    const lockData = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    const holderKey = `${lockData.pid}\0${lockData.identity}`;
    if (seenHolders?.has(holderKey)) return;
    const identityOk = lockData.identity == null
      || validateProcessIdentity(lockData.pid, lockData.identity);
    const ownerMatch = isProcessAlive(lockData.pid) && identityOk;
    if (!ownerMatch) {
      // ponytail: unlink is check-then-act; two contenders can remove the same stale lock. A lock owner token if that race shows up.
      fs.unlinkSync(lockFile);
      seenHolders?.clear();
      return;
    }
    seenHolders?.add(holderKey);
  } catch {
    try {
      const age = Date.now() - fs.statSync(lockFile).mtimeMs;
      if (Number.isFinite(age) && age < LOCK_WRITE_GRACE_MS) return;
      fs.unlinkSync(lockFile);
      seenHolders?.clear();
    } catch {}
  }
}

function acquireJobLock(lockFile) {
  // Identity is resolved before the file exists, so the create/write window
  // does not include a `ps` or `powershell.exe` spawn.
  const payload = Buffer.from(JSON.stringify({
    pid: process.pid,
    identity: ownProcessIdentity(),
    timestamp: Date.now(),
  }));
  const seenHolders = new Set();
  for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt++) {
    recoverStaleLock(lockFile, seenHolders);
    let fd;
    try {
      fd = fs.openSync(lockFile, "wx", 0o600);
    } catch (err) {
      if (err.code === "EEXIST" && attempt < CAS_MAX_RETRIES - 1) {
        const delay =
          CAS_RETRY_DELAY_MS + Math.random() * CAS_RETRY_DELAY_MS;
        sleepSync(delay);
        continue;
      }
      throw err;
    }
    try {
      fs.writeFileSync(fd, payload);
    } catch (err) {
      try { fs.closeSync(fd); } catch {}
      throw err;
    }
    return fd;
  }
  return null;
}

function releaseJobLock(lockFile, fd) {
  if (fd != null) {
    try {
      fs.closeSync(fd);
    } catch {}
  }
  try {
    fs.unlinkSync(lockFile);
  } catch {}
}

// ---------------------------------------------------------------------------
// Stop review observability
// ---------------------------------------------------------------------------

export function writeStopReviewSnapshot(cwd, payload) {
  ensureStateDir(cwd);
  const snapshot = { ...payload, updatedAt: nowIso() };
  writeAtomic(resolveStopReviewLastFile(cwd), snapshot);
  return snapshot;
}

export function readStopReviewSnapshot(cwd) {
  const filePath = resolveStopReviewLastFile(cwd);
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function appendStopReviewHistory(cwd, payload) {
  ensureStateDir(cwd);
  const event = { ...payload, recordedAt: nowIso() };
  const filePath = resolveStopReviewHistoryFile(cwd);
  const nextLine = JSON.stringify(event);
  let retainedLines = [];
  try {
    retainedLines = fs
      .readFileSync(filePath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean);
  } catch {}
  retainedLines.push(nextLine);
  if (retainedLines.length > MAX_STOP_REVIEW_HISTORY_ENTRIES) {
    retainedLines = retainedLines.slice(-MAX_STOP_REVIEW_HISTORY_ENTRIES);
  }
  fs.writeFileSync(filePath, retainedLines.join("\n") + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  return event;
}

export function writeTurnBaseline(cwd, sessionId, payload) {
  ensureStateDir(cwd);
  const baseline = { ...payload, sessionId, updatedAt: nowIso() };
  writeAtomic(resolveTurnBaselineFile(cwd, sessionId), baseline);
  return baseline;
}

export function readTurnBaseline(cwd, sessionId) {
  const filePath = resolveTurnBaselineFile(cwd, sessionId);
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Atomically transition job status from `expected` to `next`.
 * Returns true on success, false if current status !== expected.
 * Throws on persistent lock contention.
 */
export function casJobStatus(cwd, jobId, expected, next, extra = {}) {
  return transitionJob(cwd, jobId, [expected], next, extra).transitioned;
}

export function transitionJob(cwd, jobId, expectedStatuses, next, extra = {}) {
  const expectedList = Array.isArray(expectedStatuses)
    ? expectedStatuses
    : [expectedStatuses];
  return withJobLock(cwd, jobId, (jobFile) => {
    const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
    if (!expectedList.includes(job.status)) {
      return {
        transitioned: false,
        previousStatus: job.status,
        job,
      };
    }

    const fields = typeof extra === "function" ? extra(job) : extra;
    const updatedJob = {
      ...job,
      status: next,
      ...fields,
      updatedAt: nowIso(),
    };
    writeAtomic(jobFile, updatedJob);
    return {
      transitioned: true,
      previousStatus: job.status,
      job: updatedJob,
    };
  });
}

// ---------------------------------------------------------------------------
// Atomic write helper
// ---------------------------------------------------------------------------

function writeAtomic(filePath, data) {
  const tmp = filePath + `.tmp.${process.pid}.${Date.now().toString(36)}.${randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmp, filePath);
}

// ---------------------------------------------------------------------------
// Cleanup helpers
// ---------------------------------------------------------------------------

export function cleanupOldJobs(cwd) {
  const jobs = reapStaleJobs(cwd, readAllJobs(cwd));
  const { pruned: toRemove } = partitionJobsForRetention(jobs);
  for (const job of toRemove) {
    const jobFile = resolveJobFile(cwd, job.id);
    try {
      fs.unlinkSync(jobFile);
    } catch {}
    const defaultLogFile = resolveJobLogFile(cwd, job.id);
    try {
      fs.unlinkSync(defaultLogFile);
    } catch {}
  }

  const jobsDir = resolveJobsDir(cwd);
  try {
    for (const entry of fs.readdirSync(jobsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(JOB_RESERVATION_SUFFIX)) {
        continue;
      }
      try {
        const reservationPath = path.join(jobsDir, entry.name);
        const stat = fs.statSync(reservationPath);
        if (Date.now() - stat.mtimeMs <= RESERVED_JOB_FILE_MAX_AGE_MS) {
          continue;
        }
        fs.unlinkSync(reservationPath);
      } catch {
        continue;
      }
    }
  } catch {}
}
