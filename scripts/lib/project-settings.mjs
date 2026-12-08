/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import { detectDefaultBranch } from "./git.mjs";
import { runCommand } from "./process.mjs";

const INSTRUCTION_BASENAMES = new Set(["claude.md", "claude.local.md", "agents.md"]);
const NOTE_PATH_CAP = 3;
// Git's empty tree. An unborn HEAD has no commit to diff against.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function normalizeGitPath(relativePath) {
  return String(relativePath ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
}

/**
 * `.claude` at any depth, including a symlink whose path is only `.claude`,
 * plus `.mcp.json` and instruction files at any depth. Segment match is
 * case-insensitive on every platform: macOS and Windows load `.Claude` and
 * `Claude.md`. `foo.claude` and `archive.mcp.json` are not project config.
 */
function isProjectConfigPath(relativePath) {
  const normalized = normalizeGitPath(relativePath);
  if (!normalized || normalized.endsWith("/")) return false;
  const parts = normalized.split("/");
  if (parts.some((part) => part.toLowerCase() === ".claude")) return true;
  const base = parts[parts.length - 1].toLowerCase();
  if (base === ".mcp.json") return true;
  return INSTRUCTION_BASENAMES.has(base);
}

function defaultBranchOrNull(repoRoot) {
  try {
    return detectDefaultBranch(repoRoot);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("Unable to detect the repository default branch.")
    ) {
      return null;
    }
    throw error;
  }
}

function gitNames(repoRoot, args) {
  const result = runCommand("git", args, { cwd: repoRoot });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = String(result.stderr ?? "").trim() || `git ${args.join(" ")} failed`;
    throw new Error(detail);
  }
  return String(result.stdout ?? "").split("\0").filter(Boolean);
}

function formatPathList(paths) {
  const shown = paths.slice(0, NOTE_PATH_CAP);
  const extra = paths.length - shown.length;
  return extra > 0 ? `${shown.join(", ")}, and ${extra} more` : shown.join(", ");
}

function isolationNote(defaultBranch, paths) {
  return `Project settings were not loaded because these files differ from the merge-base with ${defaultBranch}: ${formatPathList(paths)}.`;
}

function repositoryRoot(cwd) {
  const result = runCommand("git", ["rev-parse", "--show-toplevel"], { cwd });
  // status is null when git cannot be spawned. runCommand reports that as 0
  // plus error, so the missing-binary case must be checked before the status.
  // No git binary is the same as "not a repository": rescue still runs.
  if (result.error) {
    if (result.error.code === "ENOENT") return null;
    throw result.error;
  }
  if (result.status !== 0) return null;
  const root = String(result.stdout ?? "").trim();
  return root || null;
}

function gitOk(repoRoot, args) {
  const result = runCommand("git", args, { cwd: repoRoot });
  if (result.error) throw result.error;
  return result.status === 0;
}

function isUnbornHead(repoRoot) {
  if (gitOk(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"])) return false;
  return gitOk(repoRoot, ["symbolic-ref", "--quiet", "HEAD"]);
}

function commitExists(repoRoot, ref) {
  return gitOk(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
}

// origin/HEAD yields a bare name even when that branch was never checked out.
function resolveBaselineRef(repoRoot, defaultBranch) {
  if (commitExists(repoRoot, defaultBranch)) return defaultBranch;
  if (!defaultBranch.includes("/")) {
    const remote = `origin/${defaultBranch}`;
    if (commitExists(repoRoot, remote)) return remote;
  }
  return null;
}

function changedConfigPaths(repoRoot, baseline) {
  const names = new Set([
    ...gitNames(repoRoot, ["diff", "--name-only", "--no-renames", "-z", baseline]),
    ...gitNames(repoRoot, ["diff", "--cached", "--name-only", "--no-renames", "-z", baseline]),
    ...gitNames(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  return [...names].map(normalizeGitPath).filter(isProjectConfigPath).sort();
}

function noHistoryIsolation(defaultBranch) {
  return {
    settingSources: "user",
    note: `Project settings were not loaded because this checkout shares no history with ${defaultBranch}.`,
    paths: [],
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
  const none = { settingSources: undefined, note: null, paths: [] };
  const repoRoot = repositoryRoot(cwd);
  if (!repoRoot) return none;

  if (isUnbornHead(repoRoot)) {
    const paths = changedConfigPaths(repoRoot, EMPTY_TREE);
    if (paths.length === 0) return none;
    return {
      settingSources: "user",
      note: `Project settings were not loaded because this checkout has no commits yet and these files are present: ${formatPathList(paths)}.`,
      paths,
    };
  }

  const defaultBranch = defaultBranchOrNull(repoRoot);
  if (!defaultBranch) return none;
  const baselineRef = resolveBaselineRef(repoRoot, defaultBranch);
  if (!baselineRef) return none;

  const mergeBaseResult = runCommand("git", ["merge-base", "HEAD", baselineRef], { cwd: repoRoot });
  if (mergeBaseResult.error) throw mergeBaseResult.error;
  // Exit 1 is "no merge base". Exit 128 is a bad revision or another error.
  if (mergeBaseResult.status === 1) return noHistoryIsolation(defaultBranch);
  if (mergeBaseResult.status !== 0) {
    const detail = String(mergeBaseResult.stderr ?? "").trim() || `git merge-base HEAD ${baselineRef} failed`;
    throw new Error(detail);
  }
  const mergeBase = String(mergeBaseResult.stdout ?? "").trim();
  const paths = changedConfigPaths(repoRoot, mergeBase);
  if (paths.length === 0) return none;
  return {
    settingSources: "user",
    note: isolationNote(defaultBranch, paths),
    paths,
  };
}
