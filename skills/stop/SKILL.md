---
name: stop
description: Gives the current ReachPath task back, so that the window is free again.
disable-model-invocation: true
---

The user wants this window back.

1. Find the id of the ReachPath task this window works on. If you do not know it from this conversation, for example after `/clear`, call `tasks_list` from the ReachPath server: `in_progress` has it, and if ReachPath cannot be reached, the error message has it.
2. If there is no such task, say so and stop. The exception: ReachPath refused a tool in this conversation because it cannot read the conversation or its guard state, or the user says that it does. Then go on with the id `00000000000000000000000000`. The error that comes back is expected, and the window is free all the same.
3. Call `task_release` with that id. As the reason, write "The owner took the window back." unless the user gave another one.
4. Tell the user the result in one sentence. A question goes back to the queue and a task is closed as declined. What was already changed on this computer stays as it is. If ReachPath could not be reached, the window is free all the same, and ReachPath marks the task as interrupted.
5. End your turn without any other work. The limits of a question last until the turn ends.
