/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from "node:child_process";
import readline from "node:readline";
import process from "node:process";

const CLIENT_INFO = {
  name: "cc-plugin-codex-installer",
  version: "1.0.0",
};
const DEFAULT_TIMEOUT_MS = 15000;
const APP_SERVER_REAP_GRACE_MS = 2000;
const APP_SERVER_REAP_KILL_WAIT_MS = 500;
const APP_SERVER_TIMEOUT_CODE = "ETIMEDOUT";
const APP_SERVER_EXIT_CODE = "APP_SERVER_EXIT";
const UNAVAILABLE_CODES = new Set([
  "EPERM",
  "EACCES",
  APP_SERVER_TIMEOUT_CODE,
  APP_SERVER_EXIT_CODE,
]);

function withCode(error, code) {
  return Object.assign(error, { code });
}

function failedToStart(executable, error) {
  const wrapped = new Error(
    `Failed to start ${executable}: ${
      error instanceof Error ? error.message : String(error)
    }`
  );
  const code =
    error && typeof error === "object" && "code" in error ? error.code : undefined;
  return typeof code === "string" && code ? withCode(wrapped, code) : wrapped;
}

export function isCodexAppServerUnavailable(error) {
  return Boolean(error && UNAVAILABLE_CODES.has(error.code));
}

function resolveAppServerCommand() {
  const executable = process.env.CC_PLUGIN_CODEX_EXECUTABLE || "codex";
  const rawArgs = process.env.CC_PLUGIN_CODEX_APP_SERVER_ARGS_JSON;

  if (!rawArgs) {
    return { executable, args: ["app-server"] };
  }

  let args;
  try {
    args = JSON.parse(rawArgs);
  } catch (error) {
    throw new Error(
      `Invalid CC_PLUGIN_CODEX_APP_SERVER_ARGS_JSON: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  if (!Array.isArray(args) || args.some((value) => typeof value !== "string")) {
    throw new Error(
      "CC_PLUGIN_CODEX_APP_SERVER_ARGS_JSON must be a JSON array of strings."
    );
  }

  return { executable, args };
}

export async function callCodexAppServer({
  cwd,
  method,
  params,
  timeoutMs: timeoutOverride = undefined,
  configOverrides = [],
}) {
  const { executable, args } = resolveAppServerCommand();
  // -c is process-local. Callers use it to suppress Codex startup work for one RPC.
  for (const override of configOverrides) {
    args.push("-c", override);
  }
  const timeoutMs = Number.isFinite(timeoutOverride)
    ? timeoutOverride
    : Number.parseInt(
        process.env.CC_PLUGIN_CODEX_APP_SERVER_TIMEOUT_MS ?? `${DEFAULT_TIMEOUT_MS}`,
        10
      );

  return await new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      // spawn EPERM can throw before the error event, which drops error.code.
      child = spawn(executable, args, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      throw failedToStart(executable, error);
    }

    const lines = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });

    let settled = false;
    let stderr = "";
    const timeoutHandle = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          finish(
            rejectPromise,
            withCode(
              new Error(
                `${executable} app-server timed out waiting for ${method} after ${timeoutMs}ms`
              ),
              APP_SERVER_TIMEOUT_CODE
            )
          );
        }, timeoutMs)
      : null;

    function cleanup() {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      lines.close();
      child.stdin.end();
      if (!child.killed && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
    }

    function finish(handler, value) {
      if (settled) {
        return;
      }
      settled = true;

      let delivered = false;
      let killTimer = null;
      let giveUpTimer = null;

      function clearReapTimers() {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (giveUpTimer) {
          clearTimeout(giveUpTimer);
          giveUpTimer = null;
        }
      }

      function deliver() {
        if (delivered) {
          return;
        }
        delivered = true;
        clearReapTimers();
        handler(value);
      }

      function alreadyGone() {
        return child.exitCode != null || child.signalCode != null || child.pid == null;
      }

      // Register before SIGTERM. A child that exits between the signal and
      // once("exit") would otherwise leave this call waiting forever.
      const onExit = () => deliver();
      child.once("exit", onExit);
      if (alreadyGone()) {
        child.removeListener("exit", onExit);
        cleanup();
        deliver();
        return;
      }

      killTimer = setTimeout(() => {
        killTimer = null;
        if (delivered) {
          return;
        }
        if (!alreadyGone()) {
          try {
            // SIGKILL cannot be caught. On Windows this terminates too.
            child.kill("SIGKILL");
          } catch {
            // Exited between the check and the signal.
          }
        }
        giveUpTimer = setTimeout(() => {
          giveUpTimer = null;
          deliver();
        }, APP_SERVER_REAP_KILL_WAIT_MS);
      }, APP_SERVER_REAP_GRACE_MS);

      cleanup();
    }

    function writeMessage(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    child.stdin.on("error", (error) => {
      finish(
        rejectPromise,
        new Error(`Failed to write to ${executable} app-server stdin: ${error.message}`)
      );
    });

    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    child.on("error", (error) => {
      finish(rejectPromise, failedToStart(executable, error));
    });

    child.on("exit", (code, signal) => {
      if (settled) {
        return;
      }

      const suffix = stderr.trim() ? `\n${stderr.trim()}` : "";
      finish(
        rejectPromise,
        withCode(
          new Error(
            `${executable} app-server exited before responding to ${method} ` +
              `(code=${code}, signal=${signal})${suffix}`
          ),
          APP_SERVER_EXIT_CODE
        )
      );
    });

    lines.on("line", (line) => {
      if (!line.trim()) {
        return;
      }

      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }

      if (message.id === 1) {
        writeMessage({
          jsonrpc: "2.0",
          id: 2,
          method,
          params,
        });
        return;
      }

      if (message.id !== 2) {
        return;
      }

      if (message.error) {
        const suffix = stderr.trim() ? `\n${stderr.trim()}` : "";
        finish(
          rejectPromise,
          new Error(
            `Codex app-server ${method} failed: ${JSON.stringify(message.error)}${suffix}`
          )
        );
        return;
      }

      finish(resolvePromise, message.result);
    });

    writeMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        clientInfo: CLIENT_INFO,
        capabilities: {
          experimentalApi: true,
          optOutNotificationMethods: [],
        },
      },
    });
  });
}
