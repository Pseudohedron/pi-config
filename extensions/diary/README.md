# /diary

Run `/reload` once after installation, then `/diary` to create a Markdown work diary covering the trailing **12 hours**, measured at invocation. Reports live in `<agent-dir>/diary/<UTC timestamp>-<unique ID>.md` (normally `~/.pi/agent/diary/`). `/diary help` explains scope; `/diary cancel` aborts research. Reload/session switch/exit cancels pending research too.

## Research

- Recursively discovers JSONL sessions in `<agent-dir>/sessions` plus the active session directory; scans timestamps, not just session creation dates or file modification times. Thus older sessions with recent work are included.
- Streams all recorded branches, including abandoned attempts. Records carry source file, entry ID, parent ID, and timestamp. The model is instructed to deduplicate clones/shared history and not treat alternative branches as final state.
- Reviews user/assistant text, tool calls and results, direct bash executions, extension messages, and in-window compaction/branch summaries. Thinking, images, system prompts, and arbitrary extension state are excluded.
- Summarizes evidence in bounded chunks, hierarchically merges notes if necessary, then synthesizes completed/verified work, unfinished tasks, lessons, decisions, and next steps.
- Uses the model selected when the command starts, through Pi's authenticated model registry. This is model research, not an autonomous tool-enabled agent: it cannot execute historical instructions, inspect repositories, or verify claims beyond the session evidence.
- Saves a report only after successful synthesis; writes via a temporary file. Model failures abort rather than silently dropping evidence. File discovery/read gaps and malformed lines are disclosed in the report. Oversized records use 6,000-character head/tail excerpts; omissions are counted.

## Privacy, cost, and limitations

**Relevant transcript content is sent to the selected model's provider.** Tool arguments/results can contain secrets. The researcher is instructed not to reproduce secrets, but this is not a reliable secret sanitizer. Do not use this command on sensitive histories unless that provider is approved. Reports can contain private project information: review before sharing.

Research is sequential and can make many paid model calls during a busy period. The report records call count and model; nested command calls may not appear in Pi's ordinary session usage totals. A second `/diary` is rejected while one is running. `/diary cancel` can stop an active request.

Only discoverable on-disk sessions are covered, not arbitrary custom session directories elsewhere, unsaved sessions, other machines, or external archives. Only records timestamped in the window are included; summary records may mention older work and are explicitly labeled. There is no global snapshot lock across concurrently changing sessions. Final model synthesis is lossy and may make mistakes; source references and coverage help audit it. Large individual JSONL lines are parsed in memory before excerpting.

The command does not edit AGENTS.md or promote lessons to persistent instructions automatically.

## Validation

From your home directory:

```sh
node .pi/agent/extensions/workflow-tests.cjs
```

Tests use synthetic session files and mocked model responses; no paid provider requests are required.
