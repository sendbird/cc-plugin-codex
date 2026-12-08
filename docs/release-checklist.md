# Release live smoke

CI does not check model behavior. Before tagging a release, run this with real Codex and real Claude Code, on macOS and on Linux, with at least two models. Leave Codex on its default sandbox. Do not pass `--dangerously-bypass-approvals-and-sandbox`.

- [ ] `update` from the GitHub marketplace, not a local path. The installed plugin matches the release commit.
- [ ] Background `$cc:rescue` still finishes when the turn runs longer than 60 seconds.
- [ ] `$cc:cancel` of a running job under that default sandbox reports that the sandbox blocked the signal and tells you to rerun with escalated permissions. The escalated rerun leaves the job cancelled.
- [ ] The rescue and cancel checks pass on the second model.
- [ ] macOS and Linux both completed this list.
