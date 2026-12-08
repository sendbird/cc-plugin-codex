/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import { detectDefaultBranch } from "./git.mjs";
import { runCommand } from "./process.mjs";

const INSTRUCTION_BASENAMES = new Set(["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"]);
const NOTE_PATH_CAP = 3;

function normalizeGitPath(relativePath) {
  return String(relativePath ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
}

/**
 * `.claude/**` and `.mcp.json` at any depth, plus instruction files at any
 * depth. Claude loads project settings from its cwd, so a nested `.claude/`
 * or `.mcp.json` is in scope. `foo.claude` and `archive.mcp.json` are not.
 */
function isProjectConfigPath(relativePath) {
  const normalized = normalizeGitPath(relativePath);
  if (!normalized || normalized.endsWith("/")) return false;
  const parts = normalized.split("/");
  const claudeIndex = parts.indexOf(".claude");
  if (claudeIndex !== -1 && claudeIndex < parts.length - 1) return true;
  const base = parts[parts.length - 1];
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

function isolationNote(defaultBranch, paths) {
  const shown = paths.slice(0, NOTE_PATH_CAP);
  const extra = paths.length - shown.length;
  const list = extra > 0 ? `${shown.join(", ")}, and ${extra} more` : shown.join(", ");
  return `Project settings were not loaded because these files differ from the merge-base with ${defaultBranch}: ${list}.`;
}

function repositoryRoot(cwd) {
  const result = runCommand("git", ["rev-parse", "--show-toplevel"], { cwd });
  // status is null when git cannot be spawned. runCommand reports that as 0
  // plus error, so the missing-binary case must be checked before the status.
  if (result.error) throw result.error;
  if (result.status !== 0) return null;
  const root = String(result.stdout ?? "").trim();
  return root || null;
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
 * branch). A subdirectory cwd still sees repo-root files. No merge-base
 * isolates, because there is no trusted baseline. No default branch, and a
 * directory that is not a git repository, keep today's behavior and load
 * project settings. Branch reviews do not use this; they always pass `user`
 * in the review worktree.
 */
export function resolveProjectSettingsIsolation(cwd) {
  const none = { settingSources: undefined, note: null, paths: [] };
  const repoRoot = repositoryRoot(cwd);
  if (!repoRoot) return none;
  const defaultBranch = defaultBranchOrNull(repoRoot);
  if (!defaultBranch) return none;

  const mergeBaseResult = runCommand("git", ["merge-base", "HEAD", defaultBranch], { cwd: repoRoot });
  if (mergeBaseResult.error) throw mergeBaseResult.error;
  if (mergeBaseResult.status !== 0) return noHistoryIsolation(defaultBranch);
  const mergeBase = String(mergeBaseResult.stdout ?? "").trim();

  const names = new Set([
    ...gitNames(repoRoot, ["diff", "--name-only", "--no-renames", "-z", mergeBase]),
    ...gitNames(repoRoot, ["diff", "--cached", "--name-only", "--no-renames", "-z", mergeBase]),
    ...gitNames(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  const paths = [...names].map(normalizeGitPath).filter(isProjectConfigPath).sort();
  if (paths.length === 0) return none;
  return {
    settingSources: "user",
    note: isolationNote(defaultBranch, paths),
    paths,
  };
}
