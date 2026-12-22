# CLAUDE.md

Guidance for Claude Code in this repository: the ReachPath plugin for Claude Code. The user writes Romanian: answer in Romanian. Code, comments, commits and everything published here are in English.

## This repository is public

- Anything committed stays visible in the history. No names of colleagues or clients, local paths, internal addresses, keys, real task texts or internal decisions.
- `docs-internal/` holds the full specification and is ignored by git. Never commit it, quote its internal examples in public files, or force-add it.
- Before every push, read the full diff of what is about to leave.

## Sources of truth

| Question | Document |
|---|---|
| What it does, rules, experiments, build order | `docs-internal/SPEC.md` |
| Manifest, hooks, guard states, tool schemas, API, errors, limits | `docs-internal/TECHNICAL.md` |

- The server side of the same contract lives in the ReachPath repository. A change to the contract is made in both specifications first.
- Read the current Claude Code documentation for plugins, hooks and channels before writing against them. Channels are a research preview and may have changed.
- Chapter 9 of the specification comes first: run the experiments on the mock server and write down the answers.

## Never

- Declare `claude/channel/permission`, return `allow` from a hook, or change the user's permission mode or rules.
- Let a question write, run commands or reach the network. If the guard cannot decide, it refuses.
- Read, ask for or store a Claude login.
- Log the key, task texts, answers or full paths.

## Done

Tests pass on Windows, macOS and Linux; `dist/` matches the sources; `claude plugin validate . --profile directory --strict` passes. Say what was run and what was not.
