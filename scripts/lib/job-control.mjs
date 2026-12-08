/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 *
 * Derived from OpenAI's codex-plugin-cc and modified for Claude Code delegation.
 *
 * Job control — adapted from codex-plugin-cc.
 * Replaced Codex references with Claude Code.
 * Added cancel_failed/cancelling status support.
 */

import fs from "node:fs";

import { cancelClaudeProcess } from "./claude-cli.mjs";
import {
  cleanupOldJobs,
  getConfig,
  getCurrentSession,
  listJobs,
  nowIso,
  readJobFile,
  resolveJobFile,
  resolveJobLogFile,
  transitionJob,
} from "./state.mjs";
import { appendLogLine, SESSION_ID_ENV } from "./tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

export const DEFAULT_MAX_STATUS_JOBS = 15;
export const DEFAULT_MAX_PROGRESS_LINES = 4;

export function sortJobsNewestFirst(jobs) {
  return [...jobs].sort((left, right) =>
    String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? ""))
  );
}

function getCurrentSessionId(options = {}) {
  return (
    options.env?.[SESSION_ID_ENV] ??
    process.env[SESSION_ID_ENV] ??
    (options.cwd ? getCurrentSession(options.cwd) : null)
  );
}

function filterJobsForCurrentSession(jobs, options = {}) {
  const sessionId = getCurrentSessionId(options);
  if (!sessionId) return jobs;
  return jobs.filter((job) => job.sessionId === sessionId);
}

function getJobTypeLabel(job) {
  if (typeof job.kindLabel === "string" && job.kindLabel) return job.kindLabel;
  if (job.kind === "adversarial-review") return "adversarial-review";
  if (job.jobClass === "review") return "review";
  if (job.jobClass === "task") return "rescue";
  if (job.kind === "review") return "review";
  if (job.kind === "task") return "rescue";
  return "job";
}

function stripLogPrefix(line) {
  return line.replace(/^\[[^\]]+\]\s*/, "").trim();
}

export function readJobProgressPreview(logFile, maxLines = DEFAULT_MAX_PROGRESS_LINES) {
  if (!logFile || !fs.existsSync(logFile)) return [];
  const lines = fs
    .readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .filter((l) => l.startsWith("["))
    .map(stripLogPrefix)
    .filter(Boolean);
  return lines.slice(-maxLines);
}

function formatElapsedDuration(startValue, endValue = null) {
  const start = Date.parse(startValue ?? "");
  if (!Number.isFinite(start)) return null;
  const end = endValue ? Date.parse(endValue) : Date.now();
  if (!Number.isFinite(end) || end < start) return null;
  const totalSeconds = Math.max(0, Math.round((end - start) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

const ACTIVE_STATUSES = new Set(["queued", "running", "cancelling"]);
const CANCELABLE_STATUSES = new Set(["queued", "running", "cancel_failed"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "cancel_failed", "unknown"]);

function inferJobPhase(job, progressPreview = []) {
  switch (job.status) {
    case "cancelled": return "cancelled";
    case "cancel_failed": return "cancel_failed";
    case "cancelling": return "cancelling";
    case "failed": return "failed";
    case "completed": return "done";
    case "unknown": return "unknown";
    default: break;
  }
  for (let i = progressPreview.length - 1; i >= 0; i--) {
    const line = progressPreview[i].toLowerCase();
    if (line.startsWith("starting claude")) return "starting";
    if (line.includes("review")) return "reviewing";
    if (line.startsWith("running command:") || line.startsWith("tool_use:")) return "investigating";
    if (line.startsWith("editing") || line.startsWith("writing")) return "editing";
    if (line.startsWith("turn completed")) return "finalizing";
    if (line.includes("error") || line.includes("failed")) return "failed";
  }
  return job.jobClass === "review" ? "reviewing" : "running";
}

export function enrichJob(job, options = {}) {
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;
  const managedLogFile =
    job?.workspaceRoot && job?.id ? resolveJobLogFile(job.workspaceRoot, job.id) : null;
  const enriched = {
    ...job,
    kindLabel: getJobTypeLabel(job),
    progressPreview:
      ACTIVE_STATUSES.has(job.status) || job.status === "failed"
        ? readJobProgressPreview(managedLogFile, maxProgressLines)
        : [],
    logFile: managedLogFile,
    elapsed: formatElapsedDuration(
      job.startedAt ?? job.createdAt,
      TERMINAL_STATUSES.has(job.status) ? (job.completedAt ?? null) : null
    ),
    duration: TERMINAL_STATUSES.has(job.status)
      ? formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? job.updatedAt)
      : null,
  };
  return {
    ...enriched,
    phase: enriched.phase ?? inferJobPhase(enriched, enriched.progressPreview),
  };
}

export function readStoredJob(workspaceRoot, jobId) {
  return readJobFile(workspaceRoot, jobId);
}

function matchJobReference(jobs, reference, predicate = (_job) => true) {
  const filtered = jobs.filter(predicate);
  if (!reference) return filtered[0] ?? null;
  const exact = filtered.find((job) => job.id === reference);
  if (exact) return exact;
  const prefixMatches = filtered.filter((job) => job.id.startsWith(reference));
  if (prefixMatches.length === 1) return prefixMatches[0];
  if (prefixMatches.length > 1) throw new Error(`Job reference "${reference}" is ambiguous. Use a longer job id.`);
  throw new Error(`No job found for "${reference}". Run status to list known jobs.`);
}

export function buildStatusSnapshot(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  const jobs = sortJobsNewestFirst(
    options.all
      ? listJobs(workspaceRoot)
      : filterJobsForCurrentSession(listJobs(workspaceRoot), {
          ...options,
          cwd: workspaceRoot,
        })
  );
  const maxJobs = options.maxJobs ?? DEFAULT_MAX_STATUS_JOBS;
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;

  const running = jobs
    .filter((job) => ACTIVE_STATUSES.has(job.status))
    .map((job) => enrichJob(job, { maxProgressLines }));

  const finishedJobs = jobs.filter((job) => TERMINAL_STATUSES.has(job.status));
  const latestFinishedRaw = finishedJobs[0] ?? null;
  const latestFinished = latestFinishedRaw
    ? enrichJob(latestFinishedRaw, { maxProgressLines })
    : null;

  const recent = (options.all ? finishedJobs.slice(1) : finishedJobs.slice(1, maxJobs))
    .map((job) => enrichJob(job, { maxProgressLines }));

  return {
    workspaceRoot,
    config,
    running,
    latestFinished,
    recent,
    needsReview: Boolean(config.stopReviewGate),
  };
}

export function buildSingleJobSnapshot(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot));
  const selected = matchJobReference(jobs, reference);
  if (!selected) throw new Error(`No job found for "${reference}".`);
  return {
    workspaceRoot,
    job: enrichJob(selected, { maxProgressLines: options.maxProgressLines }),
  };
}

export function resolveResultJob(cwd, reference) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(
    reference
      ? listJobs(workspaceRoot)
      : filterJobsForCurrentSession(listJobs(workspaceRoot), {
          cwd: workspaceRoot,
        })
  );
  if (reference) {
    const selected = matchJobReference(jobs, reference);
    const enriched = enrichJob(selected);
    if (TERMINAL_STATUSES.has(enriched.status)) {
      return { workspaceRoot, job: enriched, state: "terminal" };
    }
    if (enriched.status === "queued" || ACTIVE_STATUSES.has(enriched.status)) {
      return { workspaceRoot, job: enriched, state: "active" };
    }
    throw new Error(
      `Job ${enriched.id} is ${enriched.status}. Check status for more details.`
    );
  }

  const selected = matchJobReference(jobs, reference, (job) =>
    TERMINAL_STATUSES.has(job.status)
  );
  if (selected) {
    return { workspaceRoot, job: enrichJob(selected), state: "terminal" };
  }
  throw new Error("No finished Claude Code jobs found for this repository yet.");
}

export function resolveCancelableJob(cwd, reference) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot));
  const activeJobs = jobs.filter((job) => CANCELABLE_STATUSES.has(job.status));
  if (reference) {
    const selected = matchJobReference(activeJobs, reference);
    if (!selected) throw new Error(`No active job found for "${reference}".`);
    return { workspaceRoot, job: selected };
  }
  if (activeJobs.length === 1) return { workspaceRoot, job: activeJobs[0] };
  if (activeJobs.length > 1) throw new Error("Multiple Claude Code jobs are active. Pass a job id to $cc:cancel.");
  throw new Error("No active Claude Code jobs to cancel.");
}

// A failed cancel keeps the pid so a later $cc:cancel can signal the same group.
// A process that is already gone is recorded as cancelled by cancelClaudeProcess.
export async function cancelResolvedJob(workspaceRoot, job, options = {}) {
  const transition = transitionJob(
    workspaceRoot,
    job.id,
    ["running", "queued", "cancel_failed"],
    "cancelling"
  );
  if (!transition.transitioned) {
    return {
      transitioned: false,
      previousStatus: transition.previousStatus,
    };
  }

  // pid is the claude group. With no claude yet, the owner is the kill target.
  // Jobs from before ownerPid stored that process in pid.
  const current = transition.job;
  const claudePid = Number.isFinite(current.pid) && current.pid > 0 ? current.pid : null;
  const ownerPid = Number.isFinite(current.ownerPid) && current.ownerPid > 0
    ? current.ownerPid
    : null;
  const pid = claudePid ?? ownerPid;
  const pidIdentity = claudePid != null
    ? (current.pidIdentity ?? null)
    : (current.ownerPidIdentity ?? null);
  /** @type {{ cancelled: boolean, note?: string }} */
  let cancelResult = { cancelled: true, note: "No PID to cancel" };
  const jobLogFile = resolveJobLogFile(workspaceRoot, job.id);

  if (pid && Number.isFinite(pid)) {
    if (!pidIdentity) {
      cancelResult = {
        cancelled: false,
        note: "Refusing to cancel a stored process without a PID identity.",
      };
    } else {
      cancelResult = await cancelClaudeProcess(pid, pidIdentity, options);
    }
    appendLogLine(
      jobLogFile,
      cancelResult.cancelled
        ? `Process cancelled.${cancelResult.note ? ` ${cancelResult.note}` : ""}`
        : `Cancel attempt failed.${cancelResult.note ? ` ${cancelResult.note}` : ""}`
    );
  }

  const completedAt = nowIso();
  const finalStatus = cancelResult.cancelled ? "cancelled" : "cancel_failed";

  if (finalStatus === "cancelled") {
    transitionJob(workspaceRoot, job.id, ["cancelling"], "cancelled", {
      completedAt,
      errorMessage: "Cancelled by user.",
      pid: null,
      pidIdentity: null,
      ownerPid: null,
      ownerPidIdentity: null,
      pgid: null,
    });
  } else {
    // cancel_failed: PRESERVE PID/PGID for manual cleanup
    transitionJob(workspaceRoot, job.id, ["cancelling"], "cancel_failed", {
      completedAt,
      errorMessage: `Cancel failed: ${cancelResult.note ?? "process group still alive"}`,
      note: cancelResult.note ?? null,
      pgid: pid,
    });
  }

  appendLogLine(jobLogFile, `Cancel result: ${finalStatus}`);
  cleanupOldJobs(workspaceRoot);

  return {
    transitioned: true,
    finalStatus,
    note: cancelResult.note,
    reportJob: {
      ...job,
      status: finalStatus,
      phase: finalStatus,
      note: cancelResult.note ?? null,
      // The stored pgid is written in this same turn. The report must show it
      // on a first failure, before the caller reloads the job.
      ...(finalStatus === "cancel_failed" ? { pgid: job.pgid ?? pid } : {}),
    },
  };
}
