# Global agent notes (Pseudo)

## Subagent usage — lessons learned (2026-10-31, Clairvoyance session)

Subagent-first works well for builds, research and review, but keep small steps and decisions in the parent.

**What worked**
- Parallel recon (researcher + scout) feeding one implementer saves wall-clock time.
- Fresh-context reviewers caught real bugs (frame-queue hang, view-state race, render-thread deadlock,
  vtable/version risks, input stealing). A model rarely catches these reviewing its own code.
- Parent context stays on decisions and user feedback instead of large diffs.
- Provider split: writers (worker) on OpenAI, reviewers/researchers/scouts on Anthropic — keep usage split.

**What went wrong**
- A weak worker model (gpt-6.1-terra, low thinking) returned "not implemented" twice on a large task.
  Worker now uses openai/gpt-6.1-sol, medium thinking.
- Supervisor round-trips timed out: a worker waited 30 min for a reply that arrived after its request
  expired. Pre-decide likely questions in the brief.
- A Python file write failed on cp1252 and truncated a gitignored doc (no backup). Tell writers: edit/write
  tools only, never Python or shell redirection for files; back up gitignored docs before edits.
- Branch name `dev/bridge` collided with the existing `dev` branch; use `prefix/name` that doesn't
  shadow an existing branch.
- Reviewers without shell/git could not diff commits; a reviewer approved an unsafe startup fallback that
  later crashed the game. Review is a filter, not proof — user in-game testing stays essential.

**Asset review (2026-11-15, String Bikini session)**
- The built-in `reviewer` agent has no `bash`/`write` (only read/grep/find/ls), so it can't
  run Blender, measure or render. For meshes, NIFs and other generated assets use the
  user-level `asset-reviewer` agent (`~/.pi/agent/agents/asset-reviewer.md`: Anthropic
  Sonnet, bash + write, scratch output only under `build\review\`).
- Check a child's tool list before briefing it for work that needs a shell.
- Workers can report a fix as done when it isn't (the halter "fix"). Always look at the
  renders yourself before accepting, and have the independent reviewer confirm or
  refute named findings.

**Chief visibility:** Launch a Chief as a one-task `parallel` workflow (one task with `agent: "chief"`), so its nested Lead and specialists are visible in the UI. The user confirmed this works.

**How to run subagents next time**
1. Put decisions in the brief up front (licences, policies, fallbacks, stop conditions) so workers rarely
   block on supervisor questions.
2. Give reviewers shell/git access (or paste the diff) so they review commits, not the working tree.
3. Do small/mechanical work directly in the parent: git tags/branches, single-file edits, log checks.
4. Split large implementation into staged worker runs (stage 1 commit, resume for stage 2).
5. For game/engine code: safety constraints (fail closed, main thread, no unverified addresses) in every brief.

## Comment rule (all projects, 2026-11-21)
If you are about to write a comment, stop and rethink. Are you writing prose? Are you justifying a bad
approach? Fix the code instead: rename, extract a function, add a type, simplify. Keep a comment only for a
non-obvious *why* the code cannot express (engine quirk, invariant, measured limit). Never put stage/ticket/spike
tags, history ("now", "no longer", "previously"), restatements of the line, or commented-out code in source; git
history owns that. Include this rule in every writer brief.
