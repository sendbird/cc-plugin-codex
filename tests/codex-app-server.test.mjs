/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  callCodexAppServer,
  isCodexAppServerUnavailable,
} from "../scripts/lib/codex-app-server.mjs";

const tempRoots = [];

afterEach(() => {
  delete process.env.CC_PLUGIN_CODEX_EXECUTABLE;
  delete process.env.CC_PLUGIN_CODEX_APP_SERVER_ARGS_JSON;
  delete process.env.CC_PLUGIN_CODEX_APP_SERVER_TIMEOUT_MS;
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function tempDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-app-server-"));
  tempRoots.push(root);
  return root;
}

describe("codex app-server start errors", () => {
  it("keeps ENOENT off the unavailable set", async () => {
    const root = tempDir();
    process.env.CC_PLUGIN_CODEX_EXECUTABLE = path.join(root, "missing");
    await assert.rejects(
      () => callCodexAppServer({ cwd: root, method: "config/read", params: {} }),
      (error) => {
        assert.equal(error.code, "ENOENT");
        assert.match(error.message, /^Failed to start /);
        assert.equal(isCodexAppServerUnavailable(error), false);
        return true;
      }
    );
  });

  it("copies EACCES from a non-executable file", { skip: process.platform === "win32" }, async () => {
    const root = tempDir();
    const denied = path.join(root, "denied");
    fs.writeFileSync(denied, "#!/bin/sh\nexit 0\n", "utf8");
    fs.chmodSync(denied, 0o644);
    process.env.CC_PLUGIN_CODEX_EXECUTABLE = denied;
    await assert.rejects(
      () => callCodexAppServer({ cwd: root, method: "config/read", params: {} }),
      (error) => {
        assert.equal(error.code, "EACCES");
        assert.match(error.message, /^Failed to start /);
        assert.equal(isCodexAppServerUnavailable(error), true);
        return true;
      }
    );
  });

  it("marks an early exit as unavailable without hiding the message", async () => {
    const root = tempDir();
    const server = path.join(root, "exit.mjs");
    fs.writeFileSync(server, "process.exit(1);\n", "utf8");
    process.env.CC_PLUGIN_CODEX_EXECUTABLE = process.execPath;
    process.env.CC_PLUGIN_CODEX_APP_SERVER_ARGS_JSON = JSON.stringify([server]);
    await assert.rejects(
      () => callCodexAppServer({ cwd: root, method: "config/read", params: {} }),
      (error) => {
        assert.equal(error.code, "APP_SERVER_EXIT");
        assert.match(error.message, /exited before responding/);
        assert.equal(isCodexAppServerUnavailable(error), true);
        return true;
      }
    );
  });

  it("marks a timeout as unavailable without hiding the message", async () => {
    const root = tempDir();
    const server = path.join(root, "hang.mjs");
    fs.writeFileSync(server, "setInterval(() => {}, 1000);\n", "utf8");
    process.env.CC_PLUGIN_CODEX_EXECUTABLE = process.execPath;
    process.env.CC_PLUGIN_CODEX_APP_SERVER_ARGS_JSON = JSON.stringify([server]);
    process.env.CC_PLUGIN_CODEX_APP_SERVER_TIMEOUT_MS = "200";
    await assert.rejects(
      () => callCodexAppServer({ cwd: root, method: "config/read", params: {} }),
      (error) => {
        assert.equal(error.code, "ETIMEDOUT");
        assert.match(error.message, /timed out waiting/);
        assert.equal(isCodexAppServerUnavailable(error), true);
        return true;
      }
    );
  });

  it("treats a synchronous spawn EPERM code as unavailable", () => {
    const error = new Error("Failed to start codex: spawn EPERM");
    error.code = "EPERM";
    assert.equal(isCodexAppServerUnavailable(error), true);
  });
});
