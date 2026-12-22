# ReachPath for Claude Code

Connects a Claude Code window to your organization's ReachPath assistant. People you allow can ask the window a question or give it a task, and the window sends back the answer. You can also look up companies in your ReachPath CRM without leaving Claude Code.

**Status: in development. There is nothing to install yet.**

## What it does

- The owner of the window decides who can use it: ask only, tasks with the owner's approval, or direct tasks.
- While a question is being answered, the plugin blocks file changes and commands.
- Claude Code permission prompts stay with the owner, at the computer.

## What it does not do

- It does not send your conversation to ReachPath. Only the task status, the answer and the files handed over for that task are sent.
- It does not ask for, see or store your Claude login.
- It does not change your Claude Code permissions.

## Requirements

A ReachPath account, Claude Code 2.1.295 or later, and Node.js 20 or later.

## License

Apache License 2.0. Copyright 2026 ZERODAY TECHNOLOGIES S.R.L. ReachPath is a ZeroDay Technologies product. Claude Code is a product of Anthropic; this plugin is not made or endorsed by Anthropic.
