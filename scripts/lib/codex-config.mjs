/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { callCodexAppServer } from "./codex-app-server.mjs";
import { samePath } from "./codex-paths.mjs";

const REQUIRED_NATIVE_HOOK_FEATURES = ["hooks"];
// Upstream Codex retired these feature flags; `codex_hooks` became `hooks` and
// `plugin_hooks` folded into it. Leaving them set keeps dead keys in user config.
const OBSOLETE_NATIVE_HOOK_FEATURES = ["codex_hooks", "plugin_hooks"];
const WRITABLE_ROOTS_KEY = "sandbox_workspace_write.writable_roots";
const MAX_CONFIG_WRITE_ATTEMPTS = 3;

function validPathStrings(paths) {
  return paths.filter(
    (value) => typeof value === "string" && value.trim() !== ""
  );
}

function includesPath(paths, candidate) {
  return validPathStrings(paths).some((value) => samePath(value, candidate));
}

function uniquePaths(paths) {
  const validPaths = validPathStrings(paths);
  return validPaths.filter(
    (candidate, index) =>
      !validPaths
        .slice(0, index)
        .some((previous) => samePath(previous, candidate))
  );
}

function selectWritableUserLayer(layers) {
  const userLayers = (layers ?? []).filter((layer) => layer?.name?.type === "user");
  return (
    userLayers.find(
      (layer) =>
        layer.name.profile != null &&
        Array.isArray(layer?.config?.sandbox_workspace_write?.writable_roots)
    ) ??
    userLayers.find(
      (layer) => layer.name.profile === null || layer.name.profile === undefined
    ) ??
    null
  );
}

async function readCodexConfig(cwd, includeLayers) {
  return callCodexAppServer({
    cwd,
    method: "config/read",
    params: {
      includeLayers,
      cwd,
    },
  });
}

export async function ensureCodexWritableRoots(cwd, writableRoots) {
  const requestedRoots = uniquePaths(writableRoots);
  if (requestedRoots.length === 0) {
    return false;
  }

  for (let attempt = 0; attempt < MAX_CONFIG_WRITE_ATTEMPTS; attempt++) {
    const response = await readCodexConfig(cwd, true);
    const effectiveRoots = Array.isArray(
      response?.config?.sandbox_workspace_write?.writable_roots
    )
      ? response.config.sandbox_workspace_write.writable_roots
      : [];
    const userLayer = selectWritableUserLayer(response?.layers);
    const userRoots = Array.isArray(
      userLayer?.config?.sandbox_workspace_write?.writable_roots
    )
      ? userLayer.config.sandbox_workspace_write.writable_roots
      : [];
    const persisted = requestedRoots.every((root) => includesPath(userRoots, root));
    const effective = requestedRoots.every((root) => includesPath(effectiveRoots, root));
    if (persisted && effective) {
      return false;
    }
    if (persisted) {
      throw new Error(
        "Plugin data roots are present in user config but are overridden by a higher-precedence Codex config layer."
      );
    }

    try {
      await callCodexAppServer({
        cwd,
        method: "config/batchWrite",
        params: {
          edits: [
            {
              keyPath: WRITABLE_ROOTS_KEY,
              value: uniquePaths([...userRoots, ...requestedRoots]),
              mergeStrategy: "replace",
            },
          ],
          filePath: userLayer?.name?.file ?? null,
          expectedVersion: userLayer?.version ?? null,
          reloadUserConfig: true,
        },
      });
      const verifiedResponse = await readCodexConfig(cwd, false);
      const verifiedRoots = Array.isArray(
        verifiedResponse?.config?.sandbox_workspace_write?.writable_roots
      )
        ? verifiedResponse.config.sandbox_workspace_write.writable_roots
        : [];
      if (!requestedRoots.every((root) => includesPath(verifiedRoots, root))) {
        throw new Error(
          "Codex accepted the user-config update, but a higher-precedence config layer still overrides the required plugin data roots."
        );
      }
      return true;
    } catch (error) {
      const conflict =
        /ConfigVersionConflict|modified since last read/i.test(
          error instanceof Error ? error.message : String(error)
        );
      if (!conflict || attempt === MAX_CONFIG_WRITE_ATTEMPTS - 1) {
        throw error;
      }
    }
  }
  return false;
}

export async function ensureCodexWritableRoot(cwd, writableRoot) {
  return ensureCodexWritableRoots(cwd, [writableRoot]);
}

export async function removeCodexWritableRoots(cwd, writableRoots) {
  const requestedRoots = uniquePaths(writableRoots);
  if (requestedRoots.length === 0) {
    return false;
  }

  for (let attempt = 0; attempt < MAX_CONFIG_WRITE_ATTEMPTS; attempt++) {
    const response = await readCodexConfig(cwd, true);
    const userLayer = selectWritableUserLayer(response?.layers);
    const userRoots = Array.isArray(
      userLayer?.config?.sandbox_workspace_write?.writable_roots
    )
      ? validPathStrings(
          userLayer.config.sandbox_workspace_write.writable_roots
        )
      : [];
    const nextRoots = userRoots.filter(
      (candidate) =>
        !requestedRoots.some((requested) => samePath(candidate, requested))
    );
    if (nextRoots.length === userRoots.length) {
      return false;
    }

    try {
      await callCodexAppServer({
        cwd,
        method: "config/batchWrite",
        params: {
          edits: [
            {
              keyPath: WRITABLE_ROOTS_KEY,
              value: nextRoots,
              mergeStrategy: "replace",
            },
          ],
          filePath: userLayer?.name?.file ?? null,
          expectedVersion: userLayer?.version ?? null,
          reloadUserConfig: true,
        },
      });
      return true;
    } catch (error) {
      const conflict =
        /ConfigVersionConflict|modified since last read/i.test(
          error instanceof Error ? error.message : String(error)
        );
      if (!conflict || attempt === MAX_CONFIG_WRITE_ATTEMPTS - 1) {
        throw error;
      }
    }
  }
  return false;
}

const TOML_KEY = String.raw`(?:[A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*')`;
const TOML_KEY_PATH = String.raw`${TOML_KEY}(?:\s*\.\s*${TOML_KEY})*`;
const TOML_HEADER = new RegExp(String.raw`^\s*(\[\[?)\s*(${TOML_KEY_PATH})\s*\]`);
const TOML_ASSIGNMENT = new RegExp(String.raw`^\s*(${TOML_KEY_PATH})\s*=`);

function splitTomlKeyPath(keyPath) {
  return keyPath
    .match(new RegExp(TOML_KEY, "g"))
    .map((key) => (/^["']/.test(key) ? key.slice(1, -1) : key));
}

// Find where each table header and key starts and ends, so that text inside
// multi-line strings and arrays is never read as one.
function readTomlStatements(lines) {
  const statements = [];
  let quote = null;
  let depth = 0;
  let table = [];
  let current = null;

  lines.forEach((line, index) => {
    const startsStatement = !quote && depth === 0;
    let commentAt = line.length;
    let position = 0;
    while (position < line.length) {
      if (quote) {
        const end = quote === '"""' ? /\\.|"{3,}/g : /'{3,}/g;
        end.lastIndex = position;
        let match = end.exec(line);
        while (match?.[0].startsWith("\\")) match = end.exec(line);
        if (!match) break;
        quote = null;
        position = end.lastIndex;
        continue;
      }
      const token = /"""|'''|"(?:\\.|[^"\\])*"|'[^']*'|#|[[\]{}]/g;
      token.lastIndex = position;
      const match = token.exec(line);
      if (!match) break;
      position = token.lastIndex;
      if (match[0] === "#") {
        commentAt = match.index;
        break;
      }
      if (match[0] === '"""' || match[0] === "'''") quote = match[0];
      else if (match[0] === "[" || match[0] === "{") depth++;
      else if (match[0] === "]" || match[0] === "}") depth--;
    }

    if (startsStatement) {
      const header = line.match(TOML_HEADER);
      const assignment = header ? null : line.match(TOML_ASSIGNMENT);
      current = null;
      if (header) {
        table = splitTomlKeyPath(header[2]);
        current = { header: header[1], table, path: table, start: index };
      } else if (assignment) {
        const path = [...table, ...splitTomlKeyPath(assignment[1])];
        const valueAt = assignment[0].length;
        current = { table, path, start: index, valueAt, commentAt };
        current.value = line.slice(valueAt, commentAt).trim();
      }
      if (current) statements.push(current);
    } else if (current && !current.header) {
      current.value += ` ${line.slice(0, commentAt).trim()}`;
    }
    if (current) current.end = index;
  });

  return { statements, unterminated: Boolean(quote) || depth !== 0 };
}

function inlineTableEnablesHooks(value) {
  let text = value.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "0");
  const nested = /(?<=\{.*)\{[^{}]*\}/g;
  while (nested.test(text)) text = text.replace(nested, "0");
  return /^\{(?:.*,)?\s*hooks\s*=\s*true\s*[,}]/.test(text);
}

function unsafeConfigError(reason) {
  return new Error(
    `Cannot enable Codex hooks because ${reason} in Codex config.toml. ` +
      "The file was not changed. Fix it so that features.hooks = true, then rerun."
  );
}

export function ensureNativePluginHooksEnabled(content) {
  const text = String(content ?? "").replace(/\s*$/, "");
  const cr = String(content ?? "").includes("\r\n") ? "\r" : "";
  const lines = text ? `${text}${cr}`.split("\n") : [];
  const { statements, unterminated } = readTomlStatements(lines);
  const unchanged = { changed: false, content: `${text}${cr}\n` };
  if (unterminated) {
    throw unsafeConfigError("a string or bracket is not closed");
  }

  const features = statements.filter((entry) => entry.path[0] === "features");
  const headers = features.filter((entry) => entry.header && entry.path.length === 1);
  if (headers.length > 1 || headers.some((entry) => entry.header === "[[")) {
    throw unsafeConfigError("[features] is declared more than once or as an array");
  }

  const whole = features.find((entry) => !entry.header && entry.path.length === 1);
  if (whole) {
    if (inlineTableEnablesHooks(whole.value)) return unchanged;
    throw unsafeConfigError("`features` is written as a single value or inline table");
  }
  if (
    features.some(
      (entry) => entry.path[1] === "hooks" && (entry.header || entry.path.length > 2)
    )
  ) {
    throw unsafeConfigError("features.hooks is a table");
  }

  const keys = features.filter((entry) => !entry.header && entry.path.length === 2);
  let changed = false;
  let hasHooks = false;
  for (const entry of keys) {
    const key = entry.path[1];
    const required = REQUIRED_NATIVE_HOOK_FEATURES.includes(key);
    if (!required && !OBSOLETE_NATIVE_HOOK_FEATURES.includes(key)) continue;
    hasHooks ||= required;
    if (required && entry.value === "true") continue;
    if (entry.end !== entry.start) {
      throw unsafeConfigError(`features.${key} spans several lines`);
    }
    const line = lines[entry.start];
    const value = line.slice(entry.valueAt, entry.commentAt);
    lines[entry.start] = required
      ? line.slice(0, entry.valueAt) +
        value.replace(/\S(?:.*\S)?/, "true") +
        line.slice(entry.commentAt)
      : null;
    changed = true;
  }

  if (!hasHooks) {
    const inTable = statements.filter(
      (entry) => headers.length > 0 && entry.table === headers[0].table
    );
    const dotted = features.filter((entry) => !entry.header && entry.table.length === 0);
    if (inTable.length > 0) {
      lines.splice(inTable.at(-1).end + 1, 0, `hooks = true${cr}`);
    } else if (dotted.length > 0) {
      lines.splice(dotted.at(-1).end + 1, 0, `features.hooks = true${cr}`);
    } else {
      if (lines.length > 0 && lines.at(-1).trim() !== "") lines.push(cr);
      lines.push(`[features]${cr}`, `hooks = true${cr}`);
    }
    changed = true;
  }

  if (!changed) return unchanged;
  return {
    changed,
    content: `${lines.filter((line) => line !== null).join("\n")}\n`,
  };
}

export function nativePluginHooksStatus(content) {
  const enabled = new Map(REQUIRED_NATIVE_HOOK_FEATURES.map((key) => [key, false]));
  const { statements } = readTomlStatements(String(content ?? "").split("\n"));

  for (const { header, path, value } of statements) {
    if (header || path[0] !== "features") continue;
    if (path.length === 1 && inlineTableEnablesHooks(value)) {
      enabled.set("hooks", true);
    }
    const key = path[1] === "codex_hooks" ? "hooks" : path[1];
    if (path.length === 2 && enabled.has(key) && /^(true|false)$/.test(value)) {
      enabled.set(key, value === "true");
    }
  }

  const missing = [...enabled.entries()]
    .filter(([, value]) => !value)
    .map(([key]) => key);
  return {
    installed: missing.length === 0,
    missing,
  };
}
