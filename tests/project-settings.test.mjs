/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readDefaultBranch } from "../scripts/lib/git.mjs";
import {
  resolveProjectSettingsIsolation,
  settingSourcesForRun,
} from "../scripts/lib/project-settings.mjs";

const envSnapshot = {};
let gitConfigGlobal;

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: process.env });
  assert.equal(result.status, 0, `git ${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function makeRepo(branch = "main") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-settings-"));
  git(root, ["init", `--initial-branch=${branch}`]);
  git(root, ["config", "user.email", "codex@example.com"]);
  git(root, ["config", "user.name", "Codex Test"]);
  git(root, ["config", "core.hooksPath", ".git/no-hooks"]);
  return root;
}

function write(root, relative, content) {
  const absolute = path.join(root, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

function commit(root, relative, content, message) {
  write(root, relative, content);
  git(root, ["add", "--", relative]);
  git(root, ["commit", "-m", message]);
}

before(() => {
  gitConfigGlobal = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "project-settings-git-")), "gitconfig");
  fs.writeFileSync(gitConfigGlobal, "");
  for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) {
    envSnapshot[key] = process.env[key];
  }
  process.env.GIT_CONFIG_GLOBAL = gitConfigGlobal;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

after(() => {
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(path.dirname(gitConfigGlobal), { recursive: true, force: true });
});

describe("resolveProjectSettingsIsolation", () => {
  it("flags a tracked, staged, or untracked project-config change and ignores other files", () => {
    const root = makeRepo();
    try {
      commit(root, "app.js", "export const value = 1;\n", "init");
      commit(root, "CLAUDE.md", "base\n", "instructions");
      write(root, "app.js", "export const value = 2;\n");
      assert.equal(resolveProjectSettingsIsolation(root).settingSources, undefined);

      write(root, "CLAUDE.md", "changed\n");
      const tracked = resolveProjectSettingsIsolation(root);
      assert.equal(tracked.settingSources, "user");
      assert.deepEqual(tracked.paths, ["CLAUDE.md"]);

      git(root, ["add", "--", "CLAUDE.md"]);
      git(root, ["restore", "--source=HEAD", "--worktree", "--", "CLAUDE.md"]);
      const staged = resolveProjectSettingsIsolation(root);
      assert.equal(staged.settingSources, "user");
      assert.deepEqual(staged.paths, ["CLAUDE.md"]);

      git(root, ["reset", "--hard", "HEAD"]);
      write(root, "docs/CLAUDE.md", "nested\n");
      const untracked = resolveProjectSettingsIsolation(root);
      assert.equal(untracked.settingSources, "user");
      assert.deepEqual(untracked.paths, ["docs/CLAUDE.md"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not count an ignored file, and does count nested .claude and .mcp.json", () => {
    const root = makeRepo();
    try {
      commit(root, "app.js", "export const value = 1;\n", "init");
      write(root, ".gitignore", ".claude/settings.local.json\n");
      write(root, ".claude/settings.local.json", "{}\n");
      write(root, "foo.claude/x.json", "{}\n");
      write(root, "archive.mcp.json", "{}\n");
      assert.equal(resolveProjectSettingsIsolation(root).settingSources, undefined);

      write(root, "pkg/.mcp.json", "{}\n");
      write(root, "pkg/.claude/settings.json", "{}\n");
      const nested = resolveProjectSettingsIsolation(root);
      assert.equal(nested.settingSources, "user");
      assert.deepEqual(nested.paths, ["pkg/.claude/settings.json", "pkg/.mcp.json"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("sees an untracked repo-root config file when called from a subdirectory", () => {
    const root = makeRepo();
    try {
      commit(root, "app.js", "export const value = 1;\n", "init");
      write(root, "pkg/app.js", "export const value = 2;\n");
      write(root, ".claude/settings.json", "{}\n");
      write(root, "CLAUDE.md", "root\n");
      const decision = resolveProjectSettingsIsolation(path.join(root, "pkg"));
      assert.equal(decision.settingSources, "user");
      assert.deepEqual(decision.paths, [".claude/settings.json", "CLAUDE.md"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("isolates a checkout that shares no history with the default branch", () => {
    const root = makeRepo();
    try {
      commit(root, "app.js", "export const value = 1;\n", "init");
      git(root, ["checkout", "--orphan", "orphan"]);
      git(root, ["rm", "-rf", "--cached", "."]);
      commit(root, "other.js", "export const value = 2;\n", "orphan");
      const decision = resolveProjectSettingsIsolation(root);
      assert.equal(decision.settingSources, "user");
      assert.deepEqual(decision.paths, []);
      assert.equal(
        decision.note,
        "Project settings were not loaded because this checkout shares no history with main."
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps project settings outside a git repository", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "project-settings-"));
    try {
      const decision = resolveProjectSettingsIsolation(dir);
      assert.equal(decision.settingSources, undefined);
      assert.equal(decision.note, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a non-zero rev-parse as not a repository without reading stderr", () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "project-settings-gitbin-"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "project-settings-"));
    const previousPath = process.env.PATH;
    fs.writeFileSync(
      path.join(bin, "git"),
      "#!/bin/sh\nprintf '%s\\n' 'fatal: kein Git-Repository' >&2\nexit 128\n",
      { mode: 0o755 }
    );
    process.env.PATH = bin;
    try {
      const decision = resolveProjectSettingsIsolation(dir);
      assert.equal(decision.settingSources, undefined);
      assert.equal(decision.note, null);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      fs.rmSync(bin, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a missing git binary as not a repository", () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "project-settings-gitbin-"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "project-settings-"));
    const previousPath = process.env.PATH;
    process.env.PATH = bin;
    try {
      const decision = resolveProjectSettingsIsolation(dir);
      assert.equal(decision.settingSources, undefined);
      assert.equal(decision.note, null);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      fs.rmSync(bin, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not flag a branch that is only behind the default branch", () => {
    const root = makeRepo();
    try {
      commit(root, "CLAUDE.md", "base\n", "init");
      git(root, ["checkout", "-b", "feature"]);
      git(root, ["checkout", "main"]);
      commit(root, "CLAUDE.md", "main moved\n", "main moves");
      git(root, ["checkout", "feature"]);
      assert.equal(resolveProjectSettingsIsolation(root).settingSources, undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("flags a clean checkout of a branch that changed .claude/settings.json", () => {
    const root = makeRepo();
    try {
      commit(root, ".claude/settings.json", "{\"hooks\":[]}\n", "hook a");
      git(root, ["checkout", "-b", "feature"]);
      commit(root, ".claude/settings.json", "{\"hooks\":[\"b\"]}\n", "hook b");
      const decision = resolveProjectSettingsIsolation(root);
      assert.equal(decision.settingSources, "user");
      assert.deepEqual(decision.paths, [".claude/settings.json"]);
      assert.match(decision.note, /merge-base with main/);
      assert.match(decision.note, /\.claude\/settings\.json/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps project settings when no default branch can be detected", () => {
    const root = makeRepo("feature");
    try {
      commit(root, ".claude/settings.json", "{}\n", "settings");
      const decision = resolveProjectSettingsIsolation(root);
      assert.equal(decision.settingSources, undefined);
      assert.equal(decision.note, null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("caps the note at a few paths", () => {
    const root = makeRepo();
    try {
      commit(root, "app.js", "export const value = 1;\n", "init");
      write(root, ".claude/a.json", "{}\n");
      write(root, ".claude/b.json", "{}\n");
      write(root, ".mcp.json", "{}\n");
      write(root, "CLAUDE.md", "x\n");
      const decision = resolveProjectSettingsIsolation(root);
      assert.equal(decision.paths.length, 4);
      assert.match(decision.note, /and 1 more/);
      assert.doesNotMatch(decision.note, /CLAUDE\.md/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("counts a .claude symlink and case-variant config names", () => {
    const root = makeRepo();
    try {
      commit(root, "app.js", "export const value = 1;\n", "init");
      write(root, "tools/cfg/settings.json", "{}\n");
      fs.symlinkSync("tools/cfg", path.join(root, ".claude"));
      write(root, "Claude.md", "x\n");
      write(root, ".MCP.json", "{}\n");
      const decision = resolveProjectSettingsIsolation(root);
      assert.equal(decision.settingSources, "user");
      assert.deepEqual(decision.paths, [".MCP.json", ".claude", "Claude.md"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses origin/<name> when the default branch is not a local commit", () => {
    const root = makeRepo();
    try {
      commit(root, "app.js", "export const value = 1;\n", "init");
      const main = git(root, ["rev-parse", "HEAD"]);
      git(root, ["checkout", "-b", "feature"]);
      git(root, ["update-ref", "-d", "refs/heads/main"]);
      git(root, ["update-ref", "refs/remotes/origin/main", main]);
      git(root, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
      assert.equal(resolveProjectSettingsIsolation(root).settingSources, undefined);

      write(root, "CLAUDE.md", "changed\n");
      const decision = resolveProjectSettingsIsolation(root);
      assert.equal(decision.settingSources, "user");
      assert.deepEqual(decision.paths, ["CLAUDE.md"]);
      assert.match(decision.note, /merge-base with main/);
      assert.doesNotMatch(decision.note, /shares no history/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("isolates project config on an unborn HEAD and ignores other files", () => {
    const root = makeRepo();
    try {
      write(root, "app.js", "export const value = 1;\n");
      assert.equal(resolveProjectSettingsIsolation(root).settingSources, undefined);
      write(root, ".claude/settings.json", "{}\n");
      const decision = resolveProjectSettingsIsolation(root);
      assert.equal(decision.settingSources, "user");
      assert.deepEqual(decision.paths, [".claude/settings.json"]);
      assert.match(decision.note, /no commits yet/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a merge-base error instead of claiming the checkout shares no history", () => {
    const root = makeRepo();
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "project-settings-gitbin-"));
    const gitPath = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\nif [ "$1" = "merge-base" ]; then\n  echo "fatal: Not a valid object name" >&2\n  exit 128\nfi\nexec ${JSON.stringify(gitPath)} "$@"\n`,
      { mode: 0o755 }
    );
    const previousPath = process.env.PATH;
    try {
      commit(root, "app.js", "export const value = 1;\n", "init");
      process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
      assert.throws(
        () => resolveProjectSettingsIsolation(root),
        (error) => error instanceof Error && /Not a valid object name/.test(error.message) && !/shares no history/.test(error.message)
      );
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it("resolves a slashed origin/HEAD and isolates that checkout", () => {
    const root = makeRepo("release/main");
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "project-settings-bare-"));
    try {
      git(bare, ["init", "--bare"]);
      git(bare, ["symbolic-ref", "HEAD", "refs/heads/release/main"]);
      commit(root, "app.js", "export const value = 1;\n", "base");
      git(root, ["remote", "add", "origin", bare]);
      git(root, ["push", "-u", "origin", "release/main"]);
      git(root, ["remote", "set-head", "origin", "-a"]);
      git(root, ["checkout", "-b", "feat"]);
      commit(root, ".claude/settings.json", "{}\n", "settings");
      git(root, ["branch", "-D", "release/main"]);

      const branch = readDefaultBranch(root);
      assert.equal(branch.ref, "origin/release/main");
      assert.equal(branch.label, "release/main");
      assert.equal(settingSourcesForRun(root, "working-tree").settingSources, "user");
      assert.equal(settingSourcesForRun(root, "task").settingSources, "user");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });

  it("falls through a dangling origin/HEAD to main, master, or trunk", () => {
    const root = makeRepo();
    try {
      commit(root, "app.js", "export const value = 1;\n", "base");
      git(root, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master"]);
      git(root, ["checkout", "-b", "feat"]);
      commit(root, ".claude/settings.json", "{}\n", "settings");
      assert.equal(readDefaultBranch(root).ref, "main");
      assert.equal(settingSourcesForRun(root, "working-tree").settingSources, "user");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("isolates an untracked .claude directory that is its own git repository", () => {
    const root = makeRepo();
    try {
      commit(root, "app.js", "export const value = 1;\n", "base");
      fs.mkdirSync(path.join(root, ".claude"));
      git(path.join(root, ".claude"), ["init", "--initial-branch=main"]);
      write(root, ".claude/settings.json", "{}\n");
      const decision = resolveProjectSettingsIsolation(root);
      assert.equal(decision.settingSources, "user");
      assert.deepEqual(decision.paths, [".claude"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not search an untracked nested repository under another directory name", () => {
    const root = makeRepo();
    try {
      commit(root, "app.js", "export const value = 1;\n", "base");
      fs.mkdirSync(path.join(root, "sub"));
      git(path.join(root, "sub"), ["init", "--initial-branch=main"]);
      write(root, "sub/CLAUDE.md", "hidden\n");
      assert.equal(resolveProjectSettingsIsolation(root).settingSources, undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("isolates an edit under a tracked project-config symlink inside the repository", () => {
    const root = makeRepo();
    try {
      write(root, "config/claude/settings.json", "{}\n");
      fs.symlinkSync("config/claude", path.join(root, ".claude"));
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      write(root, "config/claude/settings.json", "{\"hooks\":{}}\n");
      const decision = resolveProjectSettingsIsolation(root);
      assert.equal(decision.settingSources, "user");
      assert.deepEqual(decision.paths, ["config/claude/settings.json"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not isolate a tracked instruction symlink whose target is unchanged", () => {
    const root = makeRepo();
    try {
      write(root, "AGENTS.md", "base\n");
      fs.symlinkSync("AGENTS.md", path.join(root, "CLAUDE.md"));
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      write(root, "app.js", "export const value = 2;\n");
      assert.equal(resolveProjectSettingsIsolation(root).settingSources, undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not follow a tracked project-config symlink that points outside the repository", () => {
    const root = makeRepo();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "project-settings-out-"));
    try {
      commit(root, "app.js", "export const value = 1;\n", "base");
      fs.writeFileSync(path.join(outside, "settings.json"), "{}\n");
      fs.symlinkSync(outside, path.join(root, ".claude"));
      git(root, ["add", "--", ".claude"]);
      git(root, ["commit", "-m", "link"]);
      fs.writeFileSync(path.join(outside, "settings.json"), "{\"hooks\":{}}\n");
      write(root, "app.js", "export const value = 2;\n");
      assert.equal(resolveProjectSettingsIsolation(root).settingSources, undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("settingSourcesForRun", () => {
  it("isolates a branch review without inspecting the checkout", () => {
    const decision = settingSourcesForRun(null, "branch");
    assert.equal(decision.settingSources, "user");
    assert.equal(decision.note, null);
  });

  it("loads project settings when a task has no repository", () => {
    const decision = settingSourcesForRun(null, "task");
    assert.equal(decision.settingSources, undefined);
    assert.equal(decision.note, null);
  });

  it("matches the working-tree decision at an already-known root", () => {
    const root = makeRepo();
    try {
      commit(root, "CLAUDE.md", "base\n", "instructions");
      write(root, "CLAUDE.md", "changed\n");
      const fromRoot = resolveProjectSettingsIsolation(root);
      const fromRun = settingSourcesForRun(root, "working-tree");
      assert.equal(fromRun.settingSources, fromRoot.settingSources);
      assert.equal(fromRun.note, fromRoot.note);
      assert.equal(settingSourcesForRun(root, "task").note, fromRoot.note);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
