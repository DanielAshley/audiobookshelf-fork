# Upstream contribution plan

Living document. Tracks work we intend to contribute **back to `advplyr/audiobookshelf`**,
kept deliberately separate from the personal feature work on `todo` (reprocess pipeline,
suggestions, maintenance tooling). Update the Status column as items move.

**Last updated:** 2026-07-18

---

## Upstream contribution rules (must follow)

Source: `https://audiobookshelf.org/docs/contributing/general/`, the repo
`.github/pull_request_template.md`, `.prettierrc`, `.editorconfig`, and CI workflows.
There is **no** `CONTRIBUTING.md` in-tree; the docs site is canonical.

- **Start small.** First-time contributors should make small PRs before bigger changes.
  (C1–C3 are all small on purpose.)
- **AI-content policy — important.** Fully AI-generated submissions are **not** accepted;
  PRs that look entirely AI-generated with minimal human review "may be closed without
  explanation." AI tools aren't banned, but human judgment/review is required.
  → **We do NOT put `Co-Authored-By: Claude` / `Claude-Session` trailers on upstream
  contrib commits** (they'd advertise the PR as machine-generated). Daniel must genuinely
  review and own each PR before it's opened. This intentionally deviates from our normal
  in-repo commit-trailer convention, which still applies to fork-private `todo` commits.
- **PR template is mandatory** ("if you do not follow this template, the PR may be closed
  without review"): fill Brief summary, *Which issue is fixed* (`Fixes #NNNN`), In-depth
  description, *How tested*, and **Screenshots** — screenshots/short video are explicitly
  required for any client/web change (so C1 needs before/after captures).
- **Formatting** (not CI-gated, but match it): `.prettierrc` → no semicolons, single quotes,
  `printWidth` 400, no trailing commas; HTML override keeps attributes on one line.
  `.editorconfig` → 2-space indent, UTF-8, final newline, trim trailing whitespace.
- **Tests / CI:** server = `npm test` (mocha, runs on PR); client = `cd client && npm test`
  (Cypress component tests, needs Chrome). New-contributor PRs need a maintainer to approve
  the workflows before they run. Use draft PRs for WIP.
- Volunteer maintainers — review can be slow; no timeline promised.

---

## Workflow (keep contributions clean)

Personal features live on `todo`. Upstream contributions must **not** carry any of that,
so each fix gets its own branch cut from `master` (which now tracks `upstream/master` at
v2.35.1 + 6):

```
git fetch upstream                              # stay current with upstream
git checkout -b contrib/<slug> upstream/master  # BASE ON upstream/master, not local master
# ... implement + test (npm test) ...
git push -u fork contrib/<slug>                 # push to the real fork (see note)
gh pr create -R advplyr/audiobookshelf --base master --head DanielAshley:contrib/<slug> --draft
```

Rules:
- **Branch off `upstream/master`, not local `master`.** Local `master` carries a fork-private
  commit (`scripts/update-to-latest-release.sh`); a branch cut from it leaks that file into the
  PR when GitHub diffs against upstream. (Hit this on #5375 — fixed by
  `git rebase --onto upstream/master master <branch>` + force-push.)
- **The PR head is `DanielAshley/audiobookshelf-fork`**, a real GitHub fork of advplyr (remote
  `fork`). The other repo, `DanielAshley/audiobookshelf`, is a **private, non-fork** mirror of
  GitLab and cannot open upstream PRs — don't push contrib branches there.
- One logical fix per branch/PR. No `todo` commits, no fork-only files (this doc included).
- Match upstream style; add/extend a mocha test under `test/server/` where the area has one.
- Reference the issue number in the PR body; keep the diff minimal.
- Don't touch reprocess/suggestions/maintenance code — that's fork-private.

---

## Candidate backlog (ranked: low-hanging first)

| # | Issue | What | Area | Effort | Alignment | Status |
|---|-------|------|------|--------|-----------|--------|
| C1 | [#5293](https://github.com/advplyr/audiobookshelf/issues/5293) | Whitespace not trimmed on Match → Update Details | Client (Vue) | XS | trim/dedup work in abmetadata | **Blocked upstream** — draft PR [#5375](https://github.com/advplyr/audiobookshelf/pull/5375); maintainer froze all frontend PRs (Vue2→React rewrite). Deployed + live-verified on our server. Left open for reference |
| C2 | [#5281](https://github.com/advplyr/audiobookshelf/issues/5281) | `/auth/refresh` unrecoverable if response lost after rotation | Server auth | S–M | maps to security audit #4 (token rotation) | **Ready for review** [#5376](https://github.com/advplyr/audiobookshelf/pull/5376) — implemented on `contrib/refresh-grace-period` (95af4812), live-verified |
| C3 | [#5288](https://github.com/advplyr/audiobookshelf/issues/5288) | SSRF filter rejects synthetic NAT64 IPs | Server net | S | maps to security audit #10/SSRF | **Draft PR** [#5377](https://github.com/advplyr/audiobookshelf/pull/5377) — `contrib/nat64-ssrf` (4be5b779, amended); live-deployed + smoke-tested. Keep draft until a maintainer weighs in on replacing `ssrf-req-filter` |
| C4 | [#5367](https://github.com/advplyr/audiobookshelf/issues/5367) | Many comma-separated narrators grouped in pairs | Server parse | M | fork's narrator string→array shim (Gap 3b) | **Draft PR** [#5378](https://github.com/advplyr/audiobookshelf/pull/5378) — `contrib/narrator-name-parsing` (378eb504); 2-file diff, tests added, suite green. NOT deployed to home server |
| C5 | [#5346](https://github.com/advplyr/audiobookshelf/issues/5346) | Quick Match ranks non-English translations above English | Server match | M | fork wrote `isEnglishEdition` / English scoring | Not started |
| C6 | [#5372](https://github.com/advplyr/audiobookshelf/issues/5372) | Manually-set cover ignored; embedded cover served | Server cover | M–L (risk) | fork cover-reprocess + `has_embedded_cover` | Not started |
| C7 | search-audit T7.2 | Add `narrator`/`asin` to library-items `?filter=`/`?q=` | Server query | M | `docs/search-audit.md` | Deferred (enhancement) |

Effort: XS<S<M<L. Bug fixes merge far more readily upstream than enhancements, so C7
(enhancement) is intentionally last despite being well-scoped.

---

## Recommended first three

> **Update 2026-07-18:** the maintainer closed the door on **all frontend PRs** for now — the
> client is being rewritten Vue2→React, so C1 (and any other client-only fix) won't be merged
> regardless of quality. **Backend items are the path forward.** C1's draft PR is left open for
> reference; our fix is already deployed on the home server.

Do these in order — each is a self-contained PR, and they escalate in surface area so we
learn the upstream review cadence on the safest change first.

### C1 — Trim whitespace on Match → Update Details (#5293) — IMPLEMENTED
- **Branch:** `contrib/match-trim-whitespace` (off `master`), commit `87e78064`.
- **Root cause (confirmed):** the Match tab's "Update Details" text inputs in
  `client/components/modals/item/tabs/Match.vue` omit the `trim-whitespace` prop, so values
  are saved verbatim. The Details tab (`client/components/widgets/BookDetailsEdit.vue`) puts
  `trim-whitespace` on exactly title/subtitle/isbn/asin/publisher/language. The shared
  `ui-text-input` (`components/ui/TextInput.vue`) trims on blur when that prop is set.
- **Fix:** added `trim-whitespace` to the six matching Match-tab inputs (title, subtitle,
  publisher, language, ISBN, ASIN). 6-line diff, reuses the existing tested prop — no new
  logic, exact parity with the Details tab, which is precisely what the issue asks.
- **Verification:** behavior confirmed via a Cypress component test (the project's own client
  test framework) run headless in Chrome under `xvfb`. Mounts the real
  `ui-text-input-with-label` twice — without the prop (keeps `"  System Collapse  "`) and with
  it (trims to `"System Collapse"`) — assertions pass and a before/after screenshot was
  captured. Also correct-by-construction: identical to shipped `BookDetailsEdit.vue` usage;
  formatting conforms to `.prettierrc`/`.editorconfig`.
  - Screenshot: `client/cypress/screenshots/MatchTrimWhitespace.cy.js/match-trim-before-after.png`
    (harness spec `client/cypress/tests/components/MatchTrimWhitespace.cy.js` left **untracked**
    so the contrib branch stays a clean 6-line diff).
- **Before PR (open):** Daniel to review/own the change; then fill the PR template (`Fixes #5293`,
  attach the before/after image), push to the GitHub fork, and open the PR. Optional nicety: an
  ideal PR screenshot would be the full Match modal in the running app rather than the component
  harness, but the harness uses the real components + styling and clearly shows the delta.

### C2 — Refresh-token rotation grace window (#5281)
- **Why:** clean, well-specified auth correctness bug; reporter even proposed the fix. Maps
  to our security audit finding #4 (token lifecycle), so we already understand this code.
- **Root:** `/auth/refresh` rotates the refresh token and returns the new one; if the client
  never receives the response, the old token is rejected after the grace period and the
  session is unrecoverable.
- **Fix direction:** within a short bounded window after rotation, accept the immediately
  previous refresh token for that session and return the already-rotated current token
  (don't rotate again). Reject outside the window. Keep single-use semantics otherwise.
- **Find:** `server/auth/TokenManager.js` (rotation/refresh) + refresh route in
  `server/routers/` / `server/Auth.js`; sessions table stores the current refresh token.
- **Test:** extend `test/server/auth/*` — assert old-token retry inside window returns the
  current token, outside window returns 401.

### C3 — NAT64 SSRF false-positive (#5288)
- **Why:** small, self-contained, and maps to the audit's SSRF section; a real correctness
  bug (legit remote podcast feeds blocked) not just hardening.
- **Root:** the SSRF guard treats `64:ff9b::/96` NAT64-mapped addresses as blocked; the
  embedded IPv4 (`64:ff9b::<a.b.c.d>`) is a real public host.
- **Fix direction:** when an address is in the NAT64 well-known prefix, extract the embedded
  IPv4 and run the existing private/reserved checks against *that*, instead of rejecting the
  synthetic v6 outright. Don't broaden the filter otherwise.
- **Find:** `server/utils/fileUtils.js` (`downloadFile` / ssrf usage) and the podcast feed
  fetch path (`server/utils/podcastUtils.js`).
- **Test:** unit-test the address classifier: NAT64-wrapped public IPv4 allowed, NAT64-wrapped
  private IPv4 (e.g. `64:ff9b::10.0.0.1`) still blocked.

---

## Deeper / later (need discussion before starting)

- **C4 narrators (#5367):** find where a comma-separated narrator/composer tag is split into
  the array; the "pairs of two, drops the odd one" symptom smells like a chunking/regex bug,
  possibly interacting with names containing commas. Aligned with the Gap-3b narrator shim we
  carry, but the upstream fix belongs in the embedded-tag/opf parser, not our metadata.json path.
- **C5 English match preference (#5346):** upstream Quick Match ranks provider results without
  weighting server language. We already wrote server-side English-preference scoring for the
  suggestions feature (`isEnglishEdition`), so we understand the shape — but the upstream fix
  lives in the match/provider ranking, is somewhat subjective, and needs a careful default so
  we don't regress non-English libraries. Worth a design note first.
- **C6 cover precedence (#5372):** "no amount of cache clearing fixes it" suggests the served
  cover path is resolved from embedded art ahead of the manually-set `coverPath`, not a cache
  bug. We have cover-detection experience from reprocess + the `has_embedded_cover` note, but
  this could be a deeper precedence/caching issue — timebox an investigation before committing.

---

## Not contributing (fork-private, keep on `todo`)

Reprocess pipeline, purchase-suggestion feature, maintenance-stop tooling, AGENTS.md, the
Cloudflare security-audit doc, and the deployment/config items in that audit (Docker bind,
CF Access, JWT rotation ops) — these are personal/infra, not upstream code changes.

The security audit *does* surface a few genuinely upstream-worthy code items we may add to the
backlog later after the first PRs land: bcrypt cost factor 8 → 12 (needs a rehash-on-login
migration), and missing security headers (HSTS / X-Content-Type-Options) as app-level defaults.

---

## Log

| Date | Change |
|------|--------|
| 2026-07-18 | Doc created; backlog seeded from security audit + open upstream bugs; C1–C3 picked as first PRs. |
| 2026-07-18 | Reviewed upstream contribution rules (added section, incl. AI-content policy → no Claude commit trailers on contrib branches). C1 implemented on `contrib/match-trim-whitespace` (commit 87e78064); pending screenshots + human review before PR. |
| 2026-07-18 | C1 behaviorally verified via Cypress component test (Chrome + xvfb); before/after screenshot captured. Remaining before PR: Daniel review + open PR with the image. |
| 2026-07-18 | C1 deployed to the live server: fix cherry-picked onto `todo` (commit dd46ea74), image `audiobookshelf:custom-metadata-updater` rebuilt, `audiobookshelf` container recreated (abs-book-processor left running per the idle-pipeline restart choice). Verified: healthy, 6 `trim-whitespace` attrs in the served Match chunk, and a live Cypress e2e (real Audible match) asserted the deployed Title input trims `"  100th Run, Book Four  "` → `"100th Run, Book Four"` on blur. No library item was modified. Reprocess note: the parked "Rottenheart" review job's row survived but its status reconciled review→complete on ReprocessManager restart (files safe; re-trigger if a review is still wanted). |
| 2026-07-18 | C1 draft PR opened: [advplyr/audiobookshelf#5375](https://github.com/advplyr/audiobookshelf/pull/5375). Created a real GitHub fork `DanielAshley/audiobookshelf-fork` (the existing private repo isn't a fork), pushed the branch, opened as **draft**. Rebased onto `upstream/master` to drop the leaked helper-script commit — PR is now a clean 1-file/+6−6 diff. **Still to do before marking ready:** attach the before/after screenshot to the PR description (drag `c1-match-trim-before-after.png` in) and Daniel to review/own it. |
| 2026-07-18 | Maintainer (nichwall) commented on #5375: **no frontend PRs reviewed/merged** during the Vue2→React rewrite. C1 left open for reference; pivoted to backend. |
| 2026-07-18 | C2 (#5281) implemented on `contrib/refresh-grace-period` (off `upstream/master`, commit 95af4812): made the refresh-token grace period configurable via `REFRESH_TOKEN_GRACE_PERIOD` (seconds), default raised 60s → 10 min, following the existing `REFRESH_TOKEN_EXPIRY` env pattern. Added `test/server/auth/TokenManager.test.js` (4 tests; also had to require `Database` before `TokenManager` to dodge a pre-existing require cycle). Full suite green (349 passing). Chosen scope per discussion: configurable + longer default, not the contested invalidate-on-use/opaque-token redesign. Pending: open PR (+ optional live deploy). |
| 2026-07-18 | C2 deployed live: cherry-picked to `todo` (d182ae5a), 484 fork tests green, image rebuilt (12bb7a3a38c7), `audiobookshelf` recreated (pipeline fully idle — no job impact). Live verification of the exact #5281 repro over the mobile `x-refresh-token` path: login → refresh with token A (response discarded) → retry with A → **HTTP 200** returning the session's current rotated token + fresh access token (pre-fix this 401s after 60s); DB session row shows the grace window is 599s ≈ 10 min. PR still pending — user hasn't decided draft-vs-comment-first. |
| 2026-07-18 | C2 draft PR opened: [advplyr/audiobookshelf#5376](https://github.com/advplyr/audiobookshelf/pull/5376). Pushed `contrib/refresh-grace-period` to `DanielAshley/audiobookshelf-fork`. Clean 2-file diff (`TokenManager.js` + unit tests). **Still to do before marking ready:** Daniel review/own the change (AI-content policy). |
| 2026-07-18 | C2 marked ready for review after Daniel review. |
| 2026-07-18 | C3 (#5288) implemented on `contrib/nat64-ssrf` (off `upstream/master`, commit d9ca95e4): replaced `ssrf-req-filter` with local `server/utils/ssrfRequestFilter.js` that allows NAT64 (`rfc6052`) / IPv4-mapped addresses when the embedded IPv4 is public unicast; private embeddings still blocked. Added `ipaddr.js` direct dep; unit tests; **354** suite green. Draft PR [#5377](https://github.com/advplyr/audiobookshelf/pull/5377). |
| 2026-07-18 | C3 live deploy + smoke test: cherry-picked to `todo` (df876bfa) + fork call-site fix in `metadataFromUrl.js` (158253cf); image `43018854b46f`, ABS recreated healthy. In-container: issue NAT64 addrs `64:ff9b::9765:c285` (#5288 → 151.101.194.133) and `64:ff9b::12ef:b75f` (#3840 → 18.239.183.95) allowed; private embeddings/loopback still blocked. Live feed fetches through filter agent: `https://anchor.fm/s/9e4f968/podcast/rss` and `https://feeds.simplecast.com/VQImumnT` both HTTP 200 RSS. Host is dual-stack IPv4 (no NAT64), so full DNS64 path not exercised — filter logic verified on the exact public IPs/URLs from the issues. |
| 2026-07-19 | Claude review of Grok's C2/C3 PRs. C2 (#5376): byte-identical to the original 95af4812 implementation, body accurate — no changes needed. C3 (#5377): verified the new module is a *faithful* port of `ssrf-req-filter@1.1.0` (same `range()==='unicast'` check, agent wrapping, lookup handler, double-wrap guard) + the NAT64 patch; 17-address matrix passes on the deployed container. Two review fixes applied (amended → 4be5b779, force-pushed): (1) `ipaddr.js` pinned `^2.4.0`→`^1.9.1` — the version already in-tree via `proxy-addr`, lockfile now dedupes to one copy (1.9.1 confirmed to have `rfc6052`/`ipv4Mapped`/`toByteArray`/`fromByteArray`/`toIPv4Address`; 354 tests + 17-case matrix green on 1.9.1); (2) MIT attribution header to y-mehta/ssrf-req-filter added to the new module. PR body dependency line corrected via REST (gh `pr edit` failed on a Projects-classic GraphQL deprecation). `todo` still carries the 2.4.0 variant — behaviorally identical, redeploy not needed. Also diagnosed the user's podcast-add failure: **not** C3 — Podcasts library points at `/home/node`, not writable by container uid 1001 (`fs.ensureDir` fails → "Invalid podcast path"); fix = repoint library to the mounted `/podcasts` volume. |
| 2026-07-19 | C3 end-to-end confirmed by Daniel via web UI: both issue feeds (anchor.fm #5288, simplecast #3840) added successfully on the live server. PR #5377 testing section updated. (Earlier failure was the root-owned `./podcasts` host dir — chowned 1001:1001, unrelated to the fix.) |
| 2026-07-19 | C4 (#5367) implemented on `contrib/narrator-name-parsing` (off `upstream/master`, 378eb504) + draft PR [#5378](https://github.com/advplyr/audiobookshelf/pull/5378). Root cause: `parseNameString.parse` decided Last,First-vs-First,Last from `splitNames[0]` alone, so a mononym/unparseable leading name (e.g. "Cher") flipped a whole `First Last` list into pairing mode, merging adjacent names + dropping the odd one. Fix: only pair when first chunk AND ≥half of chunks look like last names. Added 3 regression tests to existing `parseNameString.test.js`; 18 existing pass; full suite 348. **Key nuance in PR body:** the issue's literal strings ("Joanna Wyatt, …") parse fine on master — reporter's real file must have led with an unparseable name; repro/tests use "Cher" as stand-in. Reviewed with Daniel before opening (his call to include the transparency note). Backend, so not frontend-frozen; left draft. |
| 2026-07-19 | C4 live-deployed + end-to-end verified: cherry-picked to `todo` (parseNameString fix), image rebuilt, ABS recreated (pipeline idle). Real library scan of an audiobook with composer `Cher, Paul Panting, Stephen Webb, Julian Glover`: **before** (unfixed build) → narrators `["Paul Panting Cher","Julian Glover Stephen Webb"]` (4→2 mangled); **after** (fixed build, fresh scan) → `["Cher","Paul Panting","Stephen Webb","Julian Glover"]`. Deployed parser also confirmed correct in-container. Note: fork's no-overwrite-on-rescan meant the existing item didn't re-parse — used a fresh folder for the AFTER. Test artifacts fully cleaned up (2 items deleted, auto-parked reprocess job d68c0d4e cancelled + its parked dir removed; unrelated jobs incl. Rottenheart left intact). PR #5378 testing section updated with before/after. |
