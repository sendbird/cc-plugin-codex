/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildHandoff,
  HANDOFF_ACK,
  writeHandoffFile,
} from "../scripts/lib/transfer.mjs";

const FIXTURE_PATH = path.join(
  import.meta.dirname,
  "fixtures",
  "thread-read.json"
);

function longPayloads(value, found = []) {
  if (!value || typeof value !== "object") return found;
  for (const [key, child] of Object.entries(value)) {
    if (
      (key === "aggregatedOutput" || key === "diff" || key === "content") &&
      typeof child === "string" &&
      child.length > 40
    ) {
      found.push(child);
    } else if (key !== "text") {
      longPayloads(child, found);
    }
  }
  return found;
}

test("thread/read fixture keeps messages and one-line tool outcomes", () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8"));
  const handoff = buildHandoff(fixture);
  const thread = fixture.thread;
  const items = thread.turns.flatMap((turn) => turn.items ?? []);
  const user = items.find((item) => item.type === "userMessage");
  const command = items.find((item) => item.type === "commandExecution");
  const agent = items.find((item) => item.type === "agentMessage");
  const userLine = user.content.find((part) => part.type === "text").text;

  assert.match(handoff.markdown, new RegExp(`Directory: ${thread.cwd}`));
  assert.match(handoff.markdown, new RegExp(`Branch: ${thread.gitInfo.branch}`));
  assert.match(handoff.markdown, new RegExp(`User: ${userLine.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(handoff.markdown, /Agent: branch checked\./);
  assert.match(
    handoff.markdown,
    new RegExp(
      `Tool: ${command.command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} — ${command.status} exit ${command.exitCode}`
    )
  );
  assert.equal(agent.text, "branch checked.");
  assert.equal(handoff.omittedTurns, 0);
  assert.equal(handoff.markdown.endsWith(`${HANDOFF_ACK}\n`), true);
  const secrets = longPayloads(fixture);
  assert.ok(secrets.length > 0);
  for (const secret of secrets) {
    assert.equal(handoff.markdown.includes(secret), false, secret.slice(0, 24));
  }
});

test("file and mcp tool calls stay one line", () => {
  const handoff = buildHandoff({
    thread: {
      id: "thread-tools",
      cwd: "/repo",
      gitInfo: { branch: "main" },
      turns: [
        {
          id: "turn-tools",
          items: [
            {
              type: "fileChange",
              id: "file-1",
              status: "completed",
              changes: [
                { path: "src/app.js", diff: "DIFF_BODY_SHOULD_NOT_APPEAR_IN_THE_HANDOFF" },
              ],
            },
            {
              type: "mcpToolCall",
              id: "mcp-1",
              server: "git",
              tool: "status",
              status: "failed",
            },
          ],
        },
      ],
    },
  });
  assert.match(handoff.markdown, /Tool: file change src\/app\.js — completed/);
  assert.match(handoff.markdown, /Tool: git\/status — failed/);
  assert.doesNotMatch(handoff.markdown, /DIFF_BODY_SHOULD_NOT_APPEAR/);
});

test("handoff keeps the newest turns under the size cap", () => {
  const turns = [1, 2, 3, 4].map((number) => ({
    id: `turn-${number}`,
    items: [
      {
        type: "userMessage",
        id: `user-${number}`,
        content: [{ type: "text", text: `turn ${number} ${"x".repeat(180)}` }],
      },
    ],
  }));
  const thread = {
    id: "thread-cap",
    cwd: "/repo",
    gitInfo: { branch: "main" },
    turns,
  };
  const full = buildHandoff({ thread }, { maxChars: 100_000 });
  assert.equal(full.omittedTurns, 0);
  assert.match(full.markdown, /turn 1 /);
  assert.match(full.markdown, /turn 4 /);

  const capped = buildHandoff({ thread }, { maxChars: 900 });
  assert.ok(capped.omittedTurns > 0);
  assert.match(capped.markdown, new RegExp(`Omitted earlier turns: ${capped.omittedTurns}`));
  assert.match(capped.markdown, /turn 4 /);
  assert.doesNotMatch(capped.markdown, /turn 1 /);
  assert.ok(capped.markdown.length <= 900);
  assert.equal(capped.markdown.endsWith(`${HANDOFF_ACK}\n`), true);
});

test("a single oversized turn is truncated and older turns count as omitted", () => {
  const thread = {
    id: "thread-one",
    cwd: "/repo",
    gitInfo: { branch: "main" },
    turns: [1, 2].map((number) => ({
      id: `turn-${number}`,
      items: [
        {
          type: "agentMessage",
          id: `agent-${number}`,
          text: `turn ${number} ${"y".repeat(2000)}`,
        },
      ],
    })),
  };
  const handoff = buildHandoff({ thread }, { maxChars: 800 });
  assert.equal(handoff.omittedTurns, 1);
  assert.equal(handoff.truncated, true);
  assert.match(handoff.markdown, /turn 2 /);
  assert.doesNotMatch(handoff.markdown, /turn 1 /);
  assert.match(handoff.markdown, /\[truncated\]/);
  assert.ok(handoff.markdown.length <= 800);
});

test("handoff files stay under the plugin data transfers directory", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-transfer-"));
  try {
    const written = writeHandoffFile(
      root,
      "thread-transfer-1",
      "hello\n",
      new Date("2026-12-08T01:02:03.000Z")
    );
    assert.equal(
      written,
      path.join(root, "transfers", "thread-transfer-1-20261208T010203Z.md")
    );
    assert.equal(fs.readFileSync(written, "utf8"), "hello\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
