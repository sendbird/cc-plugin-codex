/**
 * Copyright 2026 Sendbird, Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = path.resolve(
  fileURLToPath(new URL("../", import.meta.url))
);

function read(relativePath) {
  return fs.readFileSync(path.join(PROJECT_ROOT, relativePath), "utf8");
}

test("public model contracts document native Fable support and host-owned effort defaults", () => {
  const contracts = [
    "README.md",
    "skills/review/SKILL.md",
    "skills/adversarial-review/SKILL.md",
    "skills/rescue/SKILL.md",
    "skills/transfer/SKILL.md",
    "internal-skills/cli-runtime/runtime.md",
  ];

  for (const contractPath of contracts) {
    const contract = read(contractPath);
    assert.match(contract, /fable/i, `${contractPath} must document Fable`);
    // Assert only what the plugin controls: no per-model effort default of its
    // own, and effort support attributed to Claude Code. Do not pin a claim
    // about how the CLI handles a specific model + effort pair; that is the
    // host's behavior and this plugin never observes it.
    assert.match(
      contract,
      /Claude Code (owns|defaults)[^\n]*effort|effort[^\n]*Claude Code/i,
      `${contractPath} must attribute effort defaults to Claude Code`
    );
    assert.doesNotMatch(
      contract,
      /default(s)? to `?high`? effort/i,
      `${contractPath} must not claim a plugin-owned per-model effort default`
    );
  }
});

test("readme and rescue metadata match the gate, session-end, and effort contracts", () => {
  const readme = read("README.md");
  const rescueAgent = read("skills/rescue/agents/openai.yaml");
  assert.match(rescueAgent, /<low\|medium\|high\|xhigh\|max>/);
  assert.match(readme, /The gate passes `--model` and `--effort`/);
  assert.doesNotMatch(readme, /The gate does not pass `--model` or `--effort`/);
  assert.doesNotMatch(readme, /still-running detached jobs are terminated/);
  assert.doesNotMatch(readme, /Jobs are terminated when the Codex session that owns them exits/);
});

test("model contracts delegate discovery and alias resolution to Claude Code", () => {
  const contracts = [
    "README.md",
    "skills/review/SKILL.md",
    "skills/adversarial-review/SKILL.md",
    "skills/rescue/SKILL.md",
    "skills/transfer/SKILL.md",
    "internal-skills/cli-runtime/runtime.md",
  ];

  for (const contractPath of contracts) {
    const contract = read(contractPath);
    assert.match(contract, /\/model/i, `${contractPath} must point to Claude Code model discovery`);
    assert.match(
      contract,
      /friendly aliases?[^\n]*lowercase/i,
      `${contractPath} must document friendly alias canonicalization`
    );
    assert.match(
      contract,
      /every other `--model` value[^\n]*unchanged/i,
      `${contractPath} must preserve non-friendly model values`
    );
  }

  for (const contractPath of contracts.filter((contractPath) => contractPath !== "README.md")) {
    const contract = read(contractPath);
    assert.match(
      contract,
      /Forward (?:an explicit )?`--model`(?: value)? unchanged to the companion/i,
      `${contractPath} must preserve the user's model value until the companion boundary`
    );
  }

  const implementation = [
    read("scripts/claude-companion.mjs"),
    read("scripts/lib/claude-cli.mjs"),
  ].join("\n");
  assert.doesNotMatch(implementation, /MODEL_ALIASES/);
  assert.doesNotMatch(implementation, /claude-(?:opus|sonnet|haiku)-\d/);
  assert.doesNotMatch(implementation, /\[1m\]/);
});

test("built-in child commands preserve the workspace for reserved job ids", () => {
  const skills = [
    ["rescue", "skills/rescue/SKILL.md"],
    ["review", "skills/review/SKILL.md"],
    ["adversarial review", "skills/adversarial-review/SKILL.md"],
  ];

  for (const [name, skillPath] of skills) {
    const skill = read(skillPath);
    assert.match(
      skill,
      /Whenever forwarding that reserved `--job-id`, also pass `--cwd <workspace-root>` using `workspaceRoot` from the same helper response/i,
      `${name} must keep reserved job ids in their workspace`,
    );
    assert.match(
      skill,
      /include the matching `--cwd <workspace-root>` whenever the (?:exact )?command (?:contains|includes) (?:that )?reserved `--job-id/i,
      `${name} child command must forward the reserved job workspace`,
    );
  }
});

test("internal runtime references keep the active-root and notification invariants", () => {
  const reviewRuntime = read("internal-skills/review-runtime/runtime.md");
  const rescueRuntime = read("internal-skills/cli-runtime/runtime.md");
  const activeRootPattern = /<plugin-root>\/scripts\/claude-companion\.mjs/i;

  assert.match(reviewRuntime, /resolved the active plugin root/i);
  assert.match(reviewRuntime, activeRootPattern);
  assert.match(reviewRuntime, /Do not derive a new runtime path from this document or the current working tree/i);
  assert.match(reviewRuntime, /Never emit an empty routing placeholder such as `--owner-session-id {2}--job-id`/i);
  assert.match(reviewRuntime, /in the foreground, not as a background terminal\/session/i);
  assert.match(reviewRuntime, /Do not start a second command or a detached process, and do not return before the companion command exits/i);
  assert.match(reviewRuntime, /if the available shell tool is `exec_command`, call it in non-interactive mode with the longest `yield_time_ms` it allows; if it returns a session id before the command exits, keep waiting on that same session with `write_stdin` and empty `chars` until it exits/i);
  assert.match(reviewRuntime, /`sandbox_permissions: "require_escalated"`/i);
  assert.match(reviewRuntime, /contact the Claude API for this requested review/i);
  assert.match(reviewRuntime, /Do not first try the companion command in the default network-disabled sandbox/i);
  assert.match(reviewRuntime, /mention the tool name `send_input` literally/i);
  assert.match(reviewRuntime, /exact tool shape `send_input\(\{ target: <parent-thread-id>, message: <steering-message> \}\)`/i);
  assert.match(reviewRuntime, /do not silently drop the completion notification path when the parent provided a non-empty parent thread id/i);
  assert.match(reviewRuntime, /Use that same steering message as the child's own final assistant message for background mode/i);

  assert.match(rescueRuntime, /resolved the active plugin root/i);
  assert.match(rescueRuntime, activeRootPattern);
  assert.match(rescueRuntime, /Do not derive a new runtime path from this document or the current working tree/i);
  assert.match(rescueRuntime, /Never emit an empty routing placeholder such as `--owner-session-id {2}--job-id`/i);
  assert.match(rescueRuntime, /Do not add `--quiet-progress` by default/i);
  assert.match(rescueRuntime, /slash command as literal Claude Code task text/i);
  assert.match(rescueRuntime, /in the foreground, not as a background terminal\/session/i);
  assert.match(rescueRuntime, /Do not start a second command or a detached process, and do not return before the companion command exits/i);
  assert.match(rescueRuntime, /if the available shell tool is `exec_command`, call it in non-interactive mode with the longest `yield_time_ms` it allows; if it returns a session id before the command exits, keep waiting on that same session with `write_stdin` and empty `chars` until it exits/i);
  assert.match(rescueRuntime, /`sandbox_permissions: "require_escalated"`/i);
  assert.match(rescueRuntime, /contact the Claude API for this requested task/i);
  assert.match(rescueRuntime, /Do not first try the companion command in the default network-disabled sandbox/i);
  assert.match(rescueRuntime, /allow at most one success-only `send_input` notification before finishing/i);
  assert.match(rescueRuntime, /Mention the tool name `send_input` literally/i);
  assert.match(rescueRuntime, /exact tool shape `send_input\(\{ target: <parent-thread-id>, message: <steering-message> \}\)`/i);
  assert.match(rescueRuntime, /Use steering messages that point the parent at `\$cc:result` or `\$cc:status` instead of embedding the raw Claude result/i);
  assert.match(rescueRuntime, /use that same steering message as the child's own final assistant message instead of echoing the raw companion result/i);
});

test("exec_command yield instructions stay inside the Codex 0.174 range", () => {
  // shell_spec.rs: effective range is 250-30000 ms. Empty write_stdin polls are a different range.
  const files = [
    "skills/rescue/SKILL.md",
    "skills/review/SKILL.md",
    "skills/adversarial-review/SKILL.md",
    "skills/transfer/SKILL.md",
    "internal-skills/review-runtime/runtime.md",
    "internal-skills/cli-runtime/runtime.md",
  ];
  const sentence = /if the available shell tool is `exec_command`, call it in non-interactive mode with the longest `yield_time_ms` it allows; if it returns a session id before the command exits, keep waiting on that same session with `write_stdin` and empty `chars` until it exits/i;
  for (const file of files) {
    const match = read(file).match(sentence);
    assert.ok(match, `${file} is missing the exec_command yield instruction`);
    for (const number of match[0].matchAll(/\d+/g)) {
      const value = Number(number[0]);
      assert.ok(
        value >= 250 && value <= 30000,
        `${file} cites yield ${value}, outside 250-30000`
      );
    }
  }
});

test("review skills keep background execution outside the companion command", () => {
  const review = read("skills/review/SKILL.md");
  const adversarial = read("skills/adversarial-review/SKILL.md");
  const activeRootPattern = /<plugin-root>\/scripts\/claude-companion\.mjs/i;

  assert.match(review, /Resolve `<plugin-root>` as two directories above this `SKILL\.md` file/i);
  assert.match(review, /Use `\$cc:review` as the default when the user asks for code review, asks you to have Claude review something, or wants a second review pass without explicitly asking for stronger adversarial scrutiny/i);
  assert.match(review, /If the user asks for stronger challenge on design, tradeoffs, rollout risk, migration risk, configuration behavior, or provides custom review focus text, route to `\$cc:adversarial-review` instead/i);
  assert.match(review, /If the user wants Claude Code to investigate, validate by changing code, or actually fix\/implement something, route to `\$cc:rescue` instead/i);
  assert.match(review, /If the overall request is "you review it too, also ask Claude to review in the background, then you aggregate and fix it", keep the delegated Claude part on `\$cc:review` unless the user explicitly asks for a harsher or more adversarial review/i);
  assert.match(review, /`\$cc:review` does not accept custom focus text/i);
  assert.match(review, activeRootPattern);
  assert.match(review, /Treat `--wait` and `--background` as Codex-side execution controls only/i);
  assert.match(review, /Strip them before calling the companion command/i);
  assert.match(review, /The companion review process itself always runs in the foreground/i);
  assert.match(review, /internal runtime reference at `\.\.\/\.\.\/internal-skills\/review-runtime\/runtime\.md`/i);
  assert.match(review, /It is an internal reference document, not a public skill to invoke/i);
  assert.match(review, /review --view-state on-success/i);
  assert.match(review, /Foreground review belongs to the main Codex thread/i);
  assert.match(review, /Do not spawn a review subagent/i);
  assert.match(review, /do not invoke a generic review-runner role/i);
  assert.match(review, /Do not fall back to raw `claude`, `claude-code`, `claude review`, `bash -lc \.\.\.claude\.\.\.`/i);
  assert.match(review, /If the .*companion command fails, surface that failure/i);
  assert.match(review, /For background review, use Codex's built-in `default` subagent/i);
  assert.match(review, /Do not satisfy background review by using a generic `claude_review_runner`-style helper role/i);
  assert.match(review, /Never satisfy background review by running the companion command itself with shell backgrounding/i);
  assert.match(review, /Background here means "spawn the forwarding child via `spawn_agent` and do not wait in the parent turn\."/i);
  assert.match(review, /background-routing-context --kind review --json/i);
  assert.match(review, /internal `--job-id <reserved-job-id>` routing flag/i);
  assert.match(review, /non-empty `ownerSessionId`/i);
  assert.match(review, /omit `--owner-session-id` entirely/i);
  assert.match(review, /spawn_agent/i);
  assert.match(review, /`fork_context: false`/i);
  assert.match(review, /`reasoning_effort: "medium"`/i);
  assert.match(review, /no `agent_type` and no `model`, so the child uses the built-in default agent and inherits the parent model/i);
  assert.doesNotMatch(review, /gpt-5/i);
  assert.match(review, /Prefer a self-contained child message over inheriting parent history/i);
  assert.match(review, /Only consider `fork_context: true` as a last resort/i);
  assert.match(review, /review --view-state defer/i);
  assert.match(review, /include `--owner-session-id <owner-session-id>` only when the parent resolved a non-empty owner session id/i);
  assert.match(review, /never leave an empty routing placeholder such as `--owner-session-id {2}--job-id`/i);
  assert.match(review, /in the foreground, not as a background terminal\/session/i);
  assert.match(review, /Do not start a second command or a detached process, and do not return before the companion command exits/i);
  assert.match(review, /if the available shell tool is `exec_command`, call it in non-interactive mode with the longest `yield_time_ms` it allows; if it returns a session id before the command exits, keep waiting on that same session with `write_stdin` and empty `chars` until it exits/i);
  assert.match(review, /`sandbox_permissions: "require_escalated"`/i);
  assert.match(review, /contact the Claude API for this requested review/i);
  assert.match(review, /do not first try the companion command in the default network-disabled sandbox/i);
  assert.match(review, /allow one extra `send_input` call after a successful shell result/i);
  assert.match(review, /must mention the tool name `send_input` literally/i);
  assert.match(review, /must target the provided parent thread id/i);
  assert.match(review, /exact tool shape `send_input\(\{ target: <parent-thread-id>, message: <steering-message> \}\)`/i);
  assert.match(review, /do not silently drop the completion notification path from the child prompt/i);
  assert.match(review, /Background Claude Code review finished\. Open it with \$cc:result <reserved-job-id>\./i);
  assert.match(review, /that `send_input` message should use one of those exact steering messages/i);
  assert.match(review, /use these steering messages instead of embedding the raw review result in the notification/i);
  assert.match(review, /do not embed the raw Claude result inside the notification message/i);
  assert.match(review, /do not include any other prose in that notification message/i);
  assert.match(review, /use that same steering message as the child's own final assistant message instead of echoing the raw review result/i);
  assert.match(review, /Check the subagent session or \$cc:status for progress, and once it's done, we will let you know to see the results\./i);
  assert.doesNotMatch(review, /claude-companion\.mjs" review --background/i);
  assert.doesNotMatch(review, /claude-companion\.mjs" review \$ARGUMENTS/i);

  assert.match(adversarial, /Resolve `<plugin-root>` as two directories above this `SKILL\.md` file/i);
  assert.match(adversarial, /Do not treat `\$cc:adversarial-review` as the default review path/i);
  assert.match(adversarial, /Good triggers include requests to challenge the design, challenge tradeoffs, pressure-test a risky change, question whether a migration\/config\/template change really removed the risk, or honor custom focus text that asks for harsher review/i);
  assert.match(adversarial, /If the user wants Claude Code to go beyond review and perform investigation, validation edits, or implementation work, route to `\$cc:rescue` instead/i);
  assert.match(adversarial, /If the user asks for a local review plus a separate Claude background review and then wants the main Codex thread to aggregate the findings and apply fixes, keep the delegated Claude portion on `\$cc:review` unless the user explicitly asks for the adversarial angle/i);
  assert.match(adversarial, /Unlike `\$cc:review`, this skill accepts custom focus text after the flags/i);
  assert.match(adversarial, activeRootPattern);
  assert.match(adversarial, /Treat `--wait` and `--background` as Codex-side execution controls only/i);
  assert.match(adversarial, /Strip them before calling the companion command/i);
  assert.match(adversarial, /The companion review process itself always runs in the foreground/i);
  assert.match(adversarial, /internal runtime reference at `\.\.\/\.\.\/internal-skills\/review-runtime\/runtime\.md`/i);
  assert.match(adversarial, /It is an internal reference document, not a public skill to invoke/i);
  assert.match(adversarial, /adversarial-review --view-state on-success/i);
  assert.match(adversarial, /Foreground adversarial review belongs to the main Codex thread/i);
  assert.match(adversarial, /Do not spawn a review subagent/i);
  assert.match(adversarial, /do not invoke a generic review-runner role/i);
  assert.match(adversarial, /Do not fall back to raw `claude`, `claude-code`, `claude review`, `bash -lc \.\.\.claude\.\.\.`/i);
  assert.match(adversarial, /If the .*companion command fails, surface that failure/i);
  assert.match(adversarial, /For background adversarial review, use Codex's built-in `default` subagent/i);
  assert.match(adversarial, /Do not satisfy background adversarial review by using a generic `claude_review_runner`-style helper role/i);
  assert.match(adversarial, /Never satisfy background adversarial review by running the companion command itself with shell backgrounding/i);
  assert.match(adversarial, /Background here means "spawn the forwarding child via `spawn_agent` and do not wait in the parent turn\."/i);
  assert.match(adversarial, /background-routing-context --kind review --json/i);
  assert.match(adversarial, /internal `--job-id <reserved-job-id>` routing flag/i);
  assert.match(adversarial, /non-empty `ownerSessionId`/i);
  assert.match(adversarial, /omit `--owner-session-id` entirely/i);
  assert.match(adversarial, /spawn_agent/i);
  assert.match(adversarial, /`fork_context: false`/i);
  assert.match(adversarial, /`reasoning_effort: "medium"`/i);
  assert.match(adversarial, /no `agent_type` and no `model`, so the child uses the built-in default agent and inherits the parent model/i);
  assert.doesNotMatch(adversarial, /gpt-5/i);
  assert.match(adversarial, /Prefer a self-contained child message over inheriting parent history/i);
  assert.match(adversarial, /Only consider `fork_context: true` as a last resort/i);
  assert.match(adversarial, /adversarial-review --view-state defer/i);
  assert.match(adversarial, /include `--owner-session-id <owner-session-id>` only when the parent resolved a non-empty owner session id/i);
  assert.match(adversarial, /never leave an empty routing placeholder such as `--owner-session-id {2}--job-id`/i);
  assert.match(adversarial, /in the foreground, not as a background terminal\/session/i);
  assert.match(adversarial, /Do not start a second command or a detached process, and do not return before the companion command exits/i);
  assert.match(adversarial, /if the available shell tool is `exec_command`, call it in non-interactive mode with the longest `yield_time_ms` it allows; if it returns a session id before the command exits, keep waiting on that same session with `write_stdin` and empty `chars` until it exits/i);
  assert.match(adversarial, /`sandbox_permissions: "require_escalated"`/i);
  assert.match(adversarial, /contact the Claude API for this requested review/i);
  assert.match(adversarial, /do not first try the companion command in the default network-disabled sandbox/i);
  assert.match(adversarial, /allow one extra `send_input` call after a successful shell result/i);
  assert.match(adversarial, /must mention the tool name `send_input` literally/i);
  assert.match(adversarial, /must target the provided parent thread id/i);
  assert.match(adversarial, /exact tool shape `send_input\(\{ target: <parent-thread-id>, message: <steering-message> \}\)`/i);
  assert.match(adversarial, /do not silently drop the completion notification path from the child prompt/i);
  assert.match(adversarial, /Background Claude Code adversarial review finished\. Open it with \$cc:result <reserved-job-id>\./i);
  assert.match(adversarial, /that `send_input` message should use one of those exact steering messages/i);
  assert.match(adversarial, /use these steering messages instead of embedding the raw review result in the notification/i);
  assert.match(adversarial, /do not embed the raw Claude result inside the notification message/i);
  assert.match(adversarial, /do not include any other prose in that notification message/i);
  assert.match(adversarial, /use that same steering message as the child's own final assistant message instead of echoing the raw review result/i);
  assert.match(adversarial, /Check the subagent session or \$cc:status for progress, and once it's done, we will let you know to see the results\./i);
  assert.doesNotMatch(adversarial, /claude-companion\.mjs" adversarial-review --background/i);
  assert.doesNotMatch(adversarial, /claude-companion\.mjs" adversarial-review \$ARGUMENTS/i);
});

test("rescue skill keeps --background and --wait as host-side controls only", () => {
  const rescue = read("skills/rescue/SKILL.md");
  const activeRootPattern = /<plugin-root>\/scripts\/claude-companion\.mjs/i;

  assert.match(rescue, /Resolve `<plugin-root>` as two directories above this `SKILL\.md` file/i);
  assert.match(rescue, /Prefer `\$cc:rescue` when the user wants Claude Code to diagnose the issue, validate a risky change by actually editing or testing, apply fixes from a prior review, or carry a task forward across multiple steps/i);
  assert.match(rescue, /Do not use rescue for "just review this diff" unless the user also wants follow-through work beyond review findings/i);
  assert.match(rescue, /Do not use rescue merely because the main Codex thread plans to fix things after combining its own review with a separate Claude review/i);
  assert.match(rescue, activeRootPattern);
  assert.match(rescue, /`--background` and `--wait` are Codex-side execution controls only/i);
  assert.match(rescue, /Never satisfy background rescue by launching `claude-companion\.mjs task` itself as a detached shell process/i);
  assert.match(rescue, /Never forward either flag to `claude-companion\.mjs task`/i);
  assert.match(rescue, /The main Codex thread owns that execution-mode choice/i);
  assert.match(rescue, /If the user explicitly passed `--background`, run the rescue subagent in the background/i);
  assert.match(rescue, /If neither flag is present and the rescue request is small, clearly bounded, or likely to finish quickly, prefer foreground/i);
  assert.match(rescue, /If neither flag is present and the request looks complicated, open-ended, multi-step, or likely to keep Claude Code running for a while, prefer background execution for the subagent/i);
  assert.match(rescue, /This size-and-scope heuristic belongs to the main Codex thread/i);
  assert.match(rescue, /If the user task text itself begins with a slash command such as `\/simplify`/i);
  assert.match(rescue, /Remove `--background` and `--wait` before spawning the subagent/i);
  assert.match(rescue, /If the free-text task begins with `\/`, preserve it verbatim/i);
  assert.match(rescue, /background-routing-context --kind task --json/i);
  assert.match(rescue, /non-empty `ownerSessionId`/i);
  assert.match(rescue, /omit `--owner-session-id` entirely/i);
  assert.match(rescue, /internal `--job-id <reserved-job-id>` routing flag/i);
  assert.match(rescue, /Foreground rescue must add `--view-state on-success`/i);
  assert.match(rescue, /Background rescue must add `--view-state defer`/i);
  assert.match(rescue, /Background: spawn the rescue subagent without waiting for it in this turn/i);
  assert.match(rescue, /The subagent still runs the companion `task` command in the foreground/i);
  assert.match(rescue, /tell the user `Claude Code rescue started in the background\. Check the subagent session or \$cc:status for progress, and once it's done, we will let you know to see the results\.`/i);
});

test("rescue skill documents the experimental built-in-agent forwarding path", () => {
  const rescue = read("skills/rescue/SKILL.md");
  const rescueAgentMeta = read("skills/rescue/agents/openai.yaml");
  const frontmatter = rescue.split("---")[1] ?? "";
  const supportedArgumentsLine =
    rescue
      .split("\n")
      .find((line) => line.startsWith("Supported arguments:")) ?? "";

  assert.doesNotMatch(frontmatter, /--builtin-agent/i);
  assert.doesNotMatch(supportedArgumentsLine, /--builtin-agent/i);
  assert.doesNotMatch(rescueAgentMeta, /--builtin-agent/i);
  assert.doesNotMatch(frontmatter, /--notify-parent-on-complete/i);
  assert.doesNotMatch(supportedArgumentsLine, /--notify-parent-on-complete/i);
  assert.doesNotMatch(rescueAgentMeta, /--notify-parent-on-complete/i);
  assert.match(rescue, /By default, hand this skill off through Codex's built-in `default` subagent/i);
  assert.match(rescue, /legacy request still includes `--builtin-agent`/i);
  assert.match(rescue, /legacy request still includes `--notify-parent-on-complete`/i);
  assert.match(rescue, /compatibility alias for the default built-in path/i);
  assert.match(rescue, /Prefer `fork_context: false` for the built-in rescue child/i);
  assert.match(rescue, /Only consider `fork_context: true` as a last resort/i);
  assert.match(rescue, /must omit `model` on `spawn_agent` so the child inherits the parent model, and must set `reasoning_effort: "medium"`/i);
  assert.match(rescue, /Omit `agent_type`/i);
  assert.match(rescue, /starting the built-in rescue child on the inherited model at `medium` effort/i);
  assert.doesNotMatch(rescue, /gpt-5/i);
  assert.match(rescue, /non-empty `parentThreadId`/i);
  assert.match(rescue, /pass it into the child prompt as the parent thread id/i);
  assert.match(rescue, /allow one extra `send_input` call after a successful shell result/i);
  assert.match(rescue, /must mention the tool name `send_input` literally/i);
  assert.match(rescue, /must target the provided parent thread id/i);
  assert.match(rescue, /exact tool shape `send_input\(\{ target: <parent-thread-id>, message: <steering-message> \}\)`/i);
  assert.match(rescue, /do not silently drop the completion notification path from the child prompt/i);
  assert.match(rescue, /short user-facing template that steers the parent toward explicit result retrieval instead of inlining the raw result/i);
  assert.match(rescue, /Background Claude Code rescue finished\. Open it with \$cc:result <reserved-job-id>\./i);
  assert.match(rescue, /fall back to:/i);
  assert.match(rescue, /Background Claude Code rescue finished\. Inspect it with \$cc:status first, then use \$cc:result for the finished job you want to open\./i);
  assert.match(rescue, /in the foreground, not as a background terminal\/session/i);
  assert.match(rescue, /Do not start a second command or a detached process, and do not return before the companion command exits/i);
  assert.match(rescue, /if the available shell tool is `exec_command`, call it in non-interactive mode with the longest `yield_time_ms` it allows; if it returns a session id before the command exits, keep waiting on that same session with `write_stdin` and empty `chars` until it exits/i);
  assert.match(rescue, /`sandbox_permissions: "require_escalated"`/i);
  assert.match(rescue, /contact the Claude API for this requested task/i);
  assert.match(rescue, /do not first try the companion command in the default network-disabled sandbox/i);
  assert.match(rescue, /prefer these steering messages over embedding the raw result text/i);
  assert.match(rescue, /do not embed the raw Claude result inside the notification message/i);
  assert.match(rescue, /do not include any other prose in that notification message/i);
  assert.match(rescue, /for background rescue, use that same steering message as the child's own final assistant message instead of echoing the raw companion result/i);
  assert.match(rescue, /background built-in rescue now attempts parent wake-up by default/i);
  assert.match(rescue, /default for background built-in rescue on persistent Codex\/Desktop threads/i);
  assert.match(rescue, /silently degrade on one-shot `codex exec` runs/i);
  assert.match(rescue, /the parent thread owns prompt shaping/i);
  assert.match(rescue, /If the built-in rescue request is vague, chatty, or a follow-up, the parent may tighten only the task text/i);
  assert.match(rescue, /Prefer passing a small structured `<parent_context>` block instead of forked thread history/i);
  assert.match(rescue, /internal runtime reference at `\.\.\/\.\.\/internal-skills\/cli-runtime\/runtime\.md`/i);
  assert.match(rescue, /It is an internal reference document, not a public skill to invoke/i);
  assert.match(rescue, /internal prompt-shaping reference at `\.\.\/\.\.\/internal-skills\/task-prompt-shaping\/prompt-shaping\.md`/i);
  assert.match(rescue, /It is an internal reference document, not a public skill to invoke/i);
  assert.match(rescue, /If the request is already concrete, keep it literal/i);
  assert.match(rescue, /If the request names a concrete file, path, or artifact such as `README\.md`/i);
  assert.match(rescue, /Do not compress it into a shorter delta/i);
  assert.match(rescue, /materialize it into a temporary prompt file first and use `--prompt-file` instead of embedding the task directly/i);
  assert.match(rescue, /multi-line task text/i);
  assert.match(rescue, /single quotes, backticks, or XML-style blocks/i);
  assert.match(rescue, /absolute `--prompt-file` path/i);
  assert.match(rescue, /temporary path outside the repository checkout/i);
  assert.match(rescue, /normal file-write tool or other structured write path/i);
  assert.match(rescue, /rewrite it into a short delta that names the next thing Claude Code should change or inspect/i);
  assert.match(rescue, /preserve the language mix and only tighten the execution intent/i);
  assert.match(rescue, /make that output contract explicit instead of broadening the task/i);
  assert.match(rescue, /For `--resume`, `--resume-last`, vague follow-ups, or ambiguous continuation requests, prefer adding a compact `<parent_context>` block/i);
  assert.match(rescue, /Keep `<parent_context>` small and structured/i);
  assert.match(rescue, /`mode` \(`fresh` or `resume`\)/i);
  assert.match(rescue, /`job_id` when the parent reserved one/i);
  assert.match(rescue, /`claude_session` when a resumable Claude session is already known/i);
  assert.match(rescue, /`next_delta` for the exact next objective/i);
  assert.match(rescue, /Do not use `<parent_context>` for already-clear fresh tasks unless it adds real value/i);
  assert.match(rescue, /Do not turn it into a free-form summary of the whole parent thread/i);
  assert.match(rescue, /prefer a short delta instruction for resume follow-ups/i);
  assert.match(rescue, /The child must not do an additional interpretation pass/i);
  assert.match(rescue, /prefer `--resume` or `--resume-last` with a short delta instruction/i);
  assert.match(rescue, /compact strict forwarding message/i);
  assert.match(rescue, /transient forwarding worker for Claude Code rescue/i);
  assert.match(rescue, /include exactly one shell command to run/i);
  assert.match(rescue, /ignore stderr progress chatter such as `\[cc\] \.\.\.` lines/i);
  assert.match(rescue, /not to inspect the repository, read files, grep, or do the task directly/i);
  assert.match(rescue, /for foreground rescue only, tell the child to return that command's stdout text exactly/i);
  assert.match(rescue, /copy the resolved rescue task text byte-for-byte/i);
  assert.match(rescue, /forbid appending terminal punctuation, adding quotes, dropping prefixes such as `completed:`/i);
  assert.match(rescue, /completed:\/simplify make the output compact/i);
});

test("rescue runtime guidance forbids task --background", () => {
  const runtimeSkill = read("internal-skills/cli-runtime/runtime.md");

  assert.match(runtimeSkill, /`--background` and `--wait` are parent-side execution controls only/i);
  assert.match(runtimeSkill, /Strip both before building the `task` command/i);
  assert.match(runtimeSkill, /Never call `task --background` or invent `task --wait`\./i);
  assert.match(runtimeSkill, /The companion task command always runs in the foreground/i);
  assert.match(runtimeSkill, /`--owner-session-id`, and `--job-id` as routing controls/i);
  assert.match(runtimeSkill, /If the free-text task begins with `\/`, treat that slash command as literal Claude Code task text/i);
  assert.match(runtimeSkill, /Do not add `--quiet-progress` by default for built-in rescue forwarding/i);
  assert.match(runtimeSkill, /Let companion stderr progress remain available in the spawned agent thread/i);
  assert.match(runtimeSkill, /prefer staging it in a temporary prompt file and pass it through `--prompt-file` instead of inlining it in one shell string/i);
  assert.match(runtimeSkill, /prefer a temporary path outside the repository checkout/i);
  assert.match(runtimeSkill, /Use a structured file-write path to create that prompt file/i);
  assert.match(runtimeSkill, /ignore the progress chatter and preserve only the final stdout-equivalent result text/i);
  assert.match(runtimeSkill, /It does not change the companion command you build/i);
  assert.match(runtimeSkill, /`--view-state on-success` means the user will see this companion result in the current turn/i);
  assert.match(runtimeSkill, /`--view-state defer` means the parent is not waiting/i);
  assert.match(runtimeSkill, /`--owner-session-id <session-id>` is an internal parent-session routing control/i);
});

test("rescue parent skill owns resume-candidate exploration", () => {
  const rescue = read("skills/rescue/SKILL.md");
  const runtimeSkill = read("internal-skills/cli-runtime/runtime.md");

  assert.match(rescue, /task-resume-candidate --json/i);
  assert.match(rescue, /Continue current Claude Code thread/i);
  assert.match(rescue, /Start a new Claude Code thread/i);

  assert.doesNotMatch(runtimeSkill, /task-resume-candidate --json/i);
  assert.doesNotMatch(runtimeSkill, /Continue current Claude Code thread/i);
  assert.doesNotMatch(runtimeSkill, /Start a new Claude Code thread/i);
  assert.match(runtimeSkill, /The parent rescue skill already owns that choice/i);
});

test("setup skill repairs native plugin hook feature gates before the final setup report", () => {
  const setup = read("skills/setup/SKILL.md");

  assert.match(setup, /Resolve `<plugin-root>` as two directories above this `SKILL\.md` file/i);
  assert.match(setup, /<plugin-root>\/scripts\/claude-companion\.mjs/i);
  assert.match(setup, /setup --json/i);
  assert.match(setup, /missing native plugin hook features/i);
  assert.match(setup, /hook trust/i);
  assert.match(setup, /\[features\]\.hooks/i);
  assert.doesNotMatch(setup, /plugin_hooks/i);
  assert.match(setup, /native hook trust hashes/i);
  assert.match(setup, /plugin-data destination .* writable-root list/i);
  assert.match(setup, /restart Codex and rerun the same setup command/i);
  assert.match(setup, /older than 2\.1\.281/);
  assert.match(setup, /Leave the setup result as ready/);
  assert.match(setup, /Do not ask to reinstall Claude Code for that warning/);
  assert.doesNotMatch(setup, /install-hooks\.mjs/i);
});

test("cancel skill requires escalation before signaling the Claude process", () => {
  const cancel = read("skills/cancel/SKILL.md");
  assert.match(cancel, /`sandbox_permissions: "require_escalated"`/);
  assert.match(
    cancel,
    /Allow the Claude Code companion to stop the Claude Code process it started for this job\./
  );
  assert.match(
    cancel,
    /Do not first try the companion command in the default network-disabled sandbox/i
  );
  assert.match(cancel, /cancel_failed/);
  assert.match(read("skills/status/SKILL.md"), /cancel_failed/);
  assert.match(read("README.md"), /A job left in `cancel_failed` is still cancellable/);
  assert.doesNotMatch(read("skills/status/SKILL.md"), /require_escalated/);
  assert.doesNotMatch(read("skills/result/SKILL.md"), /require_escalated/);
});

test("simple runtime skills resolve the active plugin root from the skill path", () => {
  const status = read("skills/status/SKILL.md");
  const result = read("skills/result/SKILL.md");
  const cancel = read("skills/cancel/SKILL.md");
  const transfer = read("skills/transfer/SKILL.md");
  const activeRootPattern = /<plugin-root>\/scripts\/claude-companion\.mjs/i;

  for (const skillText of [status, result, cancel, transfer]) {
    assert.match(skillText, /Resolve `<plugin-root>` as two directories above this `SKILL\.md` file/i);
    assert.match(skillText, activeRootPattern);
    assert.doesNotMatch(skillText, /<installed-plugin-root>/i);
  }
});

test("review skills never hard-require a question tool the thread may not have", () => {
  const contracts = ["skills/review/SKILL.md", "skills/adversarial-review/SKILL.md"];

  for (const contractPath of contracts) {
    const contract = read(contractPath);
    // AskUserQuestion is a Claude Code tool; Codex has no tool by that name.
    assert.doesNotMatch(
      contract,
      /AskUserQuestion/,
      `${contractPath} must not name a Claude Code tool as Codex's question tool`
    );
    assert.match(
      contract,
      /request_user_input/,
      `${contractPath} must name Codex's own question tool`
    );
    assert.match(
      contract,
      /only when this thread actually has one/i,
      `${contractPath} must make the ask conditional on that tool existing`
    );
    assert.match(
      contract,
      /does not exist in non-interactive threads/i,
      `${contractPath} must state that the question tool is absent headless`
    );
  }
});

test("transfer skill seeds one foreground session and prints the companion stdout", () => {
  const skill = read("skills/transfer/SKILL.md");
  const meta = read("skills/transfer/agents/openai.yaml");
  assert.match(skill, /claude-companion\.mjs" transfer/);
  assert.match(skill, /Present the companion stdout exactly as returned/);
  assert.match(skill, /`sandbox_permissions: "require_escalated"`/);
  assert.match(skill, /Do not first try the companion command in the default network-disabled sandbox/);
  assert.match(skill, /Do not launch Claude interactively/);
  assert.match(skill, /Do not create a tracked background job/);
  assert.match(skill, /in the foreground, not as a background terminal/);
  assert.match(meta, /Claude Code Transfer/);
  assert.match(meta, /--thread <id>/);
});
