# Changelog

## v2.2.0

### Behavior changes

- `$cc:review` and `$cc:adversarial-review` fail when Claude Code exits without a final answer. Before, the job was stored as a completed review with a blank body or only progress text. The output of a review that did not finish now starts with one line that gives the reason, and any text Claude wrote is still printed below it. A review whose last message is empty is reported as failed even if Claude wrote findings in an earlier message. Rescue tasks still complete without a closing message. (#166)
- `install`, `update`, and `$cc:setup` stop without changing `config.toml` when they cannot add `features.hooks` safely: `features` is an inline table without `hooks = true`, `features.hooks` is a table, `[features]` is declared twice or as an array, a string or bracket is left open, or a value to change spans several lines. A file that an earlier version broke with a second `[features]` table is one of these cases. Remove the duplicate table, then rerun. (#169)

### Fixes

- `install`, `update`, and `$cc:setup` no longer add a second `[features]` table when the existing one has a comment after the header, spaces or quotes in the header, or dotted `features.x` keys. TOML does not allow the second table, so Codex could not read the file. Blank lines, CRLF line endings, indentation, and a comment on the `hooks` line are kept. (#169)
- A review, rescue, or turn-end gate run that reaches its turn limit or its structured-output retries reports the reason Claude Code gives. (#166)
- `install`, `update`, and `uninstall` print a failure as its message, without a Node.js stack trace. (#171)

### Tests and dependencies

- Tests: the Windows companion tests wait for the background worker to exit before they delete its workspace, which had failed with `EPERM`. (#170)
- Tests: the rescue end-to-end test accepts the parent's wait between the child's two steps. (#170)
- Update development dependencies: ESLint 10.15.0 to 10.17.0 (#167), TypeScript 7.0.2 to 7.1.2 (#168), `@types/node` 26.6.6 to 26.6.12 (#165), `globals` 17.14.0 to 17.15.0 (#163), and `actions/setup-node` 7.1.0 to 7.2.0 (#162).

Updating changes the plugin bundle, so Codex marks this plugin's hooks as modified. `npx cc-plugin-codex update` trusts them again. After any other update path, run `$cc:setup`.

## v2.1.0

### Features

- Add `$cc:transfer`. It reads the current Codex thread (`CODEX_THREAD_ID`, or `--thread <id>`), writes a markdown handoff under the plugin data `transfers/` directory, and creates one tool-less Claude Code session you resume with `cd <cwd> && claude --resume <uuid>`. The handoff is the session's first user message, so it survives a resume. It keeps user and agent text plus one-line tool summaries, drops tool output, and keeps the newest turns within 48,000 characters, reporting how many earlier turns were omitted. Creating the session makes one short Claude call that uses the same model, effort, and project-settings isolation as rescue. `--model` and `--effort` override them. (#155)

### Fixes

- Codex app-server calls made by `$cc:setup`, `install`, and `update` wait until the app-server process exits. A process that ignores SIGTERM is killed after 2 seconds, so no app-server process is left running. (#153)

### Docs and tests

- The README is shorter and matches the current commands and flags. (#155)
- Add a release live-smoke checklist for real Codex and Claude in `docs/release-checklist.md`. (#159)
- Tests: the e2e fake Claude reports 2.1.281, and a 1 s exec yield keeps the same session until a 3 s command exits. (#152)
- Tests: a test file fails if a child process it started is still alive at the end. (#153)
- Tests: macOS CI runs unescalated companion commands, including cancel, under the Codex workspace-write seatbelt. (#154)
- Tests: Codex e2e dispatches `UserPromptSubmit` and `Stop`, and still checks `SessionEnd`. (#156)
- Tests: Windows CI runs a companion integration through a `claude.exe` shim that launches the fake Claude with `node.exe`. (#158)
- Tests: a git marketplace served over a delayed HTTP remote installs, then updates to the new head with `marketplace.json` intact. (#157)

Updating changes the plugin bundle, so Codex marks this plugin's hooks as modified. `npx cc-plugin-codex update` trusts them again. After any other update path, run `$cc:setup`.

## v2.0.0

### Breaking changes

- Branch (worktree) reviews require Claude Code 2.1.281 or later and always load only user settings (`--setting-sources user`). Project hooks, `env`, `CLAUDE.md`, `AGENTS.md`, and `.claude/rules` from the reviewed commit no longer apply. User settings, managed settings, and an explicit `--settings` file still load. Older Claude Code releases accept the flag without applying it to every path, including spawned sessions, so a branch review refuses them before Claude starts. (#118, #117)
- The turn-end review gate always passes `--setting-sources user`. It skips with a note and does not block the turn when Claude Code is older than 2.1.281, when `claude --version` cannot be read as a release version, when `git` is not installed, when the turn cannot be delimited, when `CC_PLUGIN_CODEX_DEFAULT_EFFORT` is invalid, or when Claude is not authenticated under user settings. The version check runs before the auth probe, so an old CLI is not reported as signed out. The auth probe is `claude --setting-sources user auth status`. On Claude Code 2.1.339, `--setting-sources` is accepted only before the subcommand. Provider and auth settings that exist only in project or local settings are not visible to that probe or to the gate run. Put them in user settings or the environment. A missing `git` binary skips the gate and does not block the turn. That same missing binary does not isolate a working-tree review or rescue: those still load project settings when git is missing or the directory is not a repository. (#142, #143, #145, #117)
- A working-tree review, an adversarial review, and rescue (including `--write`) pass `--setting-sources user` when project config differs from `merge-base(HEAD, <default branch>)`. Project config is `.claude` at any depth, including a path that is only `.claude`, plus `.mcp.json` and `CLAUDE.md`, `CLAUDE.local.md`, or `AGENTS.md` at any depth. Names match case-insensitively on every platform. The comparison includes staged changes, unstaged changes, and untracked files that are not ignored, from the repository toplevel. An untracked `.claude/` directory entry counts. An untracked nested repository under any other name is not searched. A changed path that is the in-repo target of a tracked project-config symlink counts. A symlink outside the repository is not followed, and a symlink does not isolate the review by itself. An unchanged `CLAUDE.md` `@path` import is not resolved. A checkout that shares no history with the default branch is isolated, which means `merge-base` exit 1 only. A checkout with no commits yet is compared with the empty tree. The default branch is a ref that exists: the local name when that commit is present, otherwise `origin/<name>`, including a slashed name such as `release/main`. A dangling `origin/HEAD` falls through to `main`, `master`, or `trunk`. If no default branch can be detected, or git is not installed, project settings load as before. When isolation applies, the command names the changed paths, and Claude Code older than 2.1.281 is refused. The review or rescue probes `claude auth status` with the same `--setting-sources` the run will use. A user-only auth failure says that provider and auth settings must live in user settings or the environment. (#142, #143, #145, #117)
- `--base` combined with `--scope working-tree` is now rejected instead of silently reviewing the branch, and so is an unknown scope, whether or not `--base` is set. A working-tree review always compares against `HEAD`, so honoring `--base` left staged work unreviewed. (#128, #126)
- Bundled hooks now set `commandWindows` so native Windows loads each script from `process.env.PLUGIN_ROOT`. Codex does not expand `$PLUGIN_ROOT`, and both `cmd.exe` and PowerShell leave that token empty, so the old Windows command failed with `Cannot find module`. The POSIX `command` strings are unchanged. (#138)
- Installing this release changes the plugin bundle, so Codex CLI 0.174.0 treats previously trusted hooks as modified and leaves them inert until you rerun `$cc:setup` or approve them in the Codex hooks browser. `hooks/list` reports one `currentHash`, `<declaration hash>/<bundle fingerprint>`, when the bundle fingerprint is available. A config write splits that value on `/` into `trusted_hash` and `trusted_content_hash`. A hook runs only when `trusted_hash` matches the declaration and `trusted_content_hash` matches the bundle. On Windows, discovery folds `commandWindows` into the command and then drops the field, so the declaration hash changes on Windows only.

### Fixes and features

- `$cc:review`, `$cc:adversarial-review`, and `$cc:rescue` honor `CC_PLUGIN_CODEX_DEFAULT_MODEL` and `CC_PLUGIN_CODEX_DEFAULT_EFFORT`. Explicit `--model` and `--effort` win. A blank model falls back to `opus`. A blank effort sends no `--effort`, so each model keeps Claude Code's own effort default. An invalid effort is rejected with the same error as an invalid `--effort` flag. `[shell_environment_policy.set]` reaches those three commands because they run as Codex shell commands. It does not reach the turn-end review gate: Codex snapshots the process environment when it builds hooks and replays that snapshot. Export the variables in the environment that launches Codex and start a new session for the gate to forward them. With neither variable set on that process, the gate adds neither `--model` nor `--effort`, and it does not fall back to `opus`. (#106, #139)
- On native Windows, background cancellation records the process start time as the PID identity and stops the process tree with `taskkill /T /F`. A reused PID still fails the start-time check. (#111)
- On macOS, process identity is the start time alone, so a live process that `exec`s another program stays valid. A `CC_PLUGIN_CODEX_CLAUDE_BIN` wrapper that execs Claude no longer looks dead after the exec. An identity recorded in the v1.5.0 `lstart` + `comm` form still matches on its start time. (#125)
- `$cc:setup` stays usable when the Codex app-server probe exits before responding, including Windows `spawn EPERM`. It still checks plugin state directly and reports the probe failure as diagnostic context. (#112)
- `$cc:setup` counts plugin hooks that Codex reports through a symlinked `CODEX_HOME`. Both the plugin root and the hook path are canonicalized before the containment check. A hook whose real file sits outside the plugin root is still not trusted. (#134)
- `getClaudeAvailability` reports a timeout and other `claude --version` failures instead of always saying the CLI is missing. Only a missing binary still says it is not in `PATH`. (#140)
- `$cc:setup` warns, without failing, when Claude Code is older than 2.1.281. Branch reviews, the turn-end review gate, and a review or rescue whose checkout changes project config need that version. The setup result stays ready. (#140)
- State that this plugin does not offer Claude.ai login and does not collect, store, or intermediate Claude.ai credentials or session tokens. `ANTHROPIC_API_KEY` is checked only for a non-empty value. The spawned `claude` CLI inherits the current process environment. (#137)
- Background job updates share one lock, and the lock owner's identity is recorded before the lock file exists. A young unreadable lock is not stolen. A pid update can no longer revert a status another process already wrote, which had left background jobs stuck in `queued`. An invalid review `--effort` is rejected inside the reservation guard, so the reserved job marker is released. On Windows, a `taskkill` failure records `cancel_failed` instead of crashing the cancel command. Exit 128 means the process is missing only when it is actually gone. Localized `taskkill` text is not parsed. (#143)
- A live background job is not reaped, and a cancelled job is not started. `ownerPid` is the process that writes the job record, and `pid` stays the Claude process group. The reaper fails a job only when that owner is dead, including a queued job whose owner died, and it leaves a live worker alone while that worker finishes cleanup. Only a queued job becomes running. Cancel reads its kill target from the locked transition. A lock whose identity is null stays held while its pid is alive. `EPERM` and `EACCES` are not treated as a dead process, and a zombie is. A working-tree review started in a subdirectory roots its git tools at the repository. Session end does not kill a live detached job. Rescue effort metadata includes `xhigh`. (#146)
- Send SIGKILL when a POSIX process-group member is still alive after the leader exits, and treat a Linux group that is only an unreaped zombie as dead. (#147)
- Report an old Claude Code as unsupported before a user-only auth failure on an isolated review or task. (#147)
- `$cc:cancel` requests escalated sandbox permissions so it can signal the Claude process. Inside the Codex sandbox it previously failed with `EPERM`, which v1.5.0 misreported as cancelled. An `EPERM` failure stays `cancel_failed`, keeps the pid, and says to rerun with escalated permissions. (#148)
- `npx cc-plugin-codex install` and `update` refresh an already added git marketplace before installing, so update no longer reinstalls a stale snapshot. They also re-trust this plugin's own native hooks, which Codex CLI 0.174.0 marks Modified after any plugin file change. A refresh or trust failure warns and does not fail the install. Updates applied through the marketplace UI still need `$cc:setup`. (#148)
- Review, adversarial-review, and rescue forwarding children wait on the same `exec_command` session with `write_stdin` until the companion exits. Codex 0.174 caps one `exec_command` wait at 30 seconds, and the old "wait in that same call" rule let a background rescue longer than that end without running Claude after the parent had already reported it as started. A foreground result spread across several waits is joined without the shell tool's chunk headers.
- A `$cc:cancel` retry selects a `cancel_failed` job by id, or as the default when it is the only cancellable job, and signals the same process group. When that process is already gone, the retry records the job as cancelled. A failed cancel report says "Cancel failed" instead of "Cancelled". (#149)
- `npx cc-plugin-codex update` no longer races Codex's startup marketplace auto-upgrade. The explicit `marketplace/upgrade` runs with a process-local `-c features.plugins=false` and waits up to 120 seconds for a slow git remote. Before, both writers renamed the marketplace directory at once, which could leave a stale plugin cache or a missing `marketplace.json`. (#150)
- Unit tests run under a throwaway `HOME` so they no longer write fixture state into the real Codex home (#129). Direct-skill end-to-end fixtures advance from observed tool receipts instead of HTTP request counts, so native background traffic cannot consume a foreground step (#113). Neither change affects runtime behavior.
- Test processes get an allowlisted environment, so host Claude Code variables no longer leak in. Every test script preloads `GIT_CONFIG_NOSYSTEM`, so Codex's git under a throwaway `HOME` cannot open macOS keychain prompts. CI pins `@openai/codex@0.174.0`, and a weekly workflow runs the suites on `@latest`. The marketplace snapshot file list is checked against `package.json` `files`. (#149)
- Update development dependencies and the lockfile for the `cross-spawn` and `minimatch` advisories: ESLint 10.8.1 to 10.15.0 (#135), `@types/node` 26.2.0 to 26.6.6 (#130), `globals` 17.11.0 to 17.14.0 (#131), and `actions/setup-node` 7.0.0 to 7.1.0 (#121).

## v1.5.0

- Restore the `SessionEnd` hook. Codex 0.146 dispatches `SessionEnd` for root sessions, so the teardown removed in v1.3.0 as non-dispatched now runs again: it reaps background jobs whose process died and clears this session's current-session marker instead of leaving it to age out after seven days. Teardown stays inside Codex's few-second budget — it never kills or waits on live processes, so detached jobs keep running and the `UserPromptSubmit` sweeper still covers them. Codex trusts hooks one by one, so the new `SessionEnd` hook arrives untrusted and stays inert until you approve it in the Codex hooks browser; the already-trusted `SessionStart`, `Stop`, and `UserPromptSubmit` entries are unaffected, because both the trust key index and the hash are per hook.
- Stop requiring `[features].plugin_hooks`. Upstream retired that flag (`Stage::Removed`), and native plugin hooks now ride on `[features].hooks` alone. Setup requires only `hooks = true` and strips a leftover `plugin_hooks` line from `~/.codex/config.toml`, the same way it already upgrades the legacy `codex_hooks` alias.
- Correct the review skills' description of `request_user_input`. Omitting `[tools] experimental_request_user_input` leaves the tool enabled; only an explicit `false` hides it in an interactive thread. The conditional ask is unchanged — it still depends on the thread actually having a question tool.

## v1.4.2

- Refuse companion delegation from Codex threads that are themselves driven by Claude Code. The reverse-direction plugin (Claude Code → Codex) spawns a bare `codex app-server` that inherits `~/.codex`, so its headless review threads see this plugin's skills and delegated the review back to Claude Code — looping the work between the two assistants and burning minutes on `wait`-tool spins with narration in place of findings. Session hooks now stamp `hostOrigin: "claude-code"` on the current-session marker when Claude Code host env markers (`CLAUDECODE` / `CLAUDE_CODE_ENTRYPOINT`) reach them, and `review`, `adversarial-review`, and `task` refuse delegation from such threads with explicit instructions to perform the work directly in that thread. Interactive sessions (env session id present), background forwarding children owned by a different session, and unstamped state all stay open, so the gate fails open everywhere the loop cannot occur.
- Stop naming `AskUserQuestion` — a Claude Code tool that Codex does not have — in the review skills' execution-mode ask. Codex's own `request_user_input` is gated behind `[tools] experimental_request_user_input` and does not exist in non-interactive threads, so the skills now use a question tool only when the thread actually has one, ask inline when a user is reading, and proceed with the recommended mode in headless threads instead of spinning on a collaboration tool looking for a picker that cannot appear.
- Skip the turn-end review gate when no turn baseline was recorded for the session. The baseline is written on `UserPromptSubmit`, so its absence means no user prompt drove the session — for example an externally hosted headless thread — and there is no turn to review. Previously the gate treated a missing baseline as a signal to run the full Claude review.

## v1.4.1

- Stop defaulting reasoning effort per model. v1.4.0 gave every friendly alias a `high` default, which duplicated a catalog that belongs to the host CLI — exactly like the pinned model IDs removed in that same release — and was wrong for `haiku`, since Haiku 4.5 is not in the reasoning-effort model tier. `--effort` is now forwarded only when you pass it, so each model keeps whatever effort Claude Code defaults to and Claude Code stays the authority on which levels a model supports. `--model` still defaults to `opus`. Users who relied on the v1.2.0 `opus` + `xhigh` behavior should pass `--effort xhigh` explicitly.
- Gate `--model` and `--effort` on their resolved values in `buildArgs()`. Both resolvers return `undefined` for whitespace-only input, so a blank flag value pushed `undefined` into the spawn argv and failed with `ERR_INVALID_ARG_TYPE`. Blank values are now dropped like any other unset flag.

## v1.4.0

- Delegate Claude model resolution to Claude Code. `--model` now forwards every value through unchanged, the friendly aliases `fable`, `opus`, `sonnet`, and `haiku` are matched case-insensitively, and the plugin no longer pins `claude-opus-4-7[1m]` / `claude-sonnet-4-6[1m]` or forces the 1M-context variant. Run `/model` in Claude Code to discover what your account and provider actually offer. Effort is also no longer inferred from the model; see v1.4.1, which corrects the per-alias `high` default this release introduced.
- Add `fable` as a supported model alias across `review`, `adversarial-review`, and `rescue`, forwarded to Claude Code rather than pinned to a version-specific model ID.
- Stop pinning `spawn_agent` routing to a Codex-owned catalog. Codex 0.145 only advertises `agent_type` when custom agents are configured and dropped `gpt-5.4-mini` / `gpt-5.4` from the child-model catalog, which broke every built-in background forwarding spawn. The forwarding children now omit `agent_type` and `model`, inheriting the built-in default agent and the parent model while keeping `reasoning_effort: "medium"`.
- Request targeted `sandbox_permissions: "require_escalated"` for the single Claude companion command in the review, adversarial-review, and rescue forwarding paths. Codex's default `workspace-write` sandbox has no outbound network, so the companion previously started Claude Code only for it to fail with `API Error: Unable to connect to API (ENOTFOUND)`. Global `network_access` is still not required.
- Stop auto-reaping live background jobs when the sandbox denies a process probe. `isProcessAlive()` now treats `EPERM` as "exists but cannot be signaled", and `validateProcessIdentity()` falls back to that probe when the identity check is denied instead of reporting death. `ESRCH`, absent PIDs, and genuine identity mismatches stay classified as dead, so PID-reuse detection is unchanged.
- Update GitHub Actions, ESLint, runtime globals, and transitive development dependencies.

## v1.3.0

- Preserve the originating workspace when reserved background job ids pass through built-in rescue, review, and adversarial-review forwarding children.
- Store plugin state under Codex's injected marketplace-qualified `PLUGIN_DATA` root, migrate the legacy `cc` and `claude-code` namespaces, and configure the destination plus migration roots for sandboxed writes. Existing sessions receive explicit restart-and-rerun guidance before review-gate changes continue, and uninstall removes the plugin-specific writable-root grants.
- Harden the turn-end review gate with the bundled read-only git MCP server, Claude-compatible Draft-07 structured output, and bounded inline block reasons while preserving full diagnostics in snapshots.
- Remove the non-dispatched `SessionEnd` hook and reap stale background jobs safely during `UserPromptSubmit` without cancelling live work.
- Send Claude prompts through stdin and resolve native Windows/npm Claude executables, including working-tree reviews larger than the Windows command-line limit.
- Bound aggregate untracked review context and retain detached worker diagnostics in managed job logs.
- Refresh marketplace installation guidance, repository agent instructions, GitHub Actions, TypeScript, ESLint, Node type definitions, and runtime globals.

## v1.2.1

- Switch marketplace installs to Codex native plugin hooks: bundled hooks now load from `hooks/hooks.json` in the active plugin cache with `$PLUGIN_ROOT` instead of writing managed global hook commands into `~/.codex/hooks.json`.
- Remove the local checkout/stable-root install path from the supported install flow. The installer now uses `marketplace/add` + `plugin/install`, cleans stale `~/.codex/plugins/cc` state, and enables `[features].hooks` plus `[features].plugin_hooks`.
- Update public skills to resolve the active plugin root from their `SKILL.md` path, so marketplace cache installs run the matching companion code after plugin updates.
- Refresh README, setup, installer, and E2E coverage around the marketplace/cache-only install path, native hook feature-gate repair, and `$cc:setup` trust repair for this plugin's hook hashes.
- Clarify the optional review gate as a turn-end blocking review of the previous Codex turn and document that gate runs keep the user's Claude Code default model and effort settings.

## v1.2.0

- Default the Claude model for `review`, `adversarial-review`, and `rescue`/`task` to `opus` (resolved to the 1M-context variant `claude-opus-4-7[1m]`) with `xhigh` effort. The `sonnet` alias resolves to `claude-sonnet-4-6[1m]` and defaults to `high` effort; `haiku` stays on `claude-haiku-4-5` with effort unset. `--model` and `--effort` remain user-overridable; `xhigh` is now a first-class effort level and `max` is reserved for users who explicitly opt in.
- Isolate `review` and `adversarial-review` from the user repo with a three-layer design instead of the previous Bash-pattern allowlist (which the Claude CLI does not strictly enforce — once `Bash` is in the allowlist with any sub-pattern, the entire `Bash` tool opens up). Reviews now run inside an ephemeral `git worktree` checked out at the branch tip (or the original repo for `working-tree` scope, so staged/unstaged/untracked changes remain visible), use a bundled read-only git MCP server (`mcp-git` subcommand) exposing `diff`/`log`/`show`/`blame`/`status`/`grep`/`ls_files` as structured tools with strict ref/path validation, and tighten the allowlist to `Read`, `Glob`, `Grep`, `WebSearch`, `WebFetch`, and `mcp__gitReview__*` only (no `Bash` entry).
- Leave network unrestricted in the `read-only` sandbox preset so `WebFetch`/`WebSearch` and the Claude CLI's own API path keep working; safety comes from removing `Bash` from the allowlist rather than from blocking network. File writes outside the OS temp dir stay blocked.
- Expose `--effort` on `review` and `adversarial-review` and document the new defaults in `SKILL.md`, `README.md`, and the internal `cli-runtime` reference.
- Sweep stranded `review-worktrees/`, `sandbox/`, and `mcp/` runtime files older than six hours at the start of every review to reclaim resources after `kill -9` or crashed runs.

## v1.1.0

- Restructure the internal Claude runtime and prompt-shaping guidance from pseudo-hidden `SKILL.md` files into plain internal reference documents, while keeping the public `review`, `adversarial-review`, and `rescue` skills self-sufficient on their critical invocation rules.
- Add a shared internal runtime reference for review/adversarial-review and strengthen the contract tests so installed-root routing, exact `send_input` notification shape, and empty routing-placeholder guards stay locked in across future cleanup passes.
- Tighten the built-in background forwarding contract so the child must run the companion command as one blocking foreground shell-tool call instead of spawning a background terminal/session of its own, and add E2E coverage for that regression.
- Remove workstation-specific absolute internal-doc link targets from the public skill docs so source trees, installed copies, and marketplace snapshots all keep valid internal references.

## v1.0.9

- Add marketplace-aware install foundation for Codex 0.121+: the installer can now prefer `marketplace/add` + `plugin/install` when an official marketplace source is available, while keeping the existing legacy fallback path for unsupported builds.
- Generalize managed plugin identity handling so setup, hook cleanup, and cache detection work for `cc@<marketplace>` installs instead of assuming `cc@local-plugins`.
- Document the new canonical marketplace location at `sendbird/codex-marketplace` and make Sendbird marketplace install the first documented path, with `$cc:setup` called out as the required post-install hook repair step.

## v1.0.8

- Clarify the routing boundary between `$cc:review`, `$cc:adversarial-review`, and `$cc:rescue`, including the rule that ordinary code-review requests default to `review`, stronger scrutiny plus custom focus text belongs to `adversarial-review`, and rescue is only for Claude-owned follow-through work.
- Add E2E coverage that injects both review skills together and verifies the focus-text distinction is surfaced to the parent turn while the adversarial focus path still reaches Claude end to end.
- Refresh the macOS integration concurrency test so aggressive concurrent polling no longer flakes when some jobs finish slightly later than the initial polling window.
- Update development dependencies with the merged Dependabot patch bumps for `@types/node` and `globals`.

## v1.0.7

- Add GitHub CI coverage across Windows, macOS, and Linux, with a portable cross-platform test suite plus Linux-only full integration/E2E coverage.
- Harden background routing by validating `parentThreadId`, combining reserved-job and session-routing metadata into one helper, and making background review/rescue explicitly use built-in forwarding subagents rather than direct detached companion processes.
- Stop exposing managed job log paths through user/model-facing status and result surfaces while keeping on-disk logs for debugging.
- Make installed skill-path materialization consistent for both staged installs and direct local-checkout installs, and centralize installer path helpers for reuse.
- Switch sandbox temp-dir settings from a hardcoded `/tmp` path to the OS temp directory so the runtime configuration stays valid off Linux.

## v1.0.6

- Restore parent-session ownership for built-in background rescue/review runs so resume candidates, plain `$cc:status`, and no-argument `$cc:result` stay aligned after nested child sessions run.
- Distinguish the owning Codex session from the actual Claude Code session in job rendering so `claude --resume ...` points at the real Claude session instead of the parent owner marker.
- Tighten the background review and adversarial-review forwarding contracts around `send_input` notification behavior and add E2E coverage for built-in notification steering in both flows.

## v1.0.5

- Keep built-in background review jobs attached to the parent Codex session so plain `$cc:status` and `$cc:result` stay intuitive after nested rescue/review flows.
- Make `$cc:status --all` show the full job history for the current repository workspace instead of staying session-scoped.
- Harden large-diff review and hook fingerprinting so oversized `git diff` output degrades cleanly instead of failing with `ENOBUFS`.
- Clarify README guidance around review visibility, large diffs, and the difference between session-scoped status and repository-wide status.

## v1.0.4

- Make background built-in rescue/review completions steer users to `$cc:result <job-id>` instead of inlining raw child output.
- Harden reserved job-id handling by requiring real reservations, sanitizing reserved-job paths, and releasing reservations across validation and job-creation failures.
- Add regression coverage for reserved job ids, background completion steering, large diff omission, and untracked directory/symlink review context handling.
- Refresh the README to be more install-first and user-friendly for Codex users trying Claude Code for the first time.

## v1.0.3

- Refresh the README opening copy and update the bundled visual assets for launch/readme presentation.
- Add a GitHub-friendly social preview asset under `assets/social-preview.{svg,png}`.
- Add a changelog release gate so `check`, `prepack`, CI, publish, and `npm version` all fail when the current package version is missing from `CHANGELOG.md`.

## v1.0.2

- Add fallback `cc-*` skill and prompt wrappers only when Codex's official `plugin/install` path is unavailable.
- Remove stale managed fallback wrappers after official install succeeds again and during uninstall/self-cleanup.
- Clarify that marketplace-style installs which bypass the installer should run `$cc:setup` once to install hooks.
- Stabilize the concurrent polling integration assertion used in release verification.

## v1.0.1

- Install and uninstall through Codex app-server when available, with safe fallback activation on unsupported builds.
- Remove the global `cc-rescue` agent and keep only managed Codex hooks outside the plugin directory.
- Switch rescue to the built-in forwarding subagent path and harden hook self-clean behavior.
- Auto-install missing hooks during `$cc:setup`.
- Clarify background unread-result nudges and the hooks-only global state model in the README.

## v1.0.0

- Initial public release of the Claude Code plugin for Codex.
- Includes tracked review, adversarial review, rescue, status, result, cancel, and setup flows.
- Includes Codex hook integration and plugin installer automation.
