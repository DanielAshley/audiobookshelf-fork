# Cover resolution audit (T2.1)

Documents the current cover-resolution order for audiobooks during a library scan.
Input for **T2.2** (use embedded cover) and **T2.3** (use sidecar image).

---

## New-item scan (`BookScanner.addLibraryItemScanData`)

Steps run in order; each subsequent step only runs if `coverPath` is still unset.

| Step | Source | Code location | Notes |
|------|--------|--------------|-------|
| 1 | **Sidecar image file** in the book folder (any image ext) | `getBookMetadataFromScanData` `BookScanner.js:701` | Prefers a file named `cover.*` over the first image found. Set into `bookMetadata.coverPath`. |
| 2 | **Embedded cover art** in audio file (`embeddedCoverArt` flag) | `BookScanner.js:559`, `CoverManager.saveEmbeddedCoverArt` | Extracts the embedded image to disk (`/metadata/items/<id>/cover.jpg` or book folder if `storeCoverWithItem`). Skips if `cover.jpg` already exists at dest. |
| 3 | **Ebook cover** (epub/pdf embedded image) | `BookScanner.js:564`, `CoverManager.saveEbookCoverArt` | Overwrites dest if already exists (TODO comment in the code). |
| 4 | **Online search** (`BookFinder.findCovers`) | `BookScanner.js:574`, `BookScanner.searchForCover` | Only runs if `scannerFindCovers` setting is on. **Already blocked** by `isBuiltinMetadataUpdaterDisabled()` (T1.1). Downloads from provider URL via `CoverManager.downloadCoverFromUrlNew`. |

**Current precedence:** sidecar > embedded audio > embedded ebook > online search.

---

## Existing-item rescan (`BookScanner.updateLibraryItemScanData`)

The rescan flow is more conservative — it only touches the cover in specific conditions.

| Condition | Action | Code location |
|-----------|--------|--------------|
| Existing `media.coverPath` file was **removed** from disk | Clear `media.coverPath = null` | `BookScanner.js:151` |
| Existing `media.coverPath` file was **modified/renamed** in the folder | Update path to new filename | `BookScanner.js:157` |
| `media.coverPath` is **null** and image files are in the folder | Set to sidecar image (prefer `cover.*`) | `BookScanner.js:171` |
| `bookMetadata.coverPath` differs from `media.coverPath` AND original path no longer exists | Replace with new sidecar path | `BookScanner.js:340` |
| `media.coverPath` is null (after metadata sources applied) | Set from sidecar `bookMetadata.coverPath` | `BookScanner.js:344` |
| Still no cover after all of the above | Try embedded audio art → embedded ebook art | `BookScanner.js:372` |
| Still no cover AND `scannerFindCovers` is on | Online search (already blocked by flag) | `BookScanner.js:389` |

**Key rescan behaviour:** the cover is **not replaced** if `media.coverPath` already exists on disk —
it's only updated if the existing path is gone or the field is empty.

---

## Key helper: `CoverManager.saveEmbeddedCoverArt`

`server/managers/CoverManager.js:215`

- Finds the first audio file with `embeddedCoverArt` set.
- Saves to `<coverDirPath>/cover.jpg` (or `.png`).
- **Bails out without extracting if `cover.jpg` already exists.** This is a guard against overwriting a
  sidecar cover that was previously extracted — but it also means the embedded cover is silently skipped
  if any same-named file exists, even if it came from a different source.
- `coverDirPath` is either the book's folder (if `storeCoverWithItem`) or `/metadata/items/<id>/`.

---

## Implications for T2.2 and T2.3

### T2.2 — Prefer embedded cover on new scan

Currently, the sidecar-image step (Step 1) runs **before** the embedded-art extraction step (Step 2).
So a sidecar image always beats an embedded cover, even if the embedded cover is the canonical one
produced by book-processor.

**What needs to change:** reorder so embedded cover extraction happens first (or runs unconditionally
when the disable flag is on), then fall back to sidecar, then online search.

Alternatively: on new scan, if the flag is on, always prefer the embedded cover; if none, use sidecar.

### T2.3 — Sidecar `.jpg`/`.png` in the book folder

The sidecar logic already works (Step 1 above) — `imageLibraryFiles` is populated from any image file
in the book folder. The current preference for `cover.*` filename is correct.

**What needs to change:** on rescan (existing item), the sidecar is only applied when `media.coverPath`
is null. If the flag is on we may want to also pick up a *newly added* sidecar image even when a
(potentially stale) cover already exists. Needs a decision on replacement policy.

### T2.4 — Never replace embedded/sidecar cover on refresh when flag is on

The existing rescan guard (`media.coverPath` only replaced if the original is gone or field is empty)
already provides partial protection. T2.4 needs to add an explicit check: when the flag is on, do not
replace a cover that came from a local source (embedded or sidecar) even if a remote URL is available.

The cleanest implementation is a check in `searchForCover` (already blocked) and in the
`downloadCoverFromUrlNew` call path — but since `searchForCover` is already gated, T2.4 mainly
means documenting and testing the existing behaviour.
