# LOOP_TASK — one TODO item per loop fire

You are running on a recurring **1-hour loop**. Each fire you complete **exactly one** task from `TODO.md`,
verify it, close it out, and **stop**. Do not start a second task — the next fire handles the next one.

## 0. Setup (every fire)

1. Be on the `todo` branch: `git checkout todo` then `git pull --ff-only origin todo`.
2. Open `TODO.md` and read the **Conventions** section.

## 1. Pick the task

- Scan `TODO.md` top to bottom and select the **first `[ ]` task whose `Deps:` are all `[x]`**.
- Skip any task whose deps aren't satisfied yet; take the next eligible one.
- **Skip blocked work entirely:** if a task has a `> Blocked:` note beneath it, or it sits under an
  epic/section header followed by a `> 🚫 BLOCKED` note, treat it as ineligible (do not start, do not
  mark `[~]`). A blocked epic stays untouched until a human removes the BLOCKED note.
- If a task is marked `[~]` (WIP from a prior fire), **resume that one** instead of starting a new task.
- If there are no eligible `[ ]`/`[~]` tasks (all done or all blocked on unmet deps), **stop** and report
  that the backlog is complete or blocked — make no changes.

Announce the chosen task ID + title before doing anything else.

## 2. Do the task

- Mark it `[~]` in `TODO.md` and commit that single change first (`chore: start T<id>`), so a crash mid-task is visible.
- Break the task into a few subtasks in your head; read the files named in the task before editing.
- Keep changes **scoped to this one task**. Don't refactor or touch other tasks' areas.
- Reuse existing code/utilities (the task lists the relevant paths). Don't build new subsystems when one exists.
- AI features are **opt-in** and must **degrade gracefully** when Ollama is unreachable — never a hard dependency.
- Assume a **single primary user**, but keep data per-user where the schema already is.
- For **research-only** tasks, the deliverable is the named doc/file — write it, that's the work.

## 3. Verify (required before closing)

Pick what fits the task:
- Server logic → run the relevant unit tests (`npm test` in the repo root) or add one; confirm the server still boots.
- API change → exercise the endpoint and confirm the expected JSON.
- Client change → confirm it builds (`npm run generate` in `client/` if needed) and the UI renders.
- Research/doc task → the doc exists and answers the task's question.

Use the task's **Done when:** line as the bar. **If verification fails, the task is not done.**

## 4. Close out

If the task is **done and verified**:
1. Change its `[~]` (or `[ ]`) to `[x]` in `TODO.md`. Add a short `> note:` line under it only if there's
   something the next fire needs to know.
2. Commit everything for this task together. Message format:
   `T<id>: <imperative summary>` (e.g. `T1.1: centralize metadata-updater flag check`).
   End the body with the Co-Authored-By trailer used in this repo.
3. `git push origin todo`.
4. **Stop.** Do not pick another task.

If you **cannot finish within the hour** (blocked, bigger than expected, failing verification you can't fix):
1. Leave the box as `[~]`.
2. Add a `> blocked:` line under the task describing exactly where you stopped and the next concrete step.
3. If the partial code is safe (compiles/boots), commit it as `T<id> WIP: <what's done>` and push. If it's
   broken, revert your uncommitted changes (`git checkout -- <files>`) so the branch stays green, keeping only
   the `[~]` + `> blocked:` note.
4. **Stop.** The next fire resumes the `[~]` task.

## Guardrails

- One task per fire. One logical commit per task (plus the `[~]` start commit).
- Never merge to `main`, never delete branches, never force-push.
- Don't edit `TODO.md` task definitions except to flip status and add `> note:`/`> blocked:` lines.
- If a task's premise is wrong (file moved, already done, bad assumption), don't guess — mark it `[~]` with a
  `> blocked:` note explaining the mismatch, and stop for human review.
