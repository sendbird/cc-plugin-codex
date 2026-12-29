/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Claude Code CLI wrapper — replaces Codex app-server + broker pattern.
 * Spawns `claude -p` subprocess per invocation.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePathSlashes, resolvePluginRuntimeRoot } from "./codex-paths.mjs";
import {
  getProcessIdentity,
  isProcessAlive,
  succeededGroupProbeIsLive,
  terminateProcessTree,
  validateProcessIdentity,
} from "./process.mjs";

const CLAUDE_PACKAGE_EXE_PARTS = [
  "node_modules",
  "@anthropic-ai",
  "claude-code",
  "bin",
  "claude.exe",
];

export function resolveClaudeBin(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homedir = options.homedir ?? os.homedir();
  const existsSync = options.existsSync ?? fs.existsSync;
  const override = String(env.CC_PLUGIN_CODEX_CLAUDE_BIN ?? "").trim();

  if (override) {
    return override;
  }
  if (platform !== "win32") {
    return "claude";
  }

  const pathApi = path.win32;
  const searchRoots = [];
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  for (const entry of String(pathValue).split(pathApi.delimiter)) {
    const normalized = entry.trim().replace(/^"|"$/g, "");
    if (normalized) searchRoots.push(normalized);
  }
  if (env.npm_config_prefix) searchRoots.push(String(env.npm_config_prefix));
  if (env.APPDATA) searchRoots.push(pathApi.join(String(env.APPDATA), "npm"));
  searchRoots.push(pathApi.join(homedir, "AppData", "Roaming", "npm"));

  const seenRoots = new Set();
  for (const root of searchRoots) {
    const resolvedRoot = pathApi.resolve(root);
    const rootKey = resolvedRoot.toLowerCase();
    if (seenRoots.has(rootKey)) continue;
    seenRoots.add(rootKey);

    const candidates = [
      pathApi.join(resolvedRoot, "claude.exe"),
      pathApi.join(resolvedRoot, ...CLAUDE_PACKAGE_EXE_PARTS),
    ];
    for (const candidate of candidates) {
      try {
        if (existsSync(candidate)) {
          return candidate;
        }
      } catch {
        // Continue to the next candidate, then fall back to normal PATH lookup.
      }
    }
  }
  return "claude";
}

const CLAUDE_BIN = resolveClaudeBin();
export const MAX_STREAM_PARSER_UNKNOWN_EVENTS = 50;
export const MAX_STREAM_PARSER_PARSE_ERRORS = 50;
export const MAX_STREAM_PARSER_TOOL_USES = 256;
export const MAX_STREAM_PARSER_TOUCHED_FILES = 256;
export const MAX_STDERR_BYTES = 64 * 1024;
export const SANDBOX_TEMP_DIR = normalizePathSlashes(path.resolve(os.tmpdir()));

function pushBoundedTail(list, value, maxEntries) {
  list.push(value);
  if (list.length > maxEntries) {
    list.splice(0, list.length - maxEntries);
  }
}

function pushUniqueBoundedTail(list, value, maxEntries) {
  if (!value || list.includes(value)) {
    return;
  }
  pushBoundedTail(list, value, maxEntries);
}

function sliceTextTailByBytes(text, maxBytes) {
  const normalized = typeof text === "string" ? text : String(text ?? "");
  if (!normalized || maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(normalized, "utf8") <= maxBytes) {
    return normalized;
  }

  let low = 0;
  let high = normalized.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (Buffer.byteLength(normalized.slice(mid), "utf8") > maxBytes) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }

  let start = low;
  let retained = normalized.slice(start);
  while (start < normalized.length && Buffer.byteLength(retained, "utf8") > maxBytes) {
    start += 1;
    retained = normalized.slice(start);
  }
  return retained;
}

function appendTextTail(existing, chunk, maxBytes) {
  const next = `${existing ?? ""}${chunk ?? ""}`;
  return sliceTextTailByBytes(next, maxBytes);
}

// ---------------------------------------------------------------------------
// Availability & Auth
// ---------------------------------------------------------------------------

/**
 * Classify a `claude --version` spawnSync result.
 * ENOENT stays "not found". A timeout or any other failure keeps its own detail.
 */
export function claudeAvailabilityFromProbe(result) {
  const error = result?.error;
  if (error) {
    if (error.code === "ENOENT") {
      return { available: false, detail: "claude CLI not found in PATH" };
    }
    const code = error.code ? String(error.code) : "error";
    return { available: false, detail: `claude --version failed: ${code}` };
  }

  if (!result || result.status !== 0) {
    const status = result?.status ?? "unknown";
    const signal = result?.signal ? ` signal ${result.signal}` : "";
    const stderr = String(result?.stderr ?? "").trim().replace(/\s+/g, " ").slice(0, 200);
    return {
      available: false,
      detail: stderr
        ? `claude --version exited ${status}${signal}: ${stderr}`
        : `claude --version exited ${status}${signal}`,
    };
  }

  return { available: true, detail: String(result.stdout ?? "").trim() };
}

export function getClaudeAvailability(cwd) {
  const result = spawnSync(CLAUDE_BIN, ["--version"], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
  });
  return claudeAvailabilityFromProbe(result);
}

// The latest Claude Code release that fixed `--setting-sources` letting
// excluded settings through. Older releases accept the flag but still load
// nested `.claude/rules/*.md` files (fixed in 2.1.211), apply the command
// sandbox's filesystem configuration from excluded sources (2.1.246), and
// start spawned sessions without the restriction (2.1.281), per the Claude
// Code changelog.
const SETTING_SOURCES_MIN_VERSION = [2, 1, 281];

function readClaudeRelease(versionOutput) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?=\s|$)/.exec(String(versionOutput ?? "").trim());
  if (!match) return null;
  return { text: match[0], parts: match.slice(1, 4).map(Number) };
}

function isBelowSettingSourcesMin(parts) {
  const [major, minor, patch] = parts;
  const [minMajor, minMinor, minPatch] = SETTING_SOURCES_MIN_VERSION;
  return (major - minMajor || minor - minMinor || patch - minPatch) < 0;
}

export function settingSourcesSupport(versionOutput) {
  const release = readClaudeRelease(versionOutput);
  const min = SETTING_SOURCES_MIN_VERSION.join(".");
  return {
    release,
    supported: Boolean(release) && !isBelowSettingSourcesMin(release.parts),
    min,
  };
}

/**
 * Warning text when a readable release is older than SETTING_SOURCES_MIN_VERSION.
 * Unreadable output returns null; commands that isolate still refuse that output.
 */
export function branchReviewVersionWarning(versionOutput) {
  const support = settingSourcesSupport(versionOutput);
  if (!support.release || support.supported) return null;
  return `Claude Code ${support.release.text} is older than ${support.min}. Branch reviews, the turn-end review gate, and a review or rescue whose checkout changes project config need Claude Code ${support.min} or later.`;
}

/**
 * Skip note for the unattended turn-end gate. Null when the release can apply
 * `--setting-sources`. The gate must not block on an old or unreadable CLI.
 */
export function settingSourcesGateSkipNote(versionOutput) {
  const support = settingSourcesSupport(versionOutput);
  if (!support.release) {
    return (
      `Cannot read a Claude Code release version from \`claude --version\` output ${JSON.stringify(versionOutput)}. ` +
      `The turn-end review gate needs Claude Code ${support.min} or later, so this turn was not blocked. Update Claude Code.`
    );
  }
  if (support.supported) return null;
  return (
    `Claude Code ${support.release.text} is older than ${support.min}. ` +
    `The turn-end review gate needs Claude Code ${support.min} or later, so this turn was not blocked. Update Claude Code.`
  );
}

/**
 * Throw unless `claude --version` output starts with a release version, plain
 * `major.minor.patch`, at or above SETTING_SOURCES_MIN_VERSION.
 */
export function assertSettingSourcesSupported(versionOutput) {
  const support = settingSourcesSupport(versionOutput);
  if (!support.release) {
    throw new Error(
      `Cannot read a Claude Code release version from \`claude --version\` output ${JSON.stringify(versionOutput)}.`
    );
  }
  if (!support.supported) {
    throw new Error(
      `Claude Code ${support.release.text} can load settings from the code under review even with --setting-sources. ` +
        `Update Claude Code to ${support.min} or later to review a branch, or a working tree or rescue whose checkout changes project config.`
    );
  }
}

export function getClaudeAuthStatus(cwd, options = {}) {
  if (process.env.ANTHROPIC_API_KEY) {
    return { available: true, loggedIn: true, detail: "API key configured" };
  }
  // `--setting-sources` is a global flag. Claude Code 2.1.339 rejects it
  // after the subcommand (`claude auth status --setting-sources user`).
  const args = options.settingSources
    ? ["--setting-sources", options.settingSources, "auth", "status"]
    : ["auth", "status"];
  try {
    const result = spawnSync(CLAUDE_BIN, args, {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.status !== 0) throw new Error("not authenticated");
    return { available: true, loggedIn: true, detail: "authenticated" };
  } catch {
    const detail = options.settingSources
      ? `not authenticated under --setting-sources ${options.settingSources}. Provider and auth settings in project or local settings are not used; put them in user settings or the environment`
      : "not authenticated — run `claude auth login`";
    return {
      available: true,
      loggedIn: false,
      detail,
    };
  }
}

// ---------------------------------------------------------------------------
// Stream Parser — fail-safe with chunk-boundary buffering
// ---------------------------------------------------------------------------

export class StreamParser {
  constructor() {
    this.buffer = "";
    this.state = {
      sessionId: null,
      finalMessage: "",
      finalAnswer: "",
      structuredOutput: null,
      receivedTerminalEvent: false,
      hasFinalAnswer: false,
      terminalErrors: [],
      unknownEvents: [],
      parseErrors: [],
      unresolvedParseErrors: 0,
      toolUses: [],
      touchedFiles: [],
    };
  }

  /** Feed a raw stdout chunk. Returns parsed events. */
  feed(chunk) {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop(); // keep incomplete trailing line
    return lines.map((l) => this._parseLine(l)).filter(Boolean);
  }

  /** Flush remaining buffer at stream end. */
  flush() {
    if (this.buffer.trim()) {
      const result = this._parseLine(this.buffer);
      this.buffer = "";
      return result ? [result] : [];
    }
    return [];
  }

  _parseLine(line) {
    if (!line.trim()) return null;
    try {
      const event = JSON.parse(line);
      // Extract session_id from any event
      if (event.session_id && !this.state.sessionId) {
        this.state.sessionId = event.session_id;
      }
      switch (event.type) {
        case "stream_event":
          return this._handleStreamEvent(event);
        case "system":
          return this._handleSystemEvent(event);
        case "result":
          this.state.receivedTerminalEvent = true;
          this.state.hasFinalAnswer =
            typeof event.result === "string" && event.result.trim() !== "";
          this.state.terminalErrors = Array.isArray(event.errors)
            ? event.errors.filter((error) => typeof error === "string" && error.trim())
            : [];
          this.state.finalAnswer = this.state.hasFinalAnswer ? event.result : "";
          if (event.result) {
            this.state.finalMessage = mergeTerminalResultText(
              this.state.finalMessage,
              event.result
            );
          }
          if (Object.prototype.hasOwnProperty.call(event, "structured_output")) {
            this.state.structuredOutput = event.structured_output ?? null;
          }
          if (event.session_id) this.state.sessionId = event.session_id;
          return { kind: "result", data: event };
        default:
          pushBoundedTail(this.state.unknownEvents, {
            type: event.type,
            ts: Date.now(),
          }, MAX_STREAM_PARSER_UNKNOWN_EVENTS);
          return null;
      }
    } catch (err) {
      this.state.unresolvedParseErrors++;
      pushBoundedTail(this.state.parseErrors, {
        line: line.slice(0, 200),
        error: err.message,
      }, MAX_STREAM_PARSER_PARSE_ERRORS);
      return null;
    }
  }

  _handleStreamEvent(event) {
    const inner = event.event;
    const delta = inner?.delta;
    if (delta?.type === "text_delta" && delta.text) {
      this.state.finalMessage += delta.text;
      return {
        kind: "text",
        text: delta.text,
        message: delta.text,
        phase: "running",
        threadId: this.state.sessionId,
      };
    }

    if (inner?.type === "content_block_delta") {
      const blockDelta = inner.delta;
      if (blockDelta?.type === "text_delta" && blockDelta.text) {
        this.state.finalMessage += blockDelta.text;
        return {
          kind: "text",
          text: blockDelta.text,
          message: blockDelta.text,
          phase: "running",
          threadId: this.state.sessionId,
        };
      }
      if (blockDelta?.type === "thinking_delta" && blockDelta.thinking) {
        return {
          kind: "thinking",
          message: blockDelta.thinking,
          phase: "thinking",
          threadId: this.state.sessionId,
        };
      }
    }

    // Tool use events
    if (inner?.type === "content_block_start") {
      const cb = inner.content_block;
      if (cb?.type === "tool_use") {
        pushBoundedTail(
          this.state.toolUses,
          { tool: cb.name, input: cb.input },
          MAX_STREAM_PARSER_TOOL_USES
        );
        if (cb.name === "Write" || cb.name === "Edit") {
          pushUniqueBoundedTail(
            this.state.touchedFiles,
            cb.input?.file_path ?? cb.input?.path ?? null,
            MAX_STREAM_PARSER_TOUCHED_FILES
          );
        }
        return {
          kind: "tool_use",
          tool: cb.name,
          input: cb.input,
          message: `Using tool: ${cb.name}`,
          phase: "tool",
          threadId: this.state.sessionId,
        };
      }
    }
    return null;
  }

  _handleSystemEvent(event) {
    if (event.subtype === "api_retry") {
      return {
        kind: "system",
        subtype: "api_retry",
        data: event,
        message: "API retry in progress",
        phase: "retry",
        threadId: this.state.sessionId,
      };
    }
    return null;
  }
}

function mergeTerminalResultText(existingText, terminalText) {
  const existing = typeof existingText === "string" ? existingText : "";
  const terminal = typeof terminalText === "string" ? terminalText : "";

  if (!terminal) {
    // Structured-output and tool-only turns can finish with an empty text result.
    return existing;
  }
  if (!existing) {
    return terminal;
  }

  // We observed one real failure mode where the terminal payload only contained
  // a truncated tail of the streamed answer. Preserve the longer streamed copy
  // only for that strict suffix case; otherwise the terminal result is the
  // authoritative final answer according to the streaming contract.
  if (existing.endsWith(terminal) && existing.length > terminal.length) {
    return existing;
  }

  return terminal;
}

// ---------------------------------------------------------------------------
// Turn Completion Validation
// ---------------------------------------------------------------------------

export function validateTurnCompletion(state, exitCode) {
  if (exitCode !== 0) {
    // Max-turns and structured-output failures carry their reason only in the
    // terminal event. stderr and the result text are empty.
    const warning = (state.terminalErrors ?? []).join("; ");
    return { status: "failed", exitCode, ...(warning ? { warning } : {}) };
  }
  if (state.unresolvedParseErrors > 0) {
    return {
      status: "unknown",
      warning: `${state.unresolvedParseErrors} unrecovered parse errors`,
    };
  }
  if (!state.receivedTerminalEvent) {
    return {
      status: "unknown",
      warning: "No terminal result event received despite exit code 0",
    };
  }
  if (state.unknownEvents.length > 0) {
    // Log but don't fail — protocol drift detection
  }
  return { status: "completed" };
}

/**
 * Claude Code exits 0 with an empty `result` when the model's last message has
 * no text. For a review that is a missing answer, not a review without findings,
 * even when earlier messages streamed some text. Structured output counts as an
 * answer. Tasks do not use this: a task can finish its work without a message.
 */
export function requireReviewAnswer(result) {
  if (
    result.status !== "completed" ||
    result.hasFinalAnswer ||
    result.structuredOutput != null
  ) {
    return result;
  }
  return {
    ...result,
    status: "unknown",
    warning: "Claude Code exited without a final answer.",
  };
}

// ---------------------------------------------------------------------------
// Sandbox Tool Sets — approximate Codex sandbox modes via allowedTools.
// Codex enforces sandbox at OS level (seatbelt/landlock); Claude Code lacks
// OS-level sandboxing, so we restrict the tool whitelist instead.
// ---------------------------------------------------------------------------

export const SANDBOX_READ_ONLY_BASH_TOOLS = [
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
  "Bash(git blame:*)",
  "Bash(git rev-parse:*)",
  "Bash(git branch:*)",
  "Bash(git ls-files:*)",
  "Bash(git merge-base:*)",
  "Bash(git describe:*)",
  "Bash(git shortlog:*)",
  "Bash(git cat-file:*)",
  "Bash(git tag --list:*)",
  "Bash(git stash list:*)",
  "Bash(git config --get:*)",
];

/** read-only: file reading + read-only git + web + read-only agents. No writes, MCP, or skills. */
export const SANDBOX_READ_ONLY_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  ...SANDBOX_READ_ONLY_BASH_TOOLS,
  "WebSearch",
  "WebFetch",
  "Agent(explore,plan)",
];

/**
 * MCP server name used for the bundled read-only git MCP server. Exposes tools as
 * `mcp__<SERVER_NAME>__<toolName>` (see scripts/lib/mcp-git.mjs for the catalog).
 */
export const REVIEW_MCP_SERVER_NAME = "gitReview";

export const REVIEW_MCP_TOOL_NAMES = [
  "diff",
  "log",
  "show",
  "blame",
  "status",
  "grep",
  "ls_files",
];

export const REVIEW_MCP_ALLOWED_TOOLS = REVIEW_MCP_TOOL_NAMES.map(
  (name) => `mcp__${REVIEW_MCP_SERVER_NAME}__${name}`
);

export const SANDBOX_STOP_REVIEW_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  ...REVIEW_MCP_ALLOWED_TOOLS,
];

/**
 * Tools exposed to review/adversarial-review runs. Bash is intentionally absent —
 * the Claude CLI does not strictly enforce `Bash(<pattern>:*)` sub-patterns, so any
 * Bash entry would open the full Bash surface. Git operations are surfaced through
 * the bundled read-only git MCP server instead (`REVIEW_MCP_ALLOWED_TOOLS`).
 */
export const SANDBOX_REVIEW_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "WebSearch",
  "WebFetch",
  ...REVIEW_MCP_ALLOWED_TOOLS,
];

// ---------------------------------------------------------------------------
// Sandbox Settings — OS-level isolation via Claude Code's sandbox feature.
// Written to a temp file and passed via --settings.
// ---------------------------------------------------------------------------

/**
 * Sandbox presets matching Codex sandbox modes.
 *
 * read-only:       no file writes outside the OS temp dir. Network is allowed so
 *                  that `WebFetch`, `WebSearch`, and the Claude CLI's API path keep
 *                  working; the review allowlist excludes Bash entirely, so there
 *                  is no shell surface to exfiltrate or mutate state through.
 * workspace-write: Bash can write to cwd + OS temp dir only, no network from Bash.
 *                  All tools allowed (no allowedTools restriction).
 */
export const SANDBOX_SETTINGS = {
  "read-only": {
    sandbox: {
      enabled: true,
      // No Bash in the review allowlist, but keep this flag conservative so that
      // any sandbox-aware tool still has to opt in explicitly.
      autoAllowBashIfSandboxed: false,
      filesystem: {
        allowWrite: [SANDBOX_TEMP_DIR],
      },
    },
  },
  "workspace-write": {
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      filesystem: {
        allowWrite: [".", SANDBOX_TEMP_DIR],
      },
      network: {
        allowedDomains: [],
      },
    },
  },
};

/**
 * Write sandbox settings to a temp file. Returns the file path.
 * Caller is responsible for cleanup via cleanupSandboxSettings().
 */
export function createSandboxSettings(mode) {
  const settings = SANDBOX_SETTINGS[mode];
  if (!settings) return null;

  const sandboxDir = path.join(resolvePluginRuntimeRoot(), "sandbox");
  fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
  const tmpFile = path.join(
    sandboxDir,
    `cc-sandbox-${process.pid}-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}.json`
  );
  fs.writeFileSync(tmpFile, JSON.stringify(settings), {
    encoding: "utf8",
    mode: 0o600,
  });
  return tmpFile;
}

export function cleanupSandboxSettings(filePath) {
  if (filePath) {
    try { fs.unlinkSync(filePath); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Review MCP config
// ---------------------------------------------------------------------------

/**
 * Resolve the absolute path of the bundled claude-companion.mjs script so the
 * `mcp-git` subcommand can be invoked from any cwd. Uses `fileURLToPath` so the
 * resolution works on Windows where `new URL(...).pathname` is not a usable
 * filesystem path.
 */
function resolveCompanionScriptPath() {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "claude-companion.mjs"
  );
}

/**
 * Write an `--mcp-config` JSON file that registers the bundled read-only git
 * MCP server. The server's CC_GIT_ROOT env var is set to `gitRoot` so that its
 * tool handlers operate strictly inside the review worktree.
 */
export function createReviewMcpConfig(gitRoot) {
  if (!gitRoot || typeof gitRoot !== "string") {
    throw new Error("createReviewMcpConfig: gitRoot is required");
  }
  const companionScript = resolveCompanionScriptPath();
  const config = {
    mcpServers: {
      [REVIEW_MCP_SERVER_NAME]: {
        command: process.execPath,
        args: [companionScript, "mcp-git"],
        env: {
          CC_GIT_ROOT: gitRoot,
        },
      },
    },
  };

  const dir = path.join(resolvePluginRuntimeRoot(), "mcp");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpFile = path.join(
    dir,
    `cc-mcp-${process.pid}-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}.json`
  );
  fs.writeFileSync(tmpFile, JSON.stringify(config), {
    encoding: "utf8",
    mode: 0o600,
  });
  return tmpFile;
}

export function cleanupReviewMcpConfig(filePath) {
  if (filePath) {
    try { fs.unlinkSync(filePath); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Stale tmp sweepers — reclaim files left behind by SIGKILL/crashes.
// ---------------------------------------------------------------------------

function pruneStaleTempFiles(subdir, options = {}) {
  const prefix = options.prefix;
  const maxAgeMs = options.maxAgeMs ?? 6 * 60 * 60 * 1000;
  const dir = path.join(resolvePluginRuntimeRoot(), subdir);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (prefix && !entry.name.startsWith(prefix)) continue;
    const full = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (now - stat.mtimeMs < maxAgeMs) continue;
    try {
      fs.unlinkSync(full);
    } catch {
      // Best effort: leave on disk rather than crash callers.
    }
  }
}

/**
 * Sweep sandbox-settings JSON files left behind by crashes. Call this at the
 * start of any flow that creates sandbox settings so they do not accumulate.
 */
export function pruneStaleSandboxSettings(options = {}) {
  pruneStaleTempFiles("sandbox", { prefix: "cc-sandbox-", ...options });
}

/**
 * Sweep review MCP config JSON files left behind by crashes. The same SIGKILL
 * window that strands a worktree can strand the MCP config; clean both.
 */
export function pruneStaleReviewMcpConfigs(options = {}) {
  pruneStaleTempFiles("mcp", { prefix: "cc-mcp-", ...options });
}

// ---------------------------------------------------------------------------
// Model & Effort Selection
// ---------------------------------------------------------------------------

export const EFFORT_ALIASES = {
  none: "low",
  minimal: "low",
};

export const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

export const DEFAULT_MODEL = "opus";

const FRIENDLY_ALIASES = new Set(["fable", "opus", "sonnet", "haiku"]);

// No per-model effort defaults. Which effort levels a model supports — and what
// it falls back to — is owned by Claude Code, not this plugin: Haiku 4.5 is not
// in the reasoning-effort model tier at all. Any table here would have to track
// the host's model catalog and would rot exactly like the pinned model IDs did.
// `--effort` is forwarded only for an explicit value or CC_PLUGIN_CODEX_DEFAULT_EFFORT.
function configuredEnv(name) {
  return String(process.env[name] ?? "").trim();
}

export function resolveDefaultModel(model) {
  if (model == null || String(model).trim() === "") {
    return configuredEnv("CC_PLUGIN_CODEX_DEFAULT_MODEL") || DEFAULT_MODEL;
  }
  return model;
}

// Canonical model for a Claude launch. Explicit wins, then the env model, then
// `fallback` (opus). Pass `null` when an unset model must stay unset — the
// turn-end gate does that and must not invent --model opus.
export function resolveConfiguredModel(model, fallback = DEFAULT_MODEL) {
  return (
    resolveModel(model) ||
    resolveModel(configuredEnv("CC_PLUGIN_CODEX_DEFAULT_MODEL")) ||
    fallback ||
    undefined
  );
}

// Explicit effort wins. Otherwise use CC_PLUGIN_CODEX_DEFAULT_EFFORT, validated
// with the same rules as --effort. Blank means no effort. Invalid is an error.
export function resolveConfiguredEffort(effort) {
  const explicit = effort != null && String(effort).trim() !== "";
  return resolveEffort(explicit ? effort : configuredEnv("CC_PLUGIN_CODEX_DEFAULT_EFFORT"));
}

export function resolveModel(model) {
  if (model == null) return undefined;
  const normalized = String(model).trim();
  if (!normalized) return undefined;
  const canonical = normalized.toLowerCase();
  return FRIENDLY_ALIASES.has(canonical) ? canonical : normalized;
}

export function resolveEffort(effort) {
  if (!effort) return undefined;
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) return undefined;
  const resolved = EFFORT_ALIASES[normalized] ?? normalized;
  if (VALID_EFFORTS.has(resolved)) {
    return resolved;
  }
  throw new Error(
    `Unsupported effort "${effort}". Use one of: ${[...VALID_EFFORTS].join(", ")}.`
  );
}

// ---------------------------------------------------------------------------
// Core Execution
// ---------------------------------------------------------------------------

/**
 * Build CLI argument array for `claude -p`.
 * The prompt is intentionally excluded and is written to stdin by runClaudeTurn
 * so Windows process creation never has to carry a repository-sized prompt.
 */
export function buildArgs(prompt, options = {}) {
  const args = ["-p"];
  // No --bare: it breaks OAuth auth. Isolation is achieved via --allowedTools.

  if (options.outputFormat === "stream-json") {
    args.push(
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages"
    );
  } else {
    args.push("--output-format", options.outputFormat ?? "json");
  }

  if (options.noSessionPersistence) {
    args.push("--no-session-persistence");
  }
  // Gate on the resolved value, not the raw input: both resolvers return
  // undefined for whitespace-only strings, and pushing undefined into argv
  // throws ERR_INVALID_ARG_TYPE in spawn(). Callers resolve env defaults
  // before this and pass the result in. This function does not read the
  // environment.
  const model = resolveModel(options.model);
  if (model) {
    args.push("--model", model);
  }
  const effort = resolveEffort(options.effort);
  if (effort) {
    args.push("--effort", effort);
  }
  if (options.sessionId) {
    args.push("--session-id", options.sessionId);
  }
  if (options.resumeSessionId) {
    args.push("--resume", options.resumeSessionId);
  }
  if (options.allowedTools) {
    for (const tool of options.allowedTools) {
      args.push("--allowedTools", tool);
    }
  }
  if (options.maxTurns) {
    args.push("--max-turns", String(options.maxTurns));
  }
  if (options.jsonSchema) {
    args.push("--json-schema", JSON.stringify(options.jsonSchema));
  }
  if (options.systemPrompt) {
    args.push("--system-prompt", options.systemPrompt);
  }
  // "" disables built-in tools. A missing value leaves Claude's default set.
  if (options.tools != null) {
    args.push("--tools", String(options.tools));
  }
  if (options.permissionMode) {
    args.push("--permission-mode", options.permissionMode);
  }
  if (options.settingsFile) {
    args.push("--settings", options.settingsFile);
  }
  if (options.settingSources) {
    args.push("--setting-sources", options.settingSources);
  }
  if (options.mcpConfigFile) {
    args.push("--mcp-config", options.mcpConfigFile);
  }
  if (options.strictMcpConfig) {
    args.push("--strict-mcp-config");
  }

  return args;
}

/**
 * Execute a Claude Code turn with streaming progress.
 * Returns { status, sessionId, finalMessage, toolUses, touchedFiles, stderr, pid, pidIdentity }
 */
export async function runClaudeTurn(cwd, prompt, options = {}) {
  if (options.settingSources) {
    let versionOutput = options.claudeVersion;
    if (versionOutput == null) {
      const claude = getClaudeAvailability(cwd);
      if (!claude.available) {
        throw new Error(claude.detail);
      }
      versionOutput = claude.detail;
    }
    assertSettingSourcesSupported(versionOutput);
  }
  const args = buildArgs(prompt, {
    outputFormat: "stream-json",
    ...options,
  });

  return new Promise((resolve, reject) => {
    const proc = spawn(CLAUDE_BIN, args, {
      cwd,
      detached: true, // new process group for safe cancellation
      stdio: ["pipe", "pipe", "pipe"],
    });

    // Claude CLI print mode accepts the prompt on stdin. Keeping it out of argv
    // avoids Windows' command-line length limit for reviews with large inline diffs.
    let stdinError = null;
    proc.stdin.on("error", (error) => {
      // ChildProcess still emits its normal close/error event. Retain the pipe
      // failure so a child cannot be reported as successful without its prompt.
      stdinError = error;
    });
    try {
      proc.stdin.end(String(prompt ?? ""), "utf8");
    } catch (error) {
      stdinError = error;
      proc.stdin.destroy();
    }

    let pidIdentity = null;
    // Identity is only stored from onSpawn. Skip the ps/powershell probe when
    // the caller does not record it.
    if (options.onSpawn) {
      try {
        pidIdentity = getProcessIdentity(proc.pid);
      } catch {
        // Best-effort — may fail on some platforms
      }
      options.onSpawn({ pid: proc.pid, pidIdentity });
    }

    const parser = new StreamParser();
    let stderr = "";

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      stderr = appendTextTail(stderr, chunk, MAX_STDERR_BYTES);
    });

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      const events = parser.feed(chunk);
      for (const evt of events) {
        if (options.onProgress) {
          options.onProgress(evt);
        }
      }
    });

    proc.on("close", (code) => {


      // Flush remaining buffer
      const remaining = parser.flush();
      for (const evt of remaining) {
        if (options.onProgress) options.onProgress(evt);
      }

      if (stdinError) {
        stderr = appendTextTail(
          stderr,
          `\nFailed to write Claude prompt to stdin: ${stdinError.message}`,
          MAX_STDERR_BYTES
        );
      }
      const validation = stdinError
        ? { status: "failed", warning: "Claude prompt delivery through stdin failed." }
        : validateTurnCompletion(parser.state, code ?? 1);
      resolve({
        status: validation.status,
        warning: validation.warning,
        exitCode: code,
        sessionId: parser.state.sessionId,
        finalMessage: parser.state.finalMessage,
        finalAnswer: parser.state.finalAnswer,
        hasFinalAnswer: parser.state.hasFinalAnswer,
        structuredOutput: parser.state.structuredOutput,
        toolUses: parser.state.toolUses,
        touchedFiles: parser.state.touchedFiles,
        stderr,
        pid: proc.pid,
        pidIdentity,
      });
    });

    proc.on("error", (err) => {

      resolve({
        status: "failed",
        exitCode: -1,
        sessionId: null,
        finalMessage: "",
        finalAnswer: "",
        hasFinalAnswer: false,
        structuredOutput: null,
        toolUses: [],
        touchedFiles: [],
        stderr: err.message,
        pid: proc.pid,
        pidIdentity,
      });
    });

    // Unref only for background workers — foreground callers need the process to keep Node alive
    if (options.background) {
      proc.unref();
    }
  });
}

/**
 * Execute a review (non-streaming, no session persistence).
 *
 * The default allowlist is `SANDBOX_REVIEW_TOOLS` (Read/Glob/Grep/Web + the git
 * MCP tool surface). Callers that want to run with an alternative allowlist —
 * e.g., legacy `SANDBOX_READ_ONLY_TOOLS` for back-compat — can override via
 * `options.allowedTools`. Bash is intentionally excluded by default.
 */
export async function runClaudeReview(cwd, prompt, options = {}) {
  // Use streaming mode (same as runClaudeTurn) for progress reporting
  const result = await runClaudeTurn(cwd, prompt, {
    noSessionPersistence: true,
    allowedTools: SANDBOX_REVIEW_TOOLS,
    ...options,
  });

  return {
    status: result.status,
    exitCode: result.exitCode,
    warning: result.warning,
    result: result.finalMessage,
    finalAnswer: result.finalAnswer,
    hasFinalAnswer: result.hasFinalAnswer,
    structuredOutput: result.structuredOutput ?? null,
    sessionId: result.sessionId,
    stderr: result.stderr,
    pid: result.pid,
    pidIdentity: result.pidIdentity,
  };
}

/**
 * Execute an adversarial review with JSON schema output.
 */
export async function runClaudeAdversarialReview(
  cwd,
  prompt,
  schema,
  options = {}
) {
  return runClaudeReview(cwd, prompt, {
    jsonSchema: schema,
    ...options,
  });
}

// ---------------------------------------------------------------------------
// Cancellation — process-group based, identity-verified
// ---------------------------------------------------------------------------

/**
 * Cancel a running Claude Code process.
 * Uses process group kill with PID identity verification.
 */
export async function cancelClaudeProcess(pid, pidIdentity, options = {}) {
  const platform = options.platform ?? process.platform;
  const validateProcessIdentityImpl =
    options.validateProcessIdentityImpl ?? validateProcessIdentity;

  // Verify PID identity to prevent killing recycled PIDs
  if (pidIdentity && !validateProcessIdentityImpl(pid, pidIdentity)) {
    return {
      cancelled: true,
      note: "Process already exited (PID recycled)",
    };
  }

  if (platform === "win32") {
    const terminateProcessTreeImpl =
      options.terminateProcessTreeImpl ?? terminateProcessTree;
    try {
      const termination = terminateProcessTreeImpl(pid, { platform });
      return termination.delivered
        ? { cancelled: true }
        : { cancelled: true, note: "Process not found" };
    } catch (error) {
      const note = error instanceof Error ? error.message : String(error);
      return { cancelled: false, note };
    }
  }

  const killImpl = options.killImpl ?? process.kill.bind(process);
  const signaled = signalProcessGroup(pid, "SIGTERM", killImpl);
  if (signaled === "gone") {
    return { cancelled: true, note: "Process not found" };
  }
  if (signaled === "denied") {
    return { cancelled: false, note: "Operation not permitted" };
  }
  if (signaled instanceof Error) {
    return { cancelled: false, note: signaled.message };
  }

  // Wait for process group to die
  const dead = await waitForProcessGroup(
    pid,
    options.groupWaitMs ?? 5000,
    killImpl,
    options,
  );
  if (dead) {
    return { cancelled: true };
  }

  // Escalate to SIGKILL. A reaped leader no longer matches its identity, but
  // a child that ignored SIGTERM is still in the group. Only skip when that
  // group is gone too, so a recycled pid is not signaled.
  if (
    pidIdentity &&
    !validateProcessIdentityImpl(pid, pidIdentity) &&
    !isProcessGroupAlive(pid, killImpl, options)
  ) {
    return {
      cancelled: true,
      note: "Process exited during SIGTERM wait",
    };
  }

  const killed = signalProcessGroup(pid, "SIGKILL", killImpl);
  if (killed === "denied") {
    return { cancelled: false, note: "Operation not permitted" };
  }
  if (killed instanceof Error) {
    return { cancelled: false, note: killed.message };
  }

  const killedDead = await waitForProcessGroup(pid, 3000, killImpl, options);
  if (killedDead) {
    return { cancelled: true };
  }

  return {
    cancelled: false,
    note: `Process group ${pid} still alive after SIGKILL`,
  };
}

function signalDenied(error) {
  return error?.code === "EPERM" || error?.code === "EACCES";
}

// ESRCH means the process is gone. EPERM/EACCES means it is not: try the pid
// itself, and if that is denied too the cancel did not happen.
function signalProcessGroup(pid, signal, killImpl) {
  try {
    killImpl(-pid, signal);
    return "signaled";
  } catch (error) {
    if (error?.code === "ESRCH") return "gone";
    if (!signalDenied(error)) {
      return error instanceof Error ? error : new Error(String(error));
    }
    try {
      killImpl(pid, signal);
      return "signaled";
    } catch (inner) {
      if (inner?.code === "ESRCH") return "gone";
      if (signalDenied(inner)) return "denied";
      return inner instanceof Error ? inner : new Error(String(inner));
    }
  }
}

function isProcessGroupAlive(pgid, killImpl = process.kill.bind(process), options = {}) {
  // ESRCH means the group is dead. EPERM/EACCES is inconclusive: macOS
  // returns that for a zombie session leader, so only then fall back to the
  // leader probe. A successful probe is not enough on Linux, where the same
  // zombie still makes kill(-pgid, 0) succeed.
  try {
    killImpl(-pgid, 0);
  } catch (error) {
    if (!signalDenied(error)) return false;
    return isProcessAlive(pgid, { killImpl });
  }
  return succeededGroupProbeIsLive(pgid, options);
}

async function waitForProcessGroup(pgid, timeoutMs, killImpl, options = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!isProcessGroupAlive(pgid, killImpl, options)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isProcessGroupAlive(pgid, killImpl, options);
}
