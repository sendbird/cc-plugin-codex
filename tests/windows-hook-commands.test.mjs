/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const HOOKS = JSON.parse(
  fs.readFileSync(path.join(PROJECT_ROOT, "hooks", "hooks.json"), "utf8")
);

function hookCommands() {
  const commands = [];
  for (const [eventName, groups] of Object.entries(HOOKS.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks ?? []) {
        commands.push({ eventName, ...hook });
      }
    }
  }
  return commands;
}

function hookEnv(pluginRoot) {
  return {
    ...process.env,
    PLUGIN_ROOT: pluginRoot,
  };
}

function runCommand(command, input, pluginRoot) {
  const env = hookEnv(pluginRoot);
  if (process.platform === "win32") {
    return spawnSync(process.env.COMSPEC || "cmd.exe", ["/C", `"${command}"`], {
      input,
      encoding: "utf8",
      env,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync("sh", ["-c", command], {
    input,
    encoding: "utf8",
    env,
  });
}

describe("windows hook commands", () => {
  it("keeps POSIX commands and adds a shell-variable-free Windows command", () => {
    const commands = hookCommands();
    assert.equal(commands.length, 4);
    for (const hook of commands) {
      assert.match(hook.command, /^node "\$PLUGIN_ROOT\/hooks\/.+\.mjs"$/);
      assert.equal(typeof hook.commandWindows, "string");
      assert.doesNotMatch(hook.commandWindows, /\$|%/);
      assert.match(
        hook.commandWindows,
        /^node -e "import\(require\('url'\)\.pathToFileURL\(require\('path'\)\.join\(process\.env\.PLUGIN_ROOT,'hooks','[^']+\.mjs'\)\)\)"$/
      );
    }
  });

  it("runs each Windows command with PLUGIN_ROOT set", () => {
    for (const hook of hookCommands()) {
      const input = JSON.stringify({ hook_event_name: hook.eventName, cwd: PROJECT_ROOT });
      const result = runCommand(hook.commandWindows, input, PROJECT_ROOT);
      assert.equal(
        result.status,
        0,
        `${hook.eventName} stderr=${result.stderr}`
      );
      assert.doesNotMatch(result.stderr ?? "", /Cannot find module/);
    }
  });

  it("fails the Windows command when PLUGIN_ROOT does not contain the hook", () => {
    const hook = hookCommands()[0];
    const result = runCommand(hook.commandWindows, "{}", path.dirname(PROJECT_ROOT));
    assert.notEqual(result.status, 0);
  });

  it("runs each Windows command through cmd.exe and PowerShell", { skip: process.platform !== "win32" }, () => {
    for (const hook of hookCommands()) {
      const input = JSON.stringify({ hook_event_name: hook.eventName, cwd: PROJECT_ROOT });
      const env = {
        ...process.env,
        PLUGIN_ROOT: PROJECT_ROOT,
      };
      const cmd = spawnSync(
        process.env.COMSPEC || "cmd.exe",
        ["/C", `"${hook.commandWindows}"`],
        {
          input,
          encoding: "utf8",
          env,
          windowsVerbatimArguments: true,
        }
      );
      assert.equal(cmd.status, 0, `cmd ${hook.eventName} stderr=${cmd.stderr}`);

      const powershell = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `${hook.commandWindows}\nif ($?) { exit 0 }\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nexit 1`,
        ],
        {
          input,
          encoding: "utf8",
          env,
        }
      );
      assert.equal(
        powershell.status,
        0,
        `powershell ${hook.eventName} stderr=${powershell.stderr}`
      );
    }
  });
});
