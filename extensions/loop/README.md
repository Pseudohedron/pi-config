# /loop

Run `/reload` after installation.

```text
/loop 10m check the build status and report only changes
/loop 1h review pending tasks
/loop list
/loop stop 1
/loop stop all
```

- Repeats a literal agent prompt in the current session, with the current model/tools/permissions. This is **not a shell scheduler** and does not expand slash commands or prompt templates.
- Supports `s`, `m`, `h`, `d`, including decimals; minimum 10 seconds, maximum 30 days, maximum 20 schedules.
- First dispatch occurs after one interval. A one-second timer checks due work; exact wall-clock dispatch is not guaranteed.
- Waits until the agent is idle and has no queued messages. Only one scheduled prompt is dispatched at a time; reservation lasts until `agent_settled` (including retries and continuations).
- Missed intervals coalesce into one due run, not a backlog. Next dispatch time is the dispatch time plus the interval, not completion time. If a run takes longer than its interval, it can become due immediately after settling. Multiple schedules are served oldest-due first.
- Stopping removes the schedule, not an already-dispatched run. Use Pi's normal abort controls to interrupt that run.
- Session-only: timers and schedules are cleared on reload, session replacement, or exit. Nothing runs while Pi is closed. Timers start only when scheduling the first job.

Repeated prompts can spend tokens and perform actions just like manually submitted prompts. Schedule narrowly scoped tasks and stop unused schedules.

Tests: `node ~/.pi/agent/extensions/workflow-tests.cjs`.
