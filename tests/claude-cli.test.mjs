/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import * as claudeCli from "../scripts/lib/claude-cli.mjs";
import {
  StreamParser,
  validateTurnCompletion,
  resolveModel,
  resolveEffort,
  resolveConfiguredEffort,
  resolveConfiguredModel,
  resolveDefaultModel,
  resolveClaudeBin,
  buildArgs,
  assertSettingSourcesSupported,
  branchReviewVersionWarning,
  settingSourcesGateSkipNote,
  cancelClaudeProcess,
  claudeAvailabilityFromProbe,
  EFFORT_ALIASES,
  VALID_EFFORTS,
  DEFAULT_MODEL,
  SANDBOX_READ_ONLY_BASH_TOOLS,
  SANDBOX_READ_ONLY_TOOLS,
  SANDBOX_TEMP_DIR,
  SANDBOX_SETTINGS,
  MAX_STREAM_PARSER_UNKNOWN_EVENTS,
  MAX_STREAM_PARSER_PARSE_ERRORS,
  MAX_STREAM_PARSER_TOOL_USES,
  MAX_STREAM_PARSER_TOUCHED_FILES,
} from "../scripts/lib/claude-cli.mjs";

// ===========================================================================
// StreamParser
// ===========================================================================

describe("StreamParser", () => {
  // ---- basic event parsing ------------------------------------------------

  it("parses a result event and marks receivedTerminalEvent", () => {
    const parser = new StreamParser();
    const resultEvent = JSON.stringify({
      type: "result",
      result: "done",
      session_id: "sess-1",
    });
    const events = parser.feed(resultEvent + "\n");
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "result");
    assert.equal(parser.state.receivedTerminalEvent, true);
    assert.equal(parser.state.sessionId, "sess-1");
    assert.equal(parser.state.finalMessage, "done");
  });

  it("captures terminal structured_output even when result text is empty", () => {
    const parser = new StreamParser();
    const resultEvent = JSON.stringify({
      type: "result",
      result: "",
      structured_output: { answer: "ALPHA" },
      session_id: "sess-structured",
    });

    parser.feed(resultEvent + "\n");

    assert.equal(parser.state.receivedTerminalEvent, true);
    assert.deepEqual(parser.state.structuredOutput, { answer: "ALPHA" });
    assert.equal(parser.state.finalMessage, "");
  });

  it("does not overwrite accumulated deltas with a shorter terminal suffix", () => {
    const parser = new StreamParser();
    const delta = JSON.stringify({
      type: "stream_event",
      session_id: "sess-tail",
      event: { delta: { type: "text_delta", text: "Finding 1\nFinding 2\nFinding 3" } },
    });
    const resultEvent = JSON.stringify({
      type: "result",
      session_id: "sess-tail",
      result: "Finding 3",
    });

    parser.feed(delta + "\n");
    parser.feed(resultEvent + "\n");

    assert.equal(
      parser.state.finalMessage,
      "Finding 1\nFinding 2\nFinding 3"
    );
  });

  it("upgrades accumulated deltas when the terminal result is a full superset", () => {
    const parser = new StreamParser();
    const delta = JSON.stringify({
      type: "stream_event",
      session_id: "sess-full",
      event: { delta: { type: "text_delta", text: "Finding 1\nFinding 2" } },
    });
    const resultEvent = JSON.stringify({
      type: "result",
      session_id: "sess-full",
      result: "Finding 1\nFinding 2\nFinding 3",
    });

    parser.feed(delta + "\n");
    parser.feed(resultEvent + "\n");

    assert.equal(
      parser.state.finalMessage,
      "Finding 1\nFinding 2\nFinding 3"
    );
  });

  it("prefers the terminal result when both payloads are non-empty and disagree", () => {
    const parser = new StreamParser();
    const delta = JSON.stringify({
      type: "stream_event",
      session_id: "sess-disjoint",
      event: { delta: { type: "text_delta", text: "Structured review body" } },
    });
    const resultEvent = JSON.stringify({
      type: "result",
      session_id: "sess-disjoint",
      result: "Metadata wrapper",
    });

    parser.feed(delta + "\n");
    parser.feed(resultEvent + "\n");

    assert.equal(parser.state.finalMessage, "Metadata wrapper");
  });

  it("keeps accumulated deltas when the terminal result is empty", () => {
    const parser = new StreamParser();
    const delta = JSON.stringify({
      type: "stream_event",
      session_id: "sess-empty-terminal",
      event: { delta: { type: "text_delta", text: "Structured review body" } },
    });
    const resultEvent = JSON.stringify({
      type: "result",
      session_id: "sess-empty-terminal",
      result: "",
    });

    parser.feed(delta + "\n");
    parser.feed(resultEvent + "\n");

    assert.equal(parser.state.finalMessage, "Structured review body");
  });

  it("parses a text_delta stream_event", () => {
    const parser = new StreamParser();
    const evt = JSON.stringify({
      type: "stream_event",
      session_id: "sess-2",
      event: { delta: { type: "text_delta", text: "hello" } },
    });
    const events = parser.feed(evt + "\n");
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "text");
    assert.equal(events[0].text, "hello");
    assert.equal(events[0].message, "hello");
    assert.equal(events[0].phase, "running");
    assert.equal(parser.state.finalMessage, "hello");
  });

  it("parses a content_block_delta text_delta from newer stream-json output", () => {
    const parser = new StreamParser();
    const evt = JSON.stringify({
      type: "stream_event",
      session_id: "sess-cbd",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "chunk" },
      },
    });
    const events = parser.feed(evt + "\n");
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "text");
    assert.equal(events[0].text, "chunk");
    assert.equal(events[0].message, "chunk");
    assert.equal(events[0].phase, "running");
    assert.equal(events[0].threadId, "sess-cbd");
    assert.equal(parser.state.finalMessage, "chunk");
  });

  it("parses a content_block_delta thinking_delta as progress", () => {
    const parser = new StreamParser();
    const evt = JSON.stringify({
      type: "stream_event",
      session_id: "sess-think",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "planning" },
      },
    });
    const events = parser.feed(evt + "\n");
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "thinking");
    assert.equal(events[0].message, "planning");
    assert.equal(events[0].phase, "thinking");
    assert.equal(events[0].threadId, "sess-think");
  });

  it("parses a tool_use content_block_start event", () => {
    const parser = new StreamParser();
    const evt = JSON.stringify({
      type: "stream_event",
      event: {
        type: "content_block_start",
        content_block: { type: "tool_use", name: "Read", input: { path: "/a" } },
      },
    });
    const events = parser.feed(evt + "\n");
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "tool_use");
    assert.equal(events[0].tool, "Read");
    assert.deepEqual(events[0].input, { path: "/a" });
    assert.equal(events[0].message, "Using tool: Read");
    assert.equal(events[0].phase, "tool");
    assert.equal(parser.state.toolUses.length, 1);
  });

  it("parses system api_retry event", () => {
    const parser = new StreamParser();
    const evt = JSON.stringify({ type: "system", subtype: "api_retry", message: "retrying" });
    const events = parser.feed(evt + "\n");
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "system");
    assert.equal(events[0].subtype, "api_retry");
  });

  it("returns null for unknown event types and tracks them", () => {
    const parser = new StreamParser();
    const evt = JSON.stringify({ type: "unknown_event", data: "x" });
    const events = parser.feed(evt + "\n");
    assert.equal(events.length, 0);
    assert.equal(parser.state.unknownEvents.length, 1);
    assert.equal(parser.state.unknownEvents[0].type, "unknown_event");
  });

  it("caps unknown event history to the configured maximum", () => {
    const parser = new StreamParser();

    for (let i = 0; i < MAX_STREAM_PARSER_UNKNOWN_EVENTS + 7; i++) {
      parser.feed(JSON.stringify({ type: `unknown_${i}` }) + "\n");
    }

    assert.equal(parser.state.unknownEvents.length, MAX_STREAM_PARSER_UNKNOWN_EVENTS);
    assert.equal(parser.state.unknownEvents[0].type, "unknown_7");
    assert.equal(
      parser.state.unknownEvents.at(-1).type,
      `unknown_${MAX_STREAM_PARSER_UNKNOWN_EVENTS + 6}`
    );
  });

  it("skips blank lines", () => {
    const parser = new StreamParser();
    const events = parser.feed("\n\n\n");
    assert.equal(events.length, 0);
  });

  // ---- chunk-boundary buffering ------------------------------------------

  it("buffers incomplete JSON across chunks", () => {
    const parser = new StreamParser();
    const full = JSON.stringify({ type: "result", result: "ok", session_id: "s1" });
    const mid = Math.floor(full.length / 2);

    // first chunk — incomplete line, no events
    const events1 = parser.feed(full.slice(0, mid));
    assert.equal(events1.length, 0);

    // second chunk — completes the line
    const events2 = parser.feed(full.slice(mid) + "\n");
    assert.equal(events2.length, 1);
    assert.equal(events2[0].kind, "result");
    assert.equal(parser.state.receivedTerminalEvent, true);
  });

  it("handles multiple events in a single chunk", () => {
    const parser = new StreamParser();
    const ev1 = JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "a" } } });
    const ev2 = JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "b" } } });
    const events = parser.feed(ev1 + "\n" + ev2 + "\n");
    assert.equal(events.length, 2);
    assert.equal(parser.state.finalMessage, "ab");
  });

  // ---- flush -------------------------------------------------------------

  it("flush() processes remaining buffer content", () => {
    const parser = new StreamParser();
    const evt = JSON.stringify({ type: "result", result: "final", session_id: "s2" });
    // feed without trailing newline
    parser.feed(evt);
    assert.equal(parser.state.receivedTerminalEvent, false);

    const flushed = parser.flush();
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].kind, "result");
    assert.equal(parser.state.receivedTerminalEvent, true);
  });

  it("flush() on empty buffer returns empty array", () => {
    const parser = new StreamParser();
    assert.deepEqual(parser.flush(), []);
  });

  it("flush() on whitespace-only buffer returns empty array", () => {
    const parser = new StreamParser();
    parser.feed("   ");
    assert.deepEqual(parser.flush(), []);
  });

  // ---- parse error handling -----------------------------------------------

  it("records parse errors for invalid JSON", () => {
    const parser = new StreamParser();
    const events = parser.feed("not valid json\n");
    assert.equal(events.length, 0);
    assert.equal(parser.state.unresolvedParseErrors, 1);
    assert.equal(parser.state.parseErrors.length, 1);
    assert.ok(parser.state.parseErrors[0].line.includes("not valid json"));
  });

  it("caps stored parse error samples while keeping the total unresolved count", () => {
    const parser = new StreamParser();

    for (let i = 0; i < MAX_STREAM_PARSER_PARSE_ERRORS + 9; i++) {
      parser.feed(`not valid json ${i}\n`);
    }

    assert.equal(parser.state.unresolvedParseErrors, MAX_STREAM_PARSER_PARSE_ERRORS + 9);
    assert.equal(parser.state.parseErrors.length, MAX_STREAM_PARSER_PARSE_ERRORS);
    assert.ok(parser.state.parseErrors[0].line.includes(`not valid json 9`));
  });

  it("caps stored tool-use samples and touched file tracking", () => {
    const parser = new StreamParser();
    const total = MAX_STREAM_PARSER_TOOL_USES + 11;

    for (let i = 0; i < total; i++) {
      parser.feed(
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            content_block: {
              type: "tool_use",
              name: i % 2 === 0 ? "Write" : "Edit",
              input: { file_path: `/tmp/file-${i}.txt` },
            },
          },
        }) + "\n"
      );
    }

    assert.equal(parser.state.toolUses.length, MAX_STREAM_PARSER_TOOL_USES);
    assert.equal(parser.state.toolUses[0].input.file_path, "/tmp/file-11.txt");
    assert.equal(
      parser.state.toolUses.at(-1).input.file_path,
      `/tmp/file-${total - 1}.txt`
    );
    assert.equal(parser.state.touchedFiles.length, MAX_STREAM_PARSER_TOUCHED_FILES);
    assert.equal(parser.state.touchedFiles[0], "/tmp/file-11.txt");
    assert.equal(
      parser.state.touchedFiles.at(-1),
      `/tmp/file-${total - 1}.txt`
    );
  });

  // ---- session_id extraction ----------------------------------------------

  it("extracts session_id from first event only", () => {
    const parser = new StreamParser();
    const ev1 = JSON.stringify({ type: "stream_event", session_id: "first", event: { delta: { type: "text_delta", text: "x" } } });
    const ev2 = JSON.stringify({ type: "stream_event", session_id: "second", event: { delta: { type: "text_delta", text: "y" } } });
    parser.feed(ev1 + "\n" + ev2 + "\n");
    assert.equal(parser.state.sessionId, "first");
  });
});

// ===========================================================================
// validateTurnCompletion
// ===========================================================================

describe("validateTurnCompletion", () => {
  it("returns completed for exit 0 with terminal event", () => {
    const state = { receivedTerminalEvent: true, unresolvedParseErrors: 0, unknownEvents: [] };
    const result = validateTurnCompletion(state, 0);
    assert.equal(result.status, "completed");
  });

  it("returns unknown for exit 0 without terminal event", () => {
    const state = { receivedTerminalEvent: false, unresolvedParseErrors: 0, unknownEvents: [] };
    const result = validateTurnCompletion(state, 0);
    assert.equal(result.status, "unknown");
    assert.ok(result.warning.includes("No terminal result event"));
  });

  it("returns failed for non-zero exit code", () => {
    const state = { receivedTerminalEvent: true, unresolvedParseErrors: 0, unknownEvents: [] };
    const result = validateTurnCompletion(state, 1);
    assert.equal(result.status, "failed");
    assert.equal(result.exitCode, 1);
  });

  it("gives the terminal event's errors as the reason for a failed turn", () => {
    const parser = new StreamParser();
    parser.feed(
      JSON.stringify({
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
        errors: ["Reached maximum number of turns (5)"],
      }) + "\n"
    );
    const result = validateTurnCompletion(parser.state, 1);
    assert.equal(result.status, "failed");
    assert.equal(result.warning, "Reached maximum number of turns (5)");
  });

  it("returns unknown when there are unresolved parse errors", () => {
    const state = { receivedTerminalEvent: true, unresolvedParseErrors: 3, unknownEvents: [] };
    const result = validateTurnCompletion(state, 0);
    assert.equal(result.status, "unknown");
    assert.ok(result.warning.includes("3 unrecovered parse errors"));
  });

  it("returns completed even when unknown events exist (protocol drift)", () => {
    const state = { receivedTerminalEvent: true, unresolvedParseErrors: 0, unknownEvents: [{ type: "new_type", ts: 1 }] };
    const result = validateTurnCompletion(state, 0);
    assert.equal(result.status, "completed");
  });
});

describe("cancelClaudeProcess", () => {
  it("uses Windows process-tree termination after identity validation", async () => {
    let termination = null;
    const result = await cancelClaudeProcess(12345, "recorded-identity", {
      platform: "win32",
      validateProcessIdentityImpl: () => true,
      terminateProcessTreeImpl: (pid, options) => {
        termination = { pid, options };
        return {
          attempted: true,
          delivered: true,
          method: "taskkill",
        };
      },
    });

    assert.deepEqual(result, { cancelled: true });
    assert.deepEqual(termination, {
      pid: 12345,
      options: { platform: "win32" },
    });
  });

  it("returns cancel_failed details when Windows termination throws", async () => {
    const result = await cancelClaudeProcess(12345, "recorded-identity", {
      platform: "win32",
      validateProcessIdentityImpl: () => true,
      terminateProcessTreeImpl: () => {
        throw new Error("taskkill access denied");
      },
    });

    assert.deepEqual(result, {
      cancelled: false,
      note: "taskkill access denied",
    });
  });

  it("does not treat EPERM as a dead process group", async () => {
    const denied = Object.assign(new Error("denied"), { code: "EPERM" });
    const result = await cancelClaudeProcess(12345, "recorded-identity", {
      platform: "linux",
      validateProcessIdentityImpl: () => true,
      killImpl: () => {
        throw denied;
      },
    });
    assert.deepEqual(result, {
      cancelled: false,
      note: "Operation not permitted",
    });
  });

  it("falls back to a direct kill when the process group signal is denied", async () => {
    const calls = [];
    const result = await cancelClaudeProcess(12345, "recorded-identity", {
      platform: "linux",
      validateProcessIdentityImpl: () => true,
      killImpl: (pid, signal) => {
        calls.push([pid, signal]);
        if (pid < 0) {
          throw Object.assign(new Error("denied"), { code: "EPERM" });
        }
        if (signal === 0) {
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        }
      },
    });
    assert.equal(result.cancelled, true);
    assert.deepEqual(calls[0], [-12345, "SIGTERM"]);
    assert.deepEqual(calls[1], [12345, "SIGTERM"]);
  });

  it("sends SIGKILL when the leader is gone but the group is still alive", async () => {
    const calls = [];
    let killed = false;
    const gone = Object.assign(new Error("gone"), { code: "ESRCH" });
    const result = await cancelClaudeProcess(12345, "recorded-identity", {
      platform: "linux",
      groupWaitMs: 0,
      validateProcessIdentityImpl: () => true,
      killImpl: (pid, signal) => {
        calls.push([pid, signal]);
        if (signal === "SIGKILL") {
          killed = true;
          return;
        }
        if (killed) throw gone;
        if (signal === 0) {
          if (pid < 0) return;
          throw gone;
        }
      },
    });

    assert.equal(result.cancelled, true);
    assert.ok(calls.some(([pid, signal]) => pid === -12345 && signal === "SIGKILL"));
    assert.equal(calls.some(([pid, signal]) => pid > 0 && signal === 0), false);
  });

  it("treats ESRCH on the group probe as a dead group", async () => {
    const calls = [];
    const result = await cancelClaudeProcess(12345, "recorded-identity", {
      platform: "linux",
      groupWaitMs: 0,
      validateProcessIdentityImpl: () => true,
      killImpl: (pid, signal) => {
        calls.push([pid, signal]);
        if (signal === "SIGTERM" && pid < 0) return;
        if (signal === 0 && pid < 0) {
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        }
        throw new Error(`unexpected kill ${pid} ${signal}`);
      },
    });

    assert.deepEqual(result, { cancelled: true });
    assert.equal(calls.some(([, signal]) => signal === "SIGKILL"), false);
  });

  it("treats a zombie leader with no live peer as a dead group", async () => {
    const calls = [];
    const pid = 2147483001;
    const result = await cancelClaudeProcess(pid, "recorded-identity", {
      platform: "linux",
      groupWaitMs: 0,
      validateProcessIdentityImpl: () => true,
      spawnSyncImpl: (command) => {
        assert.equal(command, "ps");
        return { status: 0, stdout: `${pid} ${pid} Z\n`, stderr: "" };
      },
      killImpl: (target, signal) => {
        calls.push([target, signal]);
        if (signal === "SIGTERM" && target < 0) return;
        if (signal === 0 && target < 0) return;
        throw Object.assign(new Error(`unexpected kill ${target} ${signal}`), {
          code: "ESRCH",
        });
      },
    });

    assert.deepEqual(result, { cancelled: true });
    assert.equal(calls.some(([, signal]) => signal === "SIGKILL"), false);
  });

  it("sends SIGKILL when a zombie leader still has a live peer", async () => {
    const calls = [];
    let killed = false;
    const pid = 2147483002;
    const gone = Object.assign(new Error("gone"), { code: "ESRCH" });
    const result = await cancelClaudeProcess(pid, "recorded-identity", {
      platform: "linux",
      groupWaitMs: 0,
      validateProcessIdentityImpl: () => true,
      spawnSyncImpl: () => ({
        status: 0,
        stdout: `${pid} ${pid} Z\n77 ${pid} S\n`,
        stderr: "",
      }),
      killImpl: (target, signal) => {
        calls.push([target, signal]);
        if (signal === "SIGKILL") {
          killed = true;
          return;
        }
        if (killed) throw gone;
        if (signal === "SIGTERM" && target < 0) return;
        if (signal === 0 && target < 0) return;
        throw gone;
      },
    });

    assert.equal(result.cancelled, true);
    assert.equal(result.note, undefined);
    assert.ok(calls.some(([target, signal]) => target === -pid && signal === "SIGKILL"));
  });

  it("uses the injected killImpl after an inconclusive group probe", async () => {
    const calls = [];
    let killed = false;
    const denied = Object.assign(new Error("denied"), { code: "EPERM" });
    const gone = Object.assign(new Error("gone"), { code: "ESRCH" });
    const result = await cancelClaudeProcess(12345, "recorded-identity", {
      platform: "linux",
      groupWaitMs: 0,
      validateProcessIdentityImpl: () => true,
      killImpl: (pid, signal) => {
        calls.push([pid, signal]);
        if (signal === "SIGKILL") {
          killed = true;
          return;
        }
        if (killed) throw gone;
        if (pid < 0) throw denied;
      },
    });

    assert.equal(result.cancelled, true);
    assert.ok(calls.some(([pid, signal]) => pid === 12345 && signal === 0));
    assert.ok(calls.some(([pid, signal]) => pid === -12345 && signal === "SIGKILL"));
  });

  it("sends SIGKILL when the leader identity is gone but the group is alive", async () => {
    const calls = [];
    let killed = false;
    let identityChecks = 0;
    const gone = Object.assign(new Error("gone"), { code: "ESRCH" });
    const result = await cancelClaudeProcess(12345, "recorded-identity", {
      platform: "linux",
      groupWaitMs: 0,
      validateProcessIdentityImpl: () => {
        identityChecks += 1;
        return identityChecks === 1;
      },
      killImpl: (pid, signal) => {
        calls.push([pid, signal]);
        if (signal === "SIGKILL") {
          killed = true;
          return;
        }
        if (killed) throw gone;
        if (signal === 0 && pid > 0) throw gone;
      },
    });

    assert.equal(result.cancelled, true);
    assert.equal(result.note, undefined);
    assert.ok(calls.some(([pid, signal]) => pid === -12345 && signal === "SIGKILL"));
  });

  it("does not send SIGKILL when the leader identity and the group are both gone", async () => {
    const calls = [];
    let probes = 0;
    let identityChecks = 0;
    const gone = Object.assign(new Error("gone"), { code: "ESRCH" });
    const result = await cancelClaudeProcess(12345, "recorded-identity", {
      platform: "linux",
      groupWaitMs: 0,
      validateProcessIdentityImpl: () => {
        identityChecks += 1;
        return identityChecks === 1;
      },
      killImpl: (pid, signal) => {
        calls.push([pid, signal]);
        if (signal === "SIGTERM") return;
        if (signal === 0 && pid < 0) {
          probes += 1;
          if (probes === 1) return;
        }
        throw gone;
      },
    });

    assert.deepEqual(result, {
      cancelled: true,
      note: "Process exited during SIGTERM wait",
    });
    assert.equal(calls.some(([, signal]) => signal === "SIGKILL"), false);
  });
});

// ===========================================================================
// resolveModel
// ===========================================================================

describe("resolveModel", () => {
  it("canonicalizes friendly model aliases case-insensitively", () => {
    for (const alias of ["fable", "opus", "sonnet", "haiku"]) {
      assert.equal(resolveModel(alias), alias);
      assert.equal(resolveModel(alias.toUpperCase()), alias);
      assert.equal(resolveModel(`${alias[0].toUpperCase()}${alias.slice(1)}`), alias);
    }
  });

  it("passes other aliases, full IDs, and provider-specific names through unchanged", () => {
    for (const alias of ["default", "best", "opusplan", "opus[1m]", "sonnet[1m]"]) {
      assert.equal(resolveModel(alias), alias);
    }
    assert.equal(resolveModel("claude-fable-5"), "claude-fable-5");
    assert.equal(resolveModel("CLAUDE-FABLE-5"), "CLAUDE-FABLE-5");
    assert.equal(
      resolveModel("Us.Anthropic.Claude-Opus-Custom"),
      "Us.Anthropic.Claude-Opus-Custom"
    );
  });

  it("returns undefined for null/undefined input", () => {
    assert.equal(resolveModel(null), undefined);
    assert.equal(resolveModel(undefined), undefined);
  });

  it("returns undefined for blank input", () => {
    assert.equal(resolveModel(""), undefined);
    assert.equal(resolveModel("   "), undefined);
  });

  it("trims surrounding whitespace before canonicalizing friendly aliases", () => {
    assert.equal(resolveModel("  OpUs  "), "opus");
    assert.equal(resolveModel("  claude-fable-5  "), "claude-fable-5");
  });
});

// ===========================================================================
// resolveDefaultModel / effort defaults
// ===========================================================================

describe("resolveDefaultModel", () => {
  let savedDefaultModel;
  beforeEach(() => {
    savedDefaultModel = process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL;
    delete process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL;
  });
  afterEach(() => {
    if (savedDefaultModel === undefined) {
      delete process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL;
    } else {
      process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL = savedDefaultModel;
    }
  });

  it("uses the configured default for omitted or blank model arguments", () => {
    process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL = "  provider-model  ";
    for (const model of [undefined, null, "", "   "]) {
      assert.equal(resolveDefaultModel(model), "provider-model");
    }
    assert.deepEqual(
      buildArgs("test", { model: resolveDefaultModel() }),
      ["-p", "--output-format", "json", "--model", "provider-model"]
    );
  });

  it("prefers an explicit model over the configured default", () => {
    process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL = "sonnet";
    assert.equal(resolveDefaultModel("provider-model"), "provider-model");
  });

  it("falls back to opus when the configured default is empty or whitespace", () => {
    for (const value of ["", "   "]) {
      process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL = value;
      assert.equal(resolveDefaultModel(), "opus");
    }
  });

  it("returns 'opus' when model is null/undefined/empty", () => {
    assert.equal(resolveDefaultModel(null), "opus");
    assert.equal(resolveDefaultModel(undefined), "opus");
    assert.equal(resolveDefaultModel(""), "opus");
    assert.equal(resolveDefaultModel("   "), "opus");
  });

  it("passes through an explicit model", () => {
    assert.equal(resolveDefaultModel("sonnet"), "sonnet");
    assert.equal(resolveDefaultModel("fable"), "fable");
    assert.equal(resolveDefaultModel("haiku"), "haiku");
    assert.equal(resolveDefaultModel("claude-opus-4-7"), "claude-opus-4-7");
  });

  it("exposes DEFAULT_MODEL constant as 'opus'", () => {
    assert.equal(DEFAULT_MODEL, "opus");
  });
});

describe("effort defaults", () => {
  let savedEffort;
  beforeEach(() => {
    savedEffort = process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT;
    delete process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT;
  });
  afterEach(() => {
    if (savedEffort === undefined) {
      delete process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT;
    } else {
      process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT = savedEffort;
    }
  });

  it("does not export a per-model effort table", () => {
    assert.equal("DEFAULT_EFFORT_BY_MODEL" in claudeCli, false);
    assert.equal("resolveDefaultEffort" in claudeCli, false);
    assert.equal(typeof resolveConfiguredEffort, "function");
  });

  it("omits --effort for every friendly alias unless the caller asks", () => {
    // Which effort levels each alias supports is Claude Code's to decide.
    // Emitting nothing lets the host apply its own per-model default.
    for (const alias of ["fable", "opus", "sonnet", "haiku"]) {
      assert.equal(buildArgs("p", { model: alias }).includes("--effort"), false);
    }
  });

  it("omits whitespace-only --model / --effort instead of pushing undefined", () => {
    // Both resolvers return undefined for blank input; pushing that into argv
    // throws ERR_INVALID_ARG_TYPE in spawn().
    const args = buildArgs("p", { model: "   ", effort: "  " });
    assert.equal(args.includes("--model"), false);
    assert.equal(args.includes("--effort"), false);
    assert.equal(
      args.every((value) => typeof value === "string"),
      true
    );
  });
});

// ===========================================================================
// resolveEffort
// ===========================================================================

describe("resolveEffort", () => {
  it("maps 'none' to 'low'", () => {
    assert.equal(resolveEffort("none"), "low");
  });

  it("maps 'minimal' to 'low'", () => {
    assert.equal(resolveEffort("minimal"), "low");
  });

  it("maps 'low' to 'low'", () => {
    assert.equal(resolveEffort("low"), "low");
  });

  it("maps 'medium' to 'medium'", () => {
    assert.equal(resolveEffort("medium"), "medium");
  });

  it("maps 'high' to 'high'", () => {
    assert.equal(resolveEffort("high"), "high");
  });

  it("passes 'xhigh' through as a first-class effort", () => {
    assert.equal(resolveEffort("xhigh"), "xhigh");
  });

  it("maps 'max' to 'max'", () => {
    assert.equal(resolveEffort("max"), "max");
  });

  it("normalizes canonical effort values to lowercase", () => {
    assert.equal(resolveEffort("HIGH"), "high");
    assert.equal(resolveEffort("XHIGH"), "xhigh");
  });

  it("throws on unsupported effort values", () => {
    assert.throws(
      () => resolveEffort("ultra"),
      /Unsupported effort "ultra"/
    );
  });

  it("returns undefined for null/undefined input", () => {
    assert.equal(resolveEffort(null), undefined);
    assert.equal(resolveEffort(undefined), undefined);
  });

  it("VALID_EFFORTS contains low, medium, high, xhigh, max", () => {
    assert.ok(VALID_EFFORTS.has("low"));
    assert.ok(VALID_EFFORTS.has("medium"));
    assert.ok(VALID_EFFORTS.has("high"));
    assert.ok(VALID_EFFORTS.has("xhigh"));
    assert.ok(VALID_EFFORTS.has("max"));
    assert.equal(VALID_EFFORTS.size, 5);
  });

  it("EFFORT_ALIASES only contains legacy compatibility mappings", () => {
    assert.deepEqual(EFFORT_ALIASES, {
      none: "low",
      minimal: "low",
    });
  });
});

// ===========================================================================
// resolveClaudeBin
// ===========================================================================

describe("resolveClaudeBin", () => {
  it("prefers an explicit binary override", () => {
    assert.equal(
      resolveClaudeBin({
        env: { CC_PLUGIN_CODEX_CLAUDE_BIN: " C:\\custom\\claude.exe " },
        platform: "win32",
        homedir: "C:\\Users\\demo",
        existsSync: () => false,
      }),
      "C:\\custom\\claude.exe"
    );
  });

  it("finds the native package executable under a PATH npm prefix", () => {
    const expected =
      "D:\\tools\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "C:\\Windows;D:\\tools\\npm" },
        platform: "win32",
        homedir: "C:\\Users\\demo",
        existsSync: (candidate) => candidate === expected,
      }),
      expected
    );
  });

  it("finds a native Claude executable directly on PATH", () => {
    const expected = "D:\\tools\\claude.exe";
    assert.equal(
      resolveClaudeBin({
        env: { PATH: "C:\\Windows;D:\\tools" },
        platform: "win32",
        homedir: "C:\\Users\\demo",
        existsSync: (candidate) => candidate === expected,
      }),
      expected
    );
  });

  it("uses APPDATA when the npm prefix is not present in PATH", () => {
    const expected =
      "R:\\Profile\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    assert.equal(
      resolveClaudeBin({
        env: { APPDATA: "R:\\Profile" },
        platform: "win32",
        homedir: "C:\\Users\\demo",
        existsSync: (candidate) => candidate === expected,
      }),
      expected
    );
  });

  it("falls back to command lookup when no native executable is found", () => {
    assert.equal(
      resolveClaudeBin({
        env: {},
        platform: "win32",
        homedir: "C:\\Users\\demo",
        existsSync: () => false,
      }),
      "claude"
    );
  });

  it("deduplicates Windows search roots case-insensitively", () => {
    const checked = [];
    resolveClaudeBin({
      env: { PATH: "C:\\NPM;c:\\npm" },
      platform: "win32",
      homedir: "C:\\Users\\demo",
      existsSync: (candidate) => {
        checked.push(candidate);
        return false;
      },
    });
    assert.equal(checked.length, 4);
    assert.equal(
      checked[0].toLowerCase(),
      "c:\\npm\\claude.exe"
    );
  });
});

// ===========================================================================
// buildArgs
// ===========================================================================

describe("configured effort", () => {
  let savedEffort;
  beforeEach(() => {
    savedEffort = process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT;
    delete process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT;
  });
  afterEach(() => {
    if (savedEffort === undefined) {
      delete process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT;
    } else {
      process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT = savedEffort;
    }
  });

  it("uses CC_PLUGIN_CODEX_DEFAULT_EFFORT when --effort is omitted", () => {
    process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT = "  HIGH  ";
    assert.equal(resolveConfiguredEffort(), "high");
    assert.equal(resolveConfiguredEffort(undefined), "high");
    assert.equal(resolveConfiguredEffort("   "), "high");
  });

  it("prefers an explicit effort over the configured default", () => {
    process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT = "high";
    assert.equal(resolveConfiguredEffort("low"), "low");
    assert.equal(resolveConfiguredEffort("none"), "low");
  });

  it("returns undefined when the configured effort is unset or blank", () => {
    assert.equal(resolveConfiguredEffort(), undefined);
    for (const value of ["", "   "]) {
      process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT = value;
      assert.equal(resolveConfiguredEffort(), undefined);
    }
  });

  it("rejects an invalid configured effort", () => {
    process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT = "ultra";
    assert.throws(
      () => resolveConfiguredEffort(),
      /Unsupported effort "ultra"/
    );
  });
});

describe("buildArgs", () => {
  let savedModel;
  let savedEffort;
  beforeEach(() => {
    savedModel = process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL;
    savedEffort = process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT;
    delete process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL;
    delete process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT;
  });
  afterEach(() => {
    if (savedModel === undefined) delete process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL;
    else process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL = savedModel;
    if (savedEffort === undefined) delete process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT;
    else process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT = savedEffort;
  });

  it("always starts with -p", () => {
    const args = buildArgs("prompt");
    assert.equal(args[0], "-p");
  });

  it("keeps the prompt out of argv so it can be sent through stdin", () => {
    const prompt = "x".repeat(70_000);
    const args = buildArgs(prompt);
    assert.ok(!args.includes("--"));
    assert.ok(!args.includes(prompt));
  });

  it("defaults output format to json", () => {
    const args = buildArgs("p");
    const idx = args.indexOf("--output-format");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], "json");
  });

  it("stream-json format includes verbose and include-partial-messages", () => {
    const args = buildArgs("p", { outputFormat: "stream-json" });
    assert.ok(args.includes("--verbose"));
    assert.ok(args.includes("--include-partial-messages"));
    const idx = args.indexOf("--output-format");
    assert.equal(args[idx + 1], "stream-json");
  });

  it("includes --no-session-persistence when set", () => {
    const args = buildArgs("p", { noSessionPersistence: true });
    assert.ok(args.includes("--no-session-persistence"));
  });

  it("does not include --no-session-persistence when not set", () => {
    const args = buildArgs("p", {});
    assert.ok(!args.includes("--no-session-persistence"));
  });

  it("includes the model alias unchanged", () => {
    const args = buildArgs("p", { model: "sonnet" });
    const idx = args.indexOf("--model");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], "sonnet");
  });

  it("includes the native fable alias unchanged", () => {
    const args = buildArgs("p", { model: "fable" });
    const idx = args.indexOf("--model");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], "fable");
  });

  it("adds env model and effort only when those variables are set", () => {
    // buildArgs forwards the caller's choice. The gate resolves env first and
    // passes null as the model fallback so an unset model does not become opus.
    const launch = () => ({
      model: resolveConfiguredModel(undefined, null),
      effort: resolveConfiguredEffort(),
    });
    const unset = buildArgs("p", launch());
    assert.equal(unset.includes("--model"), false);
    assert.equal(unset.includes("--effort"), false);

    process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL = "  Sonnet  ";
    const modelOnly = buildArgs("p", launch());
    assert.equal(modelOnly[modelOnly.indexOf("--model") + 1], "sonnet");
    assert.equal(modelOnly.includes("--effort"), false);

    delete process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL;
    process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT = " HIGH ";
    const effortOnly = buildArgs("p", launch());
    assert.equal(effortOnly.includes("--model"), false);
    assert.equal(effortOnly[effortOnly.indexOf("--effort") + 1], "high");

    process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL = "haiku";
    const configured = buildArgs("p", launch());
    assert.equal(configured[configured.indexOf("--model") + 1], "haiku");
    assert.equal(configured[configured.indexOf("--effort") + 1], "high");
  });

  it("lets an explicit model and effort win over the env defaults", () => {
    process.env.CC_PLUGIN_CODEX_DEFAULT_MODEL = "sonnet";
    process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT = "high";
    const args = buildArgs("p", {
      model: resolveConfiguredModel("haiku"),
      effort: resolveConfiguredEffort("low"),
    });
    assert.equal(args[args.indexOf("--model") + 1], "haiku");
    assert.equal(args[args.indexOf("--effort") + 1], "low");
  });

  it("rejects an invalid env effort instead of dropping it", () => {
    process.env.CC_PLUGIN_CODEX_DEFAULT_EFFORT = "ultra";
    assert.throws(() => resolveConfiguredEffort(), /Unsupported effort "ultra"/);
    assert.doesNotThrow(() => buildArgs("p"));
  });

  it("includes --effort with resolved effort", () => {
    const args = buildArgs("p", { effort: "xhigh" });
    const idx = args.indexOf("--effort");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], "xhigh");
  });

  it("passes 'max' through as --effort max when explicitly requested", () => {
    const args = buildArgs("p", { effort: "max" });
    const idx = args.indexOf("--effort");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], "max");
  });

  it("passes an empty --tools value through unchanged", () => {
    const args = buildArgs("p", { tools: "" });
    const idx = args.indexOf("--tools");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], "");
  });

  it("omits --tools when the caller does not set it", () => {
    assert.equal(buildArgs("p").includes("--tools"), false);
  });

  it("includes --session-id when provided", () => {
    const args = buildArgs("p", { sessionId: "sid-123" });
    const idx = args.indexOf("--session-id");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], "sid-123");
  });

  it("includes --resume when resumeSessionId is provided", () => {
    const args = buildArgs("p", { resumeSessionId: "rsid-456" });
    const idx = args.indexOf("--resume");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], "rsid-456");
  });

  it("includes --allowedTools as separate flags per tool", () => {
    const tools = ["Read", "Glob", "Bash(git diff:*)"];
    const args = buildArgs("p", { allowedTools: tools });
    const toolArgs = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--allowedTools") toolArgs.push(args[i + 1]);
    }
    assert.deepEqual(toolArgs, tools);
  });

  it("includes --max-turns as string", () => {
    const args = buildArgs("p", { maxTurns: 5 });
    const idx = args.indexOf("--max-turns");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], "5");
  });

  it("includes --json-schema as stringified JSON", () => {
    const schema = { type: "object", properties: { x: { type: "string" } } };
    const args = buildArgs("p", { jsonSchema: schema });
    const idx = args.indexOf("--json-schema");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], JSON.stringify(schema));
  });

  it("includes --system-prompt when provided", () => {
    const args = buildArgs("p", { systemPrompt: "Be helpful" });
    const idx = args.indexOf("--system-prompt");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], "Be helpful");
  });

  it("includes --permission-mode when provided", () => {
    const args = buildArgs("p", { permissionMode: "dontAsk" });
    const idx = args.indexOf("--permission-mode");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], "dontAsk");
  });

  it("includes --settings when settingsFile is provided", () => {
    const args = buildArgs("p", { settingsFile: "/tmp/s.json" });
    const idx = args.indexOf("--settings");
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], "/tmp/s.json");
  });

  it("includes --setting-sources only when settingSources is provided", () => {
    const args = buildArgs("p", { settingSources: "user" });
    assert.equal(args[args.indexOf("--setting-sources") + 1], "user");
    assert.equal(buildArgs("p", {}).includes("--setting-sources"), false);
  });
});

// ===========================================================================
// assertSettingSourcesSupported
// ===========================================================================

describe("assertSettingSourcesSupported", () => {
  it("accepts Claude Code 2.1.281 and later", () => {
    for (const output of ["2.1.281 (Claude Code)", "2.1.283 (Claude Code)\r\n", "2.2.0", "3.0.0 (Claude Code)"]) {
      assert.doesNotThrow(() => assertSettingSourcesSupported(output), output);
    }
  });

  it("rejects releases with a known --setting-sources gap", () => {
    for (const output of ["2.1.280 (Claude Code)", "2.1.246 (Claude Code)", "2.1.210 (Claude Code)", "2.0.999", "1.9.300"]) {
      assert.throws(
        () => assertSettingSourcesSupported(output),
        /2\.1\.281 or later to review a branch, or a working tree or rescue/,
        output
      );
    }
  });

  it("rejects output that does not start with a release version", () => {
    for (const output of [
      "",
      "Claude Code",
      "claude CLI not found in PATH",
      "v2.1.283",
      "2.1.283-rc.1 (Claude Code)",
      "2.1.283.0",
      undefined,
    ]) {
      assert.throws(() => assertSettingSourcesSupported(output), /Cannot read a Claude Code release version/, String(output));
    }
  });
});

describe("claudeAvailabilityFromProbe", () => {
  it("keeps a missing binary as not found", () => {
    const error = Object.assign(new Error("spawnSync claude ENOENT"), { code: "ENOENT" });
    const result = claudeAvailabilityFromProbe({ error, status: null });
    assert.equal(result.available, false);
    assert.equal(result.detail, "claude CLI not found in PATH");
  });

  it("reports a timeout without calling the CLI missing", () => {
    const error = Object.assign(new Error("spawnSync claude ETIMEDOUT"), { code: "ETIMEDOUT" });
    const result = claudeAvailabilityFromProbe({ error, status: null, signal: "SIGTERM" });
    assert.equal(result.available, false);
    assert.equal(result.detail, "claude --version failed: ETIMEDOUT");
    assert.doesNotMatch(result.detail, /not found in PATH/);
  });

  it("reports a non-zero exit with its status and stderr", () => {
    const result = claudeAvailabilityFromProbe({
      status: 1,
      stderr: "boom\n",
      stdout: "",
    });
    assert.equal(result.available, false);
    assert.equal(result.detail, "claude --version exited 1: boom");
    assert.doesNotMatch(result.detail, /not found in PATH/);
  });

  it("returns the version stdout when the probe succeeds", () => {
    const result = claudeAvailabilityFromProbe({
      status: 0,
      stdout: "2.1.337 (Claude Code)\n",
    });
    assert.deepEqual(result, {
      available: true,
      detail: "2.1.337 (Claude Code)",
    });
  });
});

describe("branchReviewVersionWarning", () => {
  it("warns for a release older than 2.1.281", () => {
    assert.match(
      branchReviewVersionWarning("2.1.280 (Claude Code)"),
      /Claude Code 2\.1\.280 is older than 2\.1\.281\. Branch reviews, the turn-end review gate, and a review or rescue whose checkout changes project config need Claude Code 2\.1\.281 or later\./
    );
  });

  it("stays quiet for 2.1.281, newer releases, and unreadable output", () => {
    assert.equal(branchReviewVersionWarning("2.1.281 (Claude Code)"), null);
    assert.equal(branchReviewVersionWarning("2.1.337 (Claude Code)"), null);
    assert.equal(branchReviewVersionWarning("claude wrapper 2.1.280"), null);
  });
});

describe("settingSourcesGateSkipNote", () => {
  it("skips an old or unreadable release and stays quiet at 2.1.281", () => {
    assert.match(settingSourcesGateSkipNote("2.1.280 (Claude Code)"), /this turn was not blocked/);
    assert.match(settingSourcesGateSkipNote("not a version"), /Cannot read a Claude Code release version/);
    assert.equal(settingSourcesGateSkipNote("2.1.281 (Claude Code)"), null);
    assert.equal(settingSourcesGateSkipNote("2.1.339 (Claude Code)"), null);
  });
});

// ===========================================================================
// SANDBOX_READ_ONLY_TOOLS constant
// ===========================================================================

describe("SANDBOX_READ_ONLY_TOOLS", () => {
  it("contains Read", () => assert.ok(SANDBOX_READ_ONLY_TOOLS.includes("Read")));
  it("contains Glob", () => assert.ok(SANDBOX_READ_ONLY_TOOLS.includes("Glob")));
  it("contains Grep", () => assert.ok(SANDBOX_READ_ONLY_TOOLS.includes("Grep")));
  it("contains explicit read-only git Bash patterns", () => {
    for (const pattern of SANDBOX_READ_ONLY_BASH_TOOLS) {
      assert.ok(SANDBOX_READ_ONLY_TOOLS.includes(pattern));
    }
    assert.ok(!SANDBOX_READ_ONLY_TOOLS.includes("Bash(git:*)"));
  });
  it("contains WebSearch", () => assert.ok(SANDBOX_READ_ONLY_TOOLS.includes("WebSearch")));
  it("contains WebFetch", () => assert.ok(SANDBOX_READ_ONLY_TOOLS.includes("WebFetch")));
  it("contains Agent(explore,plan)", () => assert.ok(SANDBOX_READ_ONLY_TOOLS.includes("Agent(explore,plan)")));
  it("has room for the explicit git allowlist", () => assert.ok(SANDBOX_READ_ONLY_TOOLS.length > 7));
  it("does not contain Write or Edit", () => {
    assert.ok(!SANDBOX_READ_ONLY_TOOLS.includes("Write"));
    assert.ok(!SANDBOX_READ_ONLY_TOOLS.includes("Edit"));
  });
});

// ===========================================================================
// SANDBOX_SETTINGS constant
// ===========================================================================

describe("SANDBOX_SETTINGS", () => {
  it("has read-only and workspace-write keys", () => {
    assert.ok("read-only" in SANDBOX_SETTINGS);
    assert.ok("workspace-write" in SANDBOX_SETTINGS);
  });

  it("read-only enables sandbox with allowWrite [SANDBOX_TEMP_DIR] and unrestricted network", () => {
    const s = SANDBOX_SETTINGS["read-only"].sandbox;
    assert.equal(s.enabled, true);
    assert.deepEqual(s.filesystem.allowWrite, [SANDBOX_TEMP_DIR]);
    // network is intentionally omitted so that WebFetch/WebSearch and Claude's
    // own API path remain reachable; review safety comes from removing Bash
    // from the allowlist instead.
    assert.equal(s.network, undefined);
  });

  it("workspace-write enables sandbox with allowWrite ['.', SANDBOX_TEMP_DIR]", () => {
    const s = SANDBOX_SETTINGS["workspace-write"].sandbox;
    assert.equal(s.enabled, true);
    assert.deepEqual(s.filesystem.allowWrite, [".", SANDBOX_TEMP_DIR]);
    assert.deepEqual(s.network.allowedDomains, []);
  });
});
