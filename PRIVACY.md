# Privacy

This page says what the ReachPath plugin for Claude Code sends, keeps and leaves alone. How ReachPath itself handles data is covered by your organization's agreement with ZeroDay Technologies.

## Where data goes

The plugin talks only to ReachPath, over HTTPS, at an address fixed when the plugin is built. No setting and no project can change it. The plugin opens no port on your computer and has no analytics.

## What is sent

| When | What |
|---|---|
| The window starts | the computer's name, the name of the project folder, a code that identifies the project without showing its path, the versions of the plugin and of Claude Code, the operating system |
| Every 30 seconds while the window is open | that it is open, the id of the task in progress, and whether Claude Code is waiting for a person to answer a permission prompt, without the command |
| The window asks what is waiting, or closes | only that it does |
| A task is accepted | the id of the task and the permission mode of the window, such as "default" or "plan" |
| During a task | the progress notes and the questions Claude writes for the person who asked |
| A task ends | the outcome and the answer, or the reason it was given back |
| Files are handed over | their contents, their names without folders, and a checksum |
| You or Claude look something up in the CRM | the search text and the number of results wanted, or the id of the company |

Every request also carries the computer key, the version of the plugin, and a random number for this run of the window. Requests that change something carry one more random number, so that a repeated request is not counted twice. As with any connection, ReachPath can see the network address it comes from.

Before a note, a question, an answer, a reason or a search text is sent, the plugin masks the computer key and the formats of keys it knows. This is an extra net, not a guarantee. It does not look inside files.

## What is not sent

- your conversation with Claude. Claude writes the notes, questions, answers and search texts above, and only those and the files handed over leave;
- the full path of the project or of any file;
- files nobody handed over, files outside the project, and files that usually hold secrets, such as `.env`, private keys and credentials;
- your Claude login. The plugin does not ask for it, read it or store it.

## What stays on your computer

- **The computer key** is kept by Claude Code in its credential store, not in `settings.json`.
- **The plugin's data folder** holds a random secret used to make the project code, and small files for the windows that worked on a task: the ids of tasks, the folders a question may read, the permission mode. The file about a task is deleted after its work ends. If a conversation closes during a question, its file stays, because the limits of the question must still hold when the conversation is resumed.
- **The conversation file** that Claude Code keeps on your computer is read by the plugin in a few cases, for example to see whether a resumed conversation still holds a question. This happens only on your computer. Nothing from it is sent.
- **The log** has ids, states, codes and durations. It never has the key, the text of tasks, answers or full paths.

## Your choices

- Disable or uninstall the plugin in Claude Code with `/plugin`. By default, uninstalling it also deletes its data folder.
- Remove the computer or disconnect the window in ReachPath at any time.
- Take the window back from a task with `/reachpath:stop`.
