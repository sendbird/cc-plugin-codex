/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from "node:fs";
import path from "node:path";

import { git, gitChecked, readDefaultBranch } from "./git.mjs";

const INSTRUCTION_BASENAMES = new Set(["claude.md", "claude.local.md", "agents.md"]);
const NOTE_PATH_CAP = 3;
// Git's empty tree. An unborn HEAD has no commit to diff against.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * `.claude` at any depth, including a symlink whose path is only `.claude`,
 * plus `.mcp.json` and instruction files at any depth. Segment match is
 * case-insensitive on every platform: macOS and Windows load `.Claude` and
 * `Claude.md`. `foo.claude` and `archive.mcp.json` are not project config.
 * `git -z` paths already use `/` and never start with `./`.
 */
function isProjectConfigPath(relativePath) {
  if (!relativePath || relativePath.endsWith("/")) return false;
  const parts = relativePath.split("/");
  if (parts.some((part) => part.toLowerCase() === ".claude")) return true;
  const base = parts[parts.length - 1].toLowerCase();
  if (base === ".mcp.json") return true;
  return INSTRUCTION_BASENAMES.has(base);
}

function gitNames(repoRoot, args) {
  return gitChecked(repoRoot, args).stdout.split("\0").filter(Boolean);
}

function formatPathList(paths) {
  const shown = paths.slice(0, NOTE_PATH_CAP);
  const extra = paths.length - shown.length;
  return extra > 0 ? `${shown.join(", ")}, and ${extra} more` : shown.join(", ");
}

function isolationNote(defaultBranch, paths) {
  return `Project settings were not loaded because these files differ from the merge-base with ${defaultBranch}: ${formatPathList(paths)}.`;
}

function stripDirSuffix(relativePath) {
  return relativePath.endsWith("/") ? relativePath.slice(0, -1) : relativePath;
}

function pathHitsTarget(changedPath, target) {
  const changed = changedPath.toLowerCase();
  const needle = target.rel.toLowerCase();
  if (needle === "") return target.prefix;
  if (changed === needle) return true;
  return target.prefix && changed.startsWith(`${needle}/`);
}

// In-repo realpath, or the link text when it does not escape the repo.
// An outside target is not a prefix: only that exact path can match.
function symlinkTarget(repoRoot, linkPath) {
  const absolute = path.join(repoRoot, ...linkPath.split("/"));
  let real = null;
  try {
    real = fs.realpathSync(absolute);
  } catch {
    real = null;
  }
  if (real) {
    let root = repoRoot;
    try {
      root = fs.realpathSync(repoRoot);
    } catch {
      root = repoRoot;
    }
    const rel = path.relative(root, real);
    if (rel === "") return { rel: "", prefix: true };
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return { rel: rel.split(path.sep).join("/"), prefix: true };
    }
  }
  let text;
  try {
    text = fs.readlinkSync(absolute);
  } catch {
    return null;
  }
  const normalized = text.split(/[/\\]/).join("/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.split("/").includes("..")) {
    return null;
  }
  return { rel: normalized, prefix: false };
}

function trackedConfigSymlinks(repoRoot) {
  const links = [];
  for (const record of gitNames(repoRoot, ["ls-files", "-s", "-z"])) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const mode = record.slice(0, tab).split(" ")[0];
    if (mode !== "120000") continue;
    const filePath = record.slice(tab + 1);
    if (isProjectConfigPath(filePath)) links.push(filePath);
  }
  return links;
}

function changedConfigPaths(repoRoot, baseline) {
  const changed = [
    ...gitNames(repoRoot, ["diff", "--name-only", "--no-renames", "-z", baseline]),
    ...gitNames(repoRoot, ["diff", "--cached", "--name-only", "--no-renames", "-z", baseline]),
    ...gitNames(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ].map(stripDirSuffix);
  if (changed.length === 0) return [];
  const config = new Set(changed.filter(isProjectConfigPath));
  for (const link of trackedConfigSymlinks(repoRoot)) {
    const target = symlinkTarget(repoRoot, link);
    if (!target) continue;
    for (const name of changed) {
      if (pathHitsTarget(name, target)) config.add(name);
    }
  }
  return [...config].sort();
}

function noHistoryIsolation(defaultBranch) {
  return {
    settingSources: "user",
    note: `Project settings were not loaded because this checkout shares no history with ${defaultBranch}.`,
    paths: [],
  };
}

function noIsolation() {
  return { settingSources: undefined, note: null, paths: [] };
}

// Exit 0 is a commit. Exit 1 may be an unborn branch, which `symbolic-ref`
// confirms. Any other status is not an unborn HEAD.
function unbornFromVerifyStatus(repoRoot, status) {
  if (status === 0) return false;
  if (status !== 1) return null;
  const symbolic = git(repoRoot, ["symbolic-ref", "--quiet", "HEAD"]);
  if (symbolic.error) throw symbolic.error;
  return symbolic.status === 0;
}

// One rev-parse for the toplevel and HEAD. Exit 0 is root plus commit.
// Exit 1 with a root line is a repository whose HEAD does not resolve
// (an unborn branch). Exit 128, or no root line, is not a repository.
// A missing git binary is the same as "not a repository".
function inspectCheckout(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel", "--verify", "-q", "HEAD"]);
  if (result.error) {
    if (result.error.code === "ENOENT") return null;
    throw result.error;
  }
  const root = String(result.stdout ?? "").split("\n")[0].trim();
  if (!root) return null;
  const unborn = unbornFromVerifyStatus(root, result.status);
  if (unborn == null) return null;
  return { root, unborn };
}

/**
 * `--setting-sources` for one Claude run.
 * A branch review always passes `user`: the checkout may come from anyone.
 * A working-tree review or a task decides from the repository root the caller
 * already resolved. A null root is not a repository and loads project settings.
 */
export function settingSourcesForRun(repoRoot, mode) {
  if (mode !== "working-tree" && mode !== "task") {
    return { settingSources: "user", note: null };
  }
  if (!repoRoot) return noIsolation();
  const head = git(repoRoot, ["rev-parse", "--verify", "-q", "HEAD"]);
  if (head.error) {
    if (head.error.code === "ENOENT") return noIsolation();
    throw head.error;
  }
  const unborn = unbornFromVerifyStatus(repoRoot, head.status);
  if (unborn == null) return noIsolation();
  return isolateAt(repoRoot, unborn);
}

function isolateAt(repoRoot, unborn) {
  if (unborn) {
    const paths = changedConfigPaths(repoRoot, EMPTY_TREE);
    if (paths.length === 0) return noIsolation();
    return {
      settingSources: "user",
      note: `Project settings were not loaded because this checkout has no commits yet and these files are present: ${formatPathList(paths)}.`,
      paths,
    };
  }

  const branch = readDefaultBranch(repoRoot);
  if (!branch) return noIsolation();

  const mergeBaseResult = git(repoRoot, ["merge-base", "HEAD", branch.ref]);
  if (mergeBaseResult.error) throw mergeBaseResult.error;
  // Exit 1 is "no merge base". Exit 128 is a bad revision or another error.
  if (mergeBaseResult.status === 1) return noHistoryIsolation(branch.label);
  if (mergeBaseResult.status !== 0) {
    const detail = String(mergeBaseResult.stderr ?? "").trim() || `git merge-base HEAD ${branch.ref} failed`;
    throw new Error(detail);
  }
  const mergeBase = String(mergeBaseResult.stdout ?? "").trim();
  const paths = changedConfigPaths(repoRoot, mergeBase);
  if (paths.length === 0) return noIsolation();
  return {
    settingSources: "user",
    note: isolationNote(branch.label, paths),
    paths,
  };
}

/**
 * Whether a working-tree review or rescue should pass `--setting-sources user`.
 * Resolves the git toplevel, then compares that worktree, including staged and
 * unstaged edits plus untracked non-ignored files, to merge-base(HEAD, default
 * branch). A subdirectory cwd still sees repo-root files. No common ancestor
 * (merge-base exit 1) isolates, because there is no trusted baseline. Any other
 * merge-base failure is reported, not treated as missing history. No default
 * branch, and a directory that is not a git repository (including a missing
 * git binary), keep today's behavior and load project settings. An unborn HEAD
 * has no commit to trust, so any project config in the index, worktree, or
 * untracked files is isolated. Branch reviews do not use this; they always
 * pass `user` in the review worktree.
 */
export function resolveProjectSettingsIsolation(cwd) {
  const checkout = inspectCheckout(cwd);
  if (!checkout) return noIsolation();
  return isolateAt(checkout.root, checkout.unborn);
}
