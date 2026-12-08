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
  }
});

test("the test process ignores system git config and never prompts", () => {
  assert.equal(process.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(process.env.GIT_TERMINAL_PROMPT, "0");
});
