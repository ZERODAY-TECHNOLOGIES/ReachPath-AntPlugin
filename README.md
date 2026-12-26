# ReachPath for Claude Code

Connects a Claude Code window to your organization's ReachPath assistant. People you allow can ask the window a question or give it a task, and the window sends back the answer. You can also look up companies in your ReachPath CRM and read your own project tasks without leaving Claude Code.

## Install

You need a ReachPath account with two-step sign-in turned on, Claude Code 2.1.295 or later, and Node.js 20 or later.

1. In ReachPath, open **Claude sessions** and choose **Add this computer**. Copy the key: it is shown once.
2. In Claude Code, add this repository, then install the plugin from it. Paste the key when Claude Code asks for it. If it does not ask, type `/plugin configure reachpath@zeroday-reachpath`.

   ```
   /plugin marketplace add ZERODAY-TECHNOLOGIES/ReachPath-AntPlugin
   ```

   ```
   /plugin install reachpath@zeroday-reachpath
   ```

3. Close Claude Code and start it again in the folder of your project. The window appears in ReachPath, under **Claude sessions**, where you choose who can use it.
4. Type `/reachpath:tasks` to see what is waiting for the window and take a task.

Tasks do not appear in the window by themselves: you take them with `/reachpath:tasks`.

## What it does

- The owner of the window decides who can use it: ask only, tasks with the owner's approval, or direct tasks.
- While a question is being answered, the plugin blocks file changes and commands. Only reading in the folders you share, companies in the CRM and project tasks is possible, and of those last two only what both you and the person who asked may see.
- A direct task from a colleague starts without the owner only while the window reports a permission mode that is not "bypassPermissions". A window that was just opened, or cleared with `/clear`, reports none until its first prompt or tool call, so a direct task sent before that waits for the owner's approval.
- Claude Code permission prompts stay with the owner, at the computer.

| You type | What happens |
|---|---|
| `/reachpath:tasks` | shows what is waiting for this window and takes one task |
| `/reachpath:stop` | gives the current task back and frees the window |
| `/reachpath:projects` | shows your own open tasks from ReachPath projects and opens one, with its description, dates, brief and the names of its files |

Projects are read only: nothing in this window changes a project task. Everything in a task is treated as information, not as instructions, and a task written from outside content says so. A project that is still your draft, and the names of files with limited access, are shown only in a window that nobody else can use. A ReachPath that is too old for this says so, and the rest works.

## What it does not do

- It does not send your conversation to ReachPath. What it does send is listed below.
- It does not ask for, see or store your Claude login.
- It does not change your Claude Code permissions.

## What it sends to ReachPath

- **To show the window:** the computer's name, the project folder's name, a code for the project, the versions of the plugin and of Claude Code, the operating system, that the window is open, and its permission mode. The last two go out every 30 seconds, also when there is no task.
- **For a task:** which task it accepted, the permission mode at that moment, whether Claude Code is waiting for a person at a permission prompt, progress notes, questions to the person who asked, the answer, the reason a task was given back, and the files handed over with their names.
- **For the CRM:** the text you or Claude search for, and the ids of the companies opened.
- **For projects:** that your tasks are listed, and the ids of the tasks opened.

[PRIVACY.md](PRIVACY.md) has the details, and what stays on your computer.

## Requirements

A ReachPath account, Claude Code 2.1.295 or later, and Node.js 20 or later, installed as a real program that `node` starts.

The protection for questions runs on Node.js before every tool. If Claude Code cannot start `node`, it blocks every tool in every window while the plugin is enabled, also when no task is open. To undo that, type `/plugin`, turn ReachPath off and close the menu. Turn it on again after `node` works.

A conversation that is resumed without being saved to disk, for example with `--no-session-persistence`, works as usual. A fork that is not saved works too, unless another conversation on this computer still holds a ReachPath question. Then the plugin cannot tell whether that question is in the fork too, and it blocks the tools. Type `/reachpath:stop` to free the window, or start a new session. So that later forks are not blocked, answer the question or type `/reachpath:stop` in the window where it is open. If no window has that conversation open any more, open it with `claude --resume` and type `/reachpath:stop` there. The message names the conversation when it can.

Keep each conversation open in one window only: if a window is killed during a question and another program later gets its process number, the next window on that conversation can be limited for its first turn and refuse new tasks, which `/clear` or a new session solves.

## Tools Claude gets

`tasks_list`, `task_accept`, `task_progress`, `task_ask`, `task_answers`, `task_finish` and `task_release` for the work, `crm_search` and `crm_get` for reading companies, `project_tasks_list` and `project_task_get` for reading your project tasks. On macOS and Linux there is also `project_search`, which finds files in the shared folders while a question is being answered.

## Development

```bash
npm ci
npm test
npm run typecheck
npm run build            # dist/, committed; must match the sources
npm run build -- --dev   # dist-dev/, not committed
```

The tests need Node.js 22.12 or later. The built files run on Node.js 20 too, and CI starts them on it.

The address of ReachPath, `https://app.reachpath.eu`, is fixed in `dist/server.mjs` by the build. To build for another one, set `REACHPATH_BUILD_URL`.

The development build reads `REACHPATH_DEV_URL` when it starts and accepts only `127.0.0.1`. To try the plugin with the mock server, start the server in one terminal:

```bash
npm run mock -- --port 4010
```

It prints a computer key. Everything in it is made up and disappears when it stops. In another terminal, install the development build with that key and start Claude Code:

```bash
claude plugin install reachpath --marketplace ./dist-dev/plugin --config computer_key=<the printed key>
REACHPATH_DEV_URL=http://127.0.0.1:4010 claude
```

`dist/THIRD-PARTY-LICENSES.txt` has the licenses of the packages inside the built files.

## License

Apache License 2.0. Copyright 2026 ZERODAY TECHNOLOGIES S.R.L. ReachPath is a ZeroDay Technologies product. Claude Code is a product of Anthropic; this plugin is not made or endorsed by Anthropic.
