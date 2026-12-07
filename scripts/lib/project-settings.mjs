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
 * Repo-root `.claude/**` and `.mcp.json`, plus instruction files at any depth.
 * Nested `.mcp.json` is not the file Claude loads for the project.
 */
function isProjectConfigPath(relativePath) {
  const normalized = normalizeGitPath(relativePath);
  if (!normalized || normalized.endsWith("/")) return false;
  if (normalized === ".mcp.json") return true;
  if (normalized === ".claude" || normalized.startsWith(".claude/")) return true;
  const slash = normalized.lastIndexOf("/");
  const base = slash === -1 ? normalized : normalized.slice(slash + 1);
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

/**
 * Whether a working-tree review or rescue should pass `--setting-sources user`.
 * Compares the worktree, including staged and unstaged edits, plus untracked
 * non-ignored files, to merge-base(HEAD, default branch). No default branch
 * keeps today's behavior and loads project settings. Branch reviews do not
 * use this; they always pass `user` in the review worktree.
 */
export function resolveProjectSettingsIsolation(repoRoot) {
  const none = { settingSources: undefined, note: null, paths: [] };
  const defaultBranch = defaultBranchOrNull(repoRoot);
  if (!defaultBranch) return none;

  const mergeBaseResult = runCommand("git", ["merge-base", "HEAD", defaultBranch], { cwd: repoRoot });
  if (mergeBaseResult.error) throw mergeBaseResult.error;
  if (mergeBaseResult.status !== 0) {
    const detail = String(mergeBaseResult.stderr ?? "").trim() || "git merge-base failed";
    throw new Error(`Cannot compare project settings with ${defaultBranch}: ${detail}`);
  }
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
