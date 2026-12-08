/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
// Install and update against a git marketplace served over HTTP. Update holds
// info/refs past the old 15s app-server timeout. The upgrade RPC waits that
// out and still installs the new head. The auto-upgrade race left
// marketplace.json missing.
// The installer is spawned, not spawnSync: this process also serves the git
// remote, and spawnSync would block that server until git gave up.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createChildEnv } from "../support/child-env.mjs";

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const INSTALLER = path.join(PROJECT_ROOT, "scripts", "installer-cli.mjs");
// One shared deadline, longer than the old 15s upgrade timeout and inside the
// 120s timeout. Later info/refs in the same update are not stalled again.
const STALL_MS = 20_000;
const MARKER = "plugins/cc/MARKER";

function codexAvailable() {
  const result = spawnSync("codex", ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return result.status === 0;
}

function gitEnv(home) {
  return createChildEnv({
    HOME: home,
    USERPROFILE: home,
    GIT_AUTHOR_NAME: "Codex Test",
    GIT_AUTHOR_EMAIL: "codex@example.com",
    GIT_COMMITTER_NAME: "Codex Test",
    GIT_COMMITTER_EMAIL: "codex@example.com",
  });
}

function git(cwd, home, args) {
  const result = spawnSync("git", args, {
    cwd,
    env: gitEnv(home),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
}

function filesNamed(dir, name, found = []) {
  if (!fs.existsSync(dir)) {
    return found;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      filesNamed(full, name, found);
    } else if (entry.name === name) {
      found.push(full);
    }
  }
  return found;
}

function startGitServer(rootDir) {
  let stallUntil = 0;
  const root = path.resolve(rootDir);
  const server = http.createServer((request, response) => {
    request.on("end", () => {
      const url = new URL(request.url, "http://127.0.0.1");
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      const filePath = path.resolve(root, relative);
      if (filePath !== root && !filePath.startsWith(`${root}${path.sep}`)) {
        response.writeHead(403);
        response.end();
        return;
      }
      const wait =
        url.pathname.includes("/info/refs") ? Math.max(0, stallUntil - Date.now()) : 0;
      setTimeout(() => {
        fs.readFile(filePath, (error, data) => {
          if (error) {
            response.writeHead(404);
            response.end();
            return;
          }
          response.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": data.length,
          });
          response.end(data);
        });
      }, wait);
    });
    request.resume();
  });
  return {
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          resolve(server.address().port);
        });
      });
    },
    arm() {
      stallUntil = Date.now() + STALL_MS;
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function writeMarketplace(repoDir, marker) {
  const pluginDir = path.join(repoDir, "plugins", "cc");
  fs.mkdirSync(path.join(repoDir, ".agents", "plugins"), { recursive: true });
  fs.mkdirSync(path.join(pluginDir, ".codex-plugin"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".agents", "plugins", "marketplace.json"),
    `${JSON.stringify({
      name: "sendbird",
      plugins: [
        {
          name: "cc",
          source: { source: "local", path: "./plugins/cc" },
        },
      ],
    })}\n`
  );
  fs.writeFileSync(
    path.join(pluginDir, ".codex-plugin", "plugin.json"),
    `${JSON.stringify({ name: "cc", version: "0.0.1" })}\n`
  );
  fs.writeFileSync(path.join(repoDir, MARKER), marker);
}

function publish(repoDir, bareDir, home) {
  git(bareDir, home, ["--git-dir", bareDir, "fetch", repoDir, "main:main"]);
  git(bareDir, home, ["--git-dir", bareDir, "update-server-info"]);
}

function runInstaller(env, command) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INSTALLER, command], {
      cwd: PROJECT_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, 60_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

describe("git marketplace over delayed HTTP", () => {
  it(
    "installs commit 1, then updates to commit 2",
    {
      timeout: 120_000,
    },
    async (t) => {
      if (!codexAvailable()) {
        if (process.env.CI) {
          assert.fail("codex CLI is not available in this CI environment");
        }
        t.skip("codex CLI is not available in this environment");
        return;
      }

      const scratch = fs.mkdtempSync(path.join(os.homedir(), "cc-market-"));
      const home = path.join(scratch, "home");
      const repoDir = path.join(scratch, "repo");
      const bareDir = path.join(scratch, "remote.git");
      const emptyGitconfig = path.join(scratch, "empty.gitconfig");
      const server = startGitServer(scratch);
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(emptyGitconfig, "");

      try {
        git(repoDir, home, ["init", "--initial-branch=main"]);
        git(repoDir, home, ["config", "user.name", "Codex Test"]);
        git(repoDir, home, ["config", "user.email", "codex@example.com"]);
        writeMarketplace(repoDir, "one\n");
        git(repoDir, home, ["add", "."]);
        git(repoDir, home, ["commit", "-m", "commit 1"]);
        git(scratch, home, ["clone", "--bare", repoDir, bareDir]);
        git(bareDir, home, ["--git-dir", bareDir, "update-server-info"]);

        const port = await server.listen();
        const source = `http://127.0.0.1:${port}/remote.git`;
        const env = createChildEnv({
          HOME: home,
          USERPROFILE: home,
          CODEX_HOME: path.join(home, ".codex"),
          GIT_CONFIG_GLOBAL: emptyGitconfig,
          CC_PLUGIN_CODEX_MARKETPLACE_SOURCE: source,
          CC_PLUGIN_CODEX_MARKETPLACE_NAME: "sendbird",
        });

        const install = await runInstaller(env, "install");
        assert.equal(install.status, 0, install.stderr || install.stdout || "install failed");
        const codexHome = path.join(home, ".codex");
        const installedMarkers = filesNamed(codexHome, "MARKER");
        assert.ok(installedMarkers.length > 0, "install should copy the marketplace marker");
        assert.ok(
          installedMarkers.every((file) => fs.readFileSync(file, "utf8") === "one\n"),
          installedMarkers.map((file) => `${file}=${fs.readFileSync(file, "utf8")}`).join("\n")
        );

        writeMarketplace(repoDir, "two\n");
        git(repoDir, home, ["add", MARKER]);
        git(repoDir, home, ["commit", "-m", "commit 2"]);
        publish(repoDir, bareDir, home);
        server.arm();

        const update = await runInstaller(env, "update");
        assert.equal(update.status, 0, update.stderr || update.stdout || "update failed");
        assert.doesNotMatch(update.stderr, /unable to refresh marketplace|failed to copy plugin file/);
        const updatedMarkers = filesNamed(codexHome, "MARKER");
        assert.ok(updatedMarkers.length > 0, "update should copy the marketplace marker");
        assert.ok(
          updatedMarkers.every((file) => fs.readFileSync(file, "utf8") === "two\n"),
          updatedMarkers.map((file) => `${file}=${fs.readFileSync(file, "utf8")}`).join("\n")
        );
        const marketplaceFiles = filesNamed(codexHome, "marketplace.json");
        assert.ok(marketplaceFiles.length > 0, "update should leave marketplace.json in place");
        assert.equal(JSON.parse(fs.readFileSync(marketplaceFiles[0], "utf8")).name, "sendbird");
      } finally {
        await server.close();
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }
  );
});
