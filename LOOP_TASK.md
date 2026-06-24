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
  that the backlog is complete or blocked — make no changes. **If this loop is driven by a cron job,
  also cancel that cron** so it stops firing into a no-op: run `CronList`, find this loop's job, and
  `CronDelete` it. (A blocked-only backlog counts as "no eligible tasks" — cancel; the user re-creates
  the loop after unblocking.) For a session `/loop` or self-paced loop instead, just stop without
  rescheduling.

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

**Runtime testing is allowed and preferred** (per the project owner): you MAY `docker compose build`,
`up -d`, `down`, and recreate THIS project's containers to actually exercise the change — rebuild the ABS
image, restart it, hit the endpoint, watch logs, etc. The ABS server / this project's containers **MAY be
down during a fire — that is acceptable mid-epic.** Prefer a real runtime check over a static-only one
whenever it validates the **Done when**. Keep all container actions scoped to this project's
`docker-compose.yml`; never touch other projects' containers or production data.

Use the task's **Done when:** line as the bar. **If verification fails, the task is not done.**

## 4. Close out

If the task is **done and verified**:
1. Change its `[~]` (or `[ ]`) to `[x]` in `TODO.md`. Add a short `> note:` line under it only if there's
   something the next fire needs to know.
2. **Record follow-ups.** Append a dated `### <task-id>` entry to `LOOP_FINDINGS.md` (repo root) listing any
   follow-on work, issues, open questions, or risks you noticed while doing this task — one bullet each,
   prefixed `[follow-up]` / `[issue]` / `[question]` / `[risk]`. Write `- none` if nothing came up. If a
   follow-up is concrete work, ALSO append it as a NEW task in `TODO.md` (next free id in its category, with
   `Deps:` + `Done when:`) and reference that id in the finding.
3. **If this fire finishes the epic, write the epic report** — see §4.5.
4. Commit everything for this task together (code + `TODO.md` + `LOOP_FINDINGS.md`). Message format:
   `T<id>: <imperative summary>` (e.g. `T1.1: centralize metadata-updater flag check`).
   End the body with the Co-Authored-By trailer used in this repo.
5. `git push origin todo`.
6. **Stop.** Do not pick another task.

If you **cannot finish within the hour** (blocked, bigger than expected, failing verification you can't fix):
1. Leave the box as `[~]`.
2. Add a `> blocked:` line under the task describing exactly where you stopped and the next concrete step.
3. If the partial code is safe (compiles/boots), commit it as `T<id> WIP: <what's done>` and push. If it's
   broken, revert your uncommitted changes (`git checkout -- <files>`) so the branch stays green, keeping only
   the `[~]` + `> blocked:` note.
4. **Stop.** The next fire resumes the `[~]` task.

## 4.5 End-of-epic report (only when an epic finishes)

After flipping the box to `[x]`, look at the task's epic (its `## Epic N` section). If **no** unchecked
`[ ]` or WIP `[~]` tasks remain in that epic (ignore blocked tasks/epics), this fire completed the epic.

**First, restore the stack:** rebuild and bring this project's containers back up and confirm the ABS
server is healthy (`docker compose up -d` → wait for the `audiobookshelf` container to report `healthy`).
The server **must be up and healthy at epic end**, even though it may have been left down mid-epic.

Then append an **epic report** to `LOOP_FINDINGS.md`:

- `# Epic N report — <date>`
- **Delivered:** one line per task in the epic (id + what it shipped).
- **Findings raised during the epic:** consolidate the `[issue]`/`[question]`/`[risk]`/`[follow-up]`
  items recorded for this epic above, marking each as resolved or still-open.
- **Open items for the user:** anything that needs a human decision before the epic's feature is usable.

Commit the report together with the task that completed the epic.

## Guardrails

- One task per fire. One logical commit per task (plus the `[~]` start commit).
- Never merge to `main`, never delete branches, never force-push.
- Don't rewrite or reorder existing `TODO.md` task definitions (only flip status + add `> note:`/`> blocked:`
  lines). You MAY **append new** backlog tasks for follow-ups you discover (next free id, clearly a new item),
  and you must keep `LOOP_FINDINGS.md` current per §4 (and §4.5 at epic end).
- If a task's premise is wrong (file moved, already done, bad assumption), don't guess — mark it `[~]` with a
  `> blocked:` note explaining the mismatch, and stop for human review.
