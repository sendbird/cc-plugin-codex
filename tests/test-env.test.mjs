/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { createChildEnv } from "./support/child-env.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Tests run Codex under a throwaway HOME. Without the preload, Codex's
// marketplace git picks up a system credential helper and macOS opens a
// "Keychain Not Found" prompt for every spawned Codex.
test("every node --test script preloads the no-system-git guard", () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  const testScripts = Object.entries(scripts).filter(([, command]) => /\bnode\b.*--test\b/.test(command));
  assert.ok(testScripts.length > 0);
  for (const [name, command] of testScripts) {
    assert.match(command, /--import \.\/tests\/support\/no-system-git\.mjs/, `${name} must preload no-system-git.mjs`);
    assert.match(command, /--import \.\/tests\/support\/track-test-children\.mjs/, `${name} must preload track-test-children.mjs`);
  }
});

test("the test process ignores system git config and never prompts", () => {
  assert.equal(process.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(process.env.GIT_TERMINAL_PROMPT, "0");
});

test("the marketplace snapshot list matches package.json files", () => {
  const pkgFiles = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")
  ).files;
  const workflow = fs.readFileSync(
    path.join(PROJECT_ROOT, ".github/workflows/update-marketplace.yml"),
    "utf8"
  );
  const match = workflow.match(/for entry in \\\r?\n([\s\S]*?)\r?\n[ \t]+do\b/);
  assert.ok(match, "update-marketplace.yml keeps an explicit snapshot file list");
  const listed = match[1]
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\\$/, "").trim())
    .filter(Boolean);
  assert.deepEqual(listed, pkgFiles);
});

test("spawned test children keep an allowlist and drop host Claude markers", () => {
  const previous = {
    CLAUDECODE: process.env.CLAUDECODE,
    CLAUDE_CODE_ENTRYPOINT: process.env.CLAUDE_CODE_ENTRYPOINT,
  };
  process.env.CLAUDECODE = "1";
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  try {
    const env = createChildEnv({ HOME: "/tmp/child-home" });
    assert.equal(env.CLAUDECODE, undefined);
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
    assert.equal(env.HOME, "/tmp/child-home");
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(env.GIT_TERMINAL_PROMPT, "0");
    assert.equal(env.PATH, process.env.PATH);
    if (process.env.TMPDIR) assert.equal(env.TMPDIR, process.env.TMPDIR);
  } finally {
    if (previous.CLAUDECODE === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = previous.CLAUDECODE;
    if (previous.CLAUDE_CODE_ENTRYPOINT === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT;
    else process.env.CLAUDE_CODE_ENTRYPOINT = previous.CLAUDE_CODE_ENTRYPOINT;
  }
});
