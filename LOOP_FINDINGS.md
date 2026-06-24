# Loop findings log

Append-only log maintained by the todo-loop (see `LOOP_TASK.md` §4 / §4.5).

- After each task, a `### <task-id>` entry records follow-on work, issues, open questions, or risks
  spotted while doing it (`[follow-up]` / `[issue]` / `[question]` / `[risk]`), or `- none`.
- When an epic finishes, a `# Epic N report — <date>` summarizes what was delivered, consolidates the
  findings raised during that epic, and lists any open items for the user.

---

### T11.2 (2026-06-24)
- [follow-up] Whisper/HF model cache (`HF_HOME=/app/state/.cache`) isn't persisted — the `medium` model will re-download on every container recreate. Added **T11.11** to mount `/app/state`.
- [follow-up] Handoff dirs are `chmod 777` for now; tighten to `1001:1001` ownership once the flow is proven (the entrypoint already chowns to PUID/PGID).
- [question] `OLLAMA_MODEL` set to `qwen3.5:9b` (confirmed installed on the box). The home_website book-processor uses `qwen3:8b`, which is NOT installed — confirm the intended pipeline model.
- [note] The ABS service now also mounts `./book-processor-handoff:/book-processor-handoff` (for T11.4). ABS was not recreated this fire, so it'll pick that up on its next `up` (e.g. the epic-end restore).
- [note] Three book-processor watchers now run concurrently (abs-book-processor, home_website-book-processor, book-processor repo's own). Idle is fine; watch host resources if several process at once.
