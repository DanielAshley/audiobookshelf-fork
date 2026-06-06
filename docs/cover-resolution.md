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

## Implemented cover precedence (flag on vs flag off)

### Flag OFF (default behaviour — unchanged)

New scan:   sidecar image → embedded audio art → embedded ebook art → online search
Rescan:     only fills blank coverPath; replaces if existing file is gone

### Flag ON (DISABLE_BUILTIN_METADATA_UPDATER / server setting)

New scan:   **embedded audio art first** (T2.2, `force=true`) → sidecar → embedded ebook → no online search
Rescan:     fills blank coverPath as before; **also updates to a newly-added sidecar** `cover.*` if one
            differs from the current path (T2.3, `BookScanner.js:181`); online search remains blocked (T1.1)

**Rationale:** book-processor embeds the canonical cover into the audio file. On a new scan that takes
priority. On a rescan, the embedded cover has already been extracted to disk and `media.coverPath` points
to it — a newly-dropped `cover.jpg` alongside the book should supersede it (book-processor may have
updated the cover), so the sidecar wins on rescan.

### T2.4 — online fetch blocked

`searchForCover` is already gated by `isBuiltinMetadataUpdaterDisabled()` (T1.1/T2.2). No further
changes needed. `downloadCoverFromUrlNew` is only called from `searchForCover` during scans, so it is
also effectively blocked. T2.4 is satisfied by existing behaviour.
