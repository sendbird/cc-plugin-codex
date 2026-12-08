/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { callCodexAppServer } from "./codex-app-server.mjs";
import { canonicalPath, resolvePluginCacheInstallInfo } from "./codex-paths.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function pathIsInsideRoot(pluginRoot, filePath) {
  if (typeof filePath !== "string" || !filePath) {
    return false;
  }
  // Codex may report the hook through a symlinked CODEX_HOME, e.g. a second
  // profile whose plugins dir links to the shared cache.
  const relativePath = path.relative(canonicalPath(pluginRoot), canonicalPath(filePath));
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

function isCurrentPluginHook(hook, pluginInfo, pluginRoot) {
  if (!hook || typeof hook !== "object") {
    return false;
  }
  if (String(hook.source || "").toLowerCase() !== "plugin") {
    return false;
  }
  if (pluginInfo?.pluginId && hook.pluginId !== pluginInfo.pluginId) {
    return false;
  }
  if (pluginInfo == null && typeof hook.pluginId === "string" && !hook.pluginId.startsWith("cc@")) {
    return false;
  }
  if (!pluginRoot) {
    return Boolean(pluginInfo?.pluginId);
  }
  return pathIsInsideRoot(pluginRoot, hook.sourcePath);
}

function hookNeedsTrust(hook) {
  const trustStatus = String(hook?.trustStatus || "").toLowerCase();
  return trustStatus === "untrusted" || trustStatus === "modified";
}

/**
 * Trust this plugin's native hooks through Codex hooks/list.
 * Setup calls it with no options and only trusts hooks inside the running
 * plugin root. Install passes `pluginId` after the cache write and trusts
 * that id only, because the installer process is not the cached copy.
 */
export async function repairNativePluginHookTrust(cwd, options = {}) {
  const pluginRoot = options.pluginRoot ?? PLUGIN_ROOT;
  const explicitPluginId = typeof options.pluginId === "string" && options.pluginId
    ? options.pluginId
    : null;
  const pluginInfo = explicitPluginId
    ? { pluginId: explicitPluginId }
    : options.pluginInfo !== undefined
      ? options.pluginInfo
      : resolvePluginCacheInstallInfo(pluginRoot);
  const force = options.force ?? process.env.CC_PLUGIN_CODEX_FORCE_HOOK_TRUST === "1";
  if (!explicitPluginId && !pluginInfo && !force) {
    return {
      attempted: false,
      ready: true,
      detail: "not running from an installed Codex plugin cache",
    };
  }

  const rootConstraint = explicitPluginId && options.pluginRoot == null ? null : pluginRoot;

  let response;
  try {
    response = await callCodexAppServer({
      cwd,
      method: "hooks/list",
      params: { cwds: [cwd] },
    });
  } catch (error) {
    return {
      attempted: true,
      ready: false,
      detail: `unable to inspect native plugin hooks: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  const entries = Array.isArray(response?.data) ? response.data : [];
  const hooks = entries.flatMap((entry) => (Array.isArray(entry?.hooks) ? entry.hooks : []));
  const pluginHooks = hooks.filter((hook) => isCurrentPluginHook(hook, pluginInfo, rootConstraint));
  const untrustedHooks = pluginHooks.filter(
    (hook) => hookNeedsTrust(hook) && typeof hook.key === "string" && hook.currentHash
  );

  if (pluginHooks.length === 0) {
    return {
      attempted: true,
      ready: false,
      found: 0,
      trusted: 0,
      detail: "no native plugin hooks were reported for this plugin",
    };
  }
  if (untrustedHooks.length === 0) {
    return {
      attempted: true,
      ready: true,
      found: pluginHooks.length,
      trusted: 0,
      detail: `native plugin hooks already trusted (${pluginHooks.length})`,
    };
  }

  const value = Object.fromEntries(
    untrustedHooks.map((hook) => [
      hook.key,
      {
        trusted_hash: hook.currentHash,
      },
    ])
  );

  try {
    await callCodexAppServer({
      cwd,
      method: "config/batchWrite",
      params: {
        edits: [
          {
            keyPath: "hooks.state",
            value,
            mergeStrategy: "upsert",
          },
        ],
        filePath: null,
        expectedVersion: null,
        reloadUserConfig: true,
      },
    });
  } catch (error) {
    return {
      attempted: true,
      ready: false,
      found: pluginHooks.length,
      trusted: 0,
      detail: `unable to trust native plugin hooks: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  return {
    attempted: true,
    ready: true,
    found: pluginHooks.length,
    trusted: untrustedHooks.length,
    detail: `trusted ${untrustedHooks.length} native plugin hooks`,
  };
}
