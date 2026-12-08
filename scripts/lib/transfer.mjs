/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from "node:fs";
import path from "node:path";

import { sanitizeId } from "./state.mjs";

export const MAX_HANDOFF_CHARS = 48_000;
export const HANDOFF_ACK =
  "This turn only records the handoff. Reply with one short acknowledgement and wait. Do not continue the work.";

const TOOL_LINE_LIMIT = 180;

function oneLine(value, limit = TOOL_LINE_LIMIT) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 3)}...`;
}

function userText(content) {
  if (!Array.isArray(content)) return String(content ?? "").trim();
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && part.text) parts.push(String(part.text));
    else if (part.type === "image" || part.type === "localImage") parts.push("[image]");
    else if (part.type === "audio" || part.type === "localAudio") parts.push("[audio]");
    else if (part.type === "skill") parts.push(`[skill ${part.name ?? ""}]`.trim());
    else if (part.type === "mention") parts.push(`[mention ${part.name ?? part.path ?? ""}]`.trim());
    else if (part.type) parts.push(`[${part.type}]`);
  }
  return parts.join("\n").trim();
}

function itemLines(item) {
  const type = item?.type;
  if (!type || type === "reasoning" || type === "hookPrompt") return [];
  if (type === "userMessage") {
    const text = userText(item.content);
    return text ? [`User: ${text}`] : [];
  }
  if (type === "agentMessage") {
    const text = String(item.text ?? "").trim();
    return text ? [`Agent: ${text}`] : [];
  }
  if (type === "plan") {
    const text = oneLine(item.text);
    return text ? [`Plan: ${text}`] : [];
  }
  if (type === "commandExecution") {
    const exit = item.exitCode == null ? "" : ` exit ${item.exitCode}`;
    const command = oneLine(item.command) || "command";
    return [`Tool: ${command} — ${item.status ?? "unknown"}${exit}`];
  }
  if (type === "mcpToolCall") {
    const name = [item.server, item.tool].filter(Boolean).join("/") || "mcp";
    return [`Tool: ${name} — ${item.status ?? "unknown"}`];
  }
  if (type === "dynamicToolCall") {
    return [`Tool: ${item.tool || "dynamic"} — ${item.status ?? "unknown"}`];
  }
  if (type === "fileChange") {
    const paths = (Array.isArray(item.changes) ? item.changes : [])
      .map((change) => change?.path)
      .filter(Boolean);
    const shown = paths.slice(0, 3).join(", ") || "files";
    const extra = paths.length > 3 ? ` +${paths.length - 3}` : "";
    return [`Tool: file change ${shown}${extra} — ${item.status ?? "unknown"}`];
  }
  if (type === "functionCallOutput") {
    return [`Tool: ${item.name || "function"} — returned`];
  }
  return [`Tool: ${type}`];
}

function renderTurn(turn) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  return items.flatMap(itemLines).join("\n");
}

function compose(thread, omitted, body, truncated) {
  const lines = [
    "# Codex thread handoff",
    "",
    `- Thread: ${thread.id || "unknown"}`,
    `- Directory: ${thread.cwd || "unknown"}`,
    `- Branch: ${thread.gitInfo?.branch || "unknown"}`,
    `- Omitted earlier turns: ${omitted}`,
  ];
  if (truncated) {
    lines.push("- The latest turn was truncated to fit the handoff cap.");
  }
  lines.push("");
  if (body) lines.push(body.trimEnd(), "");
  lines.push(HANDOFF_ACK, "");
  return lines.join("\n");
}

function fitLatest(thread, omitted, body, maxChars) {
  const whole = compose(thread, omitted, body, false);
  if (whole.length <= maxChars) return { markdown: whole, truncated: false };
  let low = 0;
  let high = body.length;
  let best = compose(thread, omitted, "[truncated]", true);
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = compose(
      thread,
      omitted,
      `${body.slice(0, mid).trimEnd()}\n[truncated]`,
      true
    );
    if (candidate.length <= maxChars) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (best.length > maxChars) {
    best = compose(thread, omitted, "", true);
  }
  return { markdown: best, truncated: true };
}

// compose() inserts a non-empty body as "\n" + body + "\n" before the ack.
function markdownLength(thread, omitted, bodyLength) {
  return compose(thread, omitted, "", false).length + bodyLength + 2;
}

/**
 * Render a thread/read result as a markdown handoff.
 * Keeps the newest turns that fit. Tool calls are one line; payloads are dropped.
 * Omitted count is content turns dropped from the start, not reasoning-only turns.
 */
export function buildHandoff(readResult, options = {}) {
  const maxChars = options.maxChars ?? MAX_HANDOFF_CHARS;
  const thread = readResult?.thread ?? {};
  const rendered = (Array.isArray(thread.turns) ? thread.turns : [])
    .map(renderTurn)
    .filter(Boolean);

  if (rendered.length === 0) {
    return {
      markdown: compose(thread, 0, "", false),
      omittedTurns: 0,
      truncated: false,
    };
  }

  // Newest suffix whose header-plus-body still fits. One length check per added turn.
  let start = rendered.length - 1;
  let bodyLength = rendered[start].length;
  for (let i = start - 1; i >= 0; i -= 1) {
    const nextLength = rendered[i].length + 2 + bodyLength;
    if (markdownLength(thread, i, nextLength) > maxChars) break;
    start = i;
    bodyLength = nextLength;
  }

  const body = rendered.slice(start).join("\n\n");
  if (start === rendered.length - 1) {
    const fitted = fitLatest(thread, start, body, maxChars);
    return { ...fitted, omittedTurns: start };
  }
  return {
    markdown: compose(thread, start, body, false),
    omittedTurns: start,
    truncated: false,
  };
}

export function handoffStamp(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function writeHandoffFile(dataRoot, threadId, markdown, date = new Date()) {
  const safeId = sanitizeId(threadId, "thread ID");
  const dir = path.join(dataRoot, "transfers");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${safeId}-${handoffStamp(date)}.md`);
  fs.writeFileSync(filePath, markdown, { encoding: "utf8", mode: 0o600 });
  return filePath;
}

export function quoteCommandArg(value) {
  const text = String(value);
  if (process.platform === "win32") {
    return `"${text.replace(/"/g, '""')}"`;
  }
  if (/^[A-Za-z0-9_./:@+-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

export function renderTransferResult({ cwd, sessionId, handoffPath, omittedTurns }) {
  const cd = process.platform === "win32" ? "cd /d" : "cd";
  return [
    `${cd} ${quoteCommandArg(cwd)} && claude --resume ${sessionId}`,
    "",
    `Handoff: ${handoffPath}`,
    `Omitted turns: ${omittedTurns}`,
    "",
  ].join("\n");
}
