# Privacy

This page says what the ReachPath plugin for Claude Code sends, keeps and leaves alone. How ReachPath itself handles data is covered by your organization's agreement with ZeroDay Technologies.

## Where data goes

The plugin talks only to ReachPath, over HTTPS, at an address fixed when the plugin is built. No setting and no project can change it. The plugin opens no port on your computer and has no analytics.

## What is sent

| When | What |
|---|---|
| The window starts | the computer's name, the name of the project folder, a code that identifies the project without showing its path, the versions of the plugin and of Claude Code, the operating system |
| While the window is open | that it is open, the id of the task in progress, and whether Claude Code is waiting for a person to answer a permission prompt, without the command |
| A task is accepted | the permission mode of the window |
| During a task | the progress notes, the questions and the answer Claude writes for that task, and the files handed over for it |
| You look something up in the CRM | the search text or the id of the company |

Every request carries the computer key, so that ReachPath knows whose window it is.

Before a note, a question or an answer is sent, the plugin masks the formats of keys and passwords it knows. This is an extra net, not a guarantee. It does not look inside files.

## What is not sent

- your conversation with Claude, or anything you type outside a task;
- the full path of the project or of any file;
- files nobody handed over, files outside the project, and files that usually hold secrets, such as `.env`, private keys and credentials;
- your Claude login. The plugin does not ask for it, read it or store it.

## What stays on your computer

- **The computer key** is kept by Claude Code in its credential store, not in `settings.json`.
- **The plugin's data folder** holds a random secret used to make the project code, and one small file for each window with a task in progress: the id of the task, the folders it may read, the permission mode. That file is deleted when the task or the session ends, or after 7 days if the session ended unexpectedly.
- **The log** has ids, states, codes and durations. It never has the key, the text of tasks, answers or full paths.

## Your choices

- Disable or uninstall the plugin in Claude Code with `/plugin`. By default, uninstalling it also deletes its data folder.
- Remove the computer or disconnect the window in ReachPath at any time.
- Take the window back from a task with `/reachpath:stop`.
