---
name: stop
description: Gives the current ReachPath task back, so that the window is free again.
disable-model-invocation: true
---

The user wants this window back.

1. If no ReachPath task was accepted in this conversation, or it was already finished or released, say so and stop.
2. Otherwise call `task_release` from the ReachPath server with the id of that task. As the reason, write "The owner took the window back." unless the user gave another one.
3. Tell the user the result in one sentence. A question goes back to the queue and a task is closed as declined. What was already changed on this computer stays as it is.
4. End your turn without any other work. The limits of a question last until the turn ends.
