/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
// Child env for e2e and integration spawns. Host vars such as CLAUDECODE must
// not leak in, or Codex treats the run as a nested Claude Code session.
import process from "node:process";

const COPIED_KEYS = [
  "PATH",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
];

export function createChildEnv(overrides = {}) {
  const env = {};
  for (const key of COPIED_KEYS) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (value && (key === "LANG" || key.startsWith("LC_"))) env[key] = value;
  }
  // Same values as tests/support/no-system-git.mjs. Set here because this
  // helper does not spread process.env.
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  return { ...env, ...overrides };
}
