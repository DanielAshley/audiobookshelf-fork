# Audiobookshelf naming edge-case pass

Written: 2026-09-20T12:32:02
Scope: **audiobookshelf only** (NOT book-processor).
Canonical layout (from `scripts/directory_parsing.py`):
`Author / (Series|Standalone) / YYYY - Title [Series N] / file.m4b`

## Rules (ambiguous cases)
1. **Year-first book folder is mandatory** for parser validity. If title has a year in it, keep folder year as publication/release year prefix, not narrated-year clutter.
2. **Series brackets** = `[SeriesName Number]` only. Drop marketing tags like `[Unabridged]`, `[GraphicAudio]` from folder name — put those in ABS tags/description, not the directory.
3. **Subtitles**: keep after colon in Title; do not invent a fake series from a subtitle.
4. **Multi-author / anthologies**: Author dir = primary/first-listed; others in ABS metadata authors list — don't fork duplicate trees.
5. **Omnibus / collection**: treat as standalone title unless publisher series number is clear; never reuse series index from a different series.
6. **Parens**: `(Book 3)` → move to `[Series 3]`; `(Dramatized)` → ABS tag, strip from folder.
7. **Duplicate titles across series**: series folder + bracket number disambiguate; never append author to title.
8. **GraphicAudio / full cast**: same as #2 — folder stays clean; tag `graphic-audio` in ABS.
9. **Part/Disc packs**: one book folder; parts as files `Part 01.m4b` etc., not sibling book dirs.
10. **Conflict with book-processor**: ABS must not overwrite curated metadata (existing Epic 1). Renames here are **filesystem path** proposals only; processor remains Product.

## Sample high-ambiguity paths (score≥2) — propose rename pattern
## Live library scan (`/mnt/hdd3/audiobooks/library`)
Scanned: 2026-09-20T12:32:25
High-ambiguity dirs (score≥2): **12**

- score=3 [parens, edition, long] `Shane Hammond/Champions of the Arena/2025 - System Warrior_ A LitRPG Progression Fantasy (Unabridged) [Champions of the Arena 2]`
  - propose: strip marketing parens/edition into ABS tags; keep clean title
- score=3 [parens, edition, long] `Pierce Brown/Red Rising/2025 - Dark Age (1 of 3) [Dramatized Adaptation] _ Red Rising 5 (Red Rising) [Red Rising 5]`
  - propose: strip marketing parens/edition into ABS tags; keep clean title
- score=3 [parens, edition, long] `Mike Evans/Zombies on the Block/2026 - Survival Isn’t for All_ Zombies on the Block, Book 5 (Unabridged) [Zombies on the Block 5]`
  - propose: strip marketing parens/edition into ABS tags; keep clean title
- score=2 [parens, edition] `Sean Loomer/Jack's Tower/2026 - Cheater's Tournament_ A LitRPG Adventure (Unabridged) [Jack's Tower 4]`
  - propose: strip marketing parens/edition into ABS tags; keep clean title
- score=2 [parens, edition] `Edie Skye/Titan Mage/2022 - Titan Mage_ A Harem Fantasy Adventure (Unabridged) [Titan Mage 5]`
  - propose: strip marketing parens/edition into ABS tags; keep clean title
- score=2 [parens, edition] `Edie Skye/Titan Mage/2022 - Titan Mage_ A Harem Fantasy Adventure (Unabridged) [Titan Mage 4]`
  - propose: strip marketing parens/edition into ABS tags; keep clean title
- score=2 [parens, edition] `Edie Skye/Titan Mage/2022 - Titan Mage_ A Harem Fantasy Adventure (Unabridged) [Titan Mage 3]`
  - propose: strip marketing parens/edition into ABS tags; keep clean title
- score=2 [parens, edition] `Edie Skye/Titan Mage/2022 - Titan Mage_ A Harem Fantasy Adventure (Unabridged) [Titan Mage 2]`
  - propose: strip marketing parens/edition into ABS tags; keep clean title
- score=2 [edition, multi-dash] `Arthur C. Clarke/The Collected Stories/2011 - The Collected Stories - Vol III  [The Collected Stories 3]`
  - propose: strip marketing parens/edition into ABS tags; keep clean title
- score=2 [edition, long] `Yuuki Kimikawa/Modern Dungeon Capture Starting with Broken Skills/2026 - Modern Dungeon Capture Starting with Broken Skills, Vol. 3 [Modern Dungeon Capture Starting with Broken Skills 3]`
  - propose: strip marketing parens/edition into ABS tags; keep clean title
- score=2 [edition, long] `Wolfe Locke, Andrew O'Kelley/I Was Just Trying to Avoid People, But Now I'm the Strongest Zombie Slayer/2025 - Apocalypse Greg, Vol 1-3 [I Was Just Trying to Avoid People, But Now I'm the Strongest Zombie Slayer 1-3]`
  - propose: strip marketing parens/edition into ABS tags; keep clean title
- score=2 [edition, long] `Sebastian Guzman/My Cottage Was Transferred To Another World/2026 - My Cottage Was Transferred to Another World, Volume 5 [My Cottage Was Transferred To Another World 5]`
  - propose: strip marketing parens/edition into ABS tags; keep clean title

## Next Hermes-safe batch (when approved)
```bash
# dry-run only — do not execute without Dartanion yes
python3 /mnt/hdd1/git/audiobookshelf/scripts/directory_parsing.py /mnt/hdd1/git/audiobookshelf/audiobooks > /tmp/abs-parse.json
# then a rename dry-run script against nonconforming paths
```

## Out of scope
- book-processor / Home-Website edit-metadata (Product)
- live ABS DB writes / docker restart
