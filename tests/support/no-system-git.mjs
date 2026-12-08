/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
// Preloaded by every test script with `node --import`. Tests run Codex under a
// throwaway HOME, and Codex runs git for its bundled marketplace. Without this,
// git picks up a system credential helper such as macOS osxkeychain, which
// opens a "Keychain Not Found" prompt for the throwaway HOME on every run.
import process from "node:process";

process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_TERMINAL_PROMPT = "0";
