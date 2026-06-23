# book-processor field inventory (T3.1)

Documents every metadata field and tag written by the book-processor pipeline
(`/mnt/hdd1/git/book-processor`). Input for **T3.2** (map to ABS fields) and **T3.3** (gap storage).

---

## Embedded MP4/M4B tags written by `apply_tags()`

Source: `audiobook_pipeline/metadata_apply.py:141`

| Field key | MP4 tag atom | Tag type | Example value |
|---|---|---|---|
| `title` | `©nam` | Standard | `"The Name of the Wind"` |
| `author` | `©ART` | Standard | `"Patrick Rothfuss"` |
| `series` | `soal` | Standard (sort-album) | `"The Kingkiller Chronicle"` |
| `series_num` | `----:com.apple.iTunes:SERIES-PART` | Freeform | `"1"` |
| `year` | `©day` | Standard | `"2007"` |
| `publisher` | `©pub` or `----:com.apple.iTunes:PUBLISHER` | Standard / Freeform | `"DAW Books"` |
| `description` | `desc` | Standard | Long synopsis text |
| `narrator` | `----:com.apple.iTunes:NARRATOR` | Freeform | `"Nick Podehl"` |
| `asin` | `----:com.apple.iTunes:ASIN` | Freeform | `"B002V0QD34"` |
| `isbn` | `----:com.apple.iTunes:ISBN` | Freeform | `"9780756404079"` |
| `language` | `----:com.apple.iTunes:LANGUAGE` | Freeform | `"English"` |
| `covr` | `covr` | Cover art | JPEG or PNG binary blob |

> Note: `publisher` tag is written as `©pub` if that atom already exists in the file, otherwise
> falls back to `----:com.apple.iTunes:PUBLISHER` (freeform). ABS reads `©pub` natively; it may
> not read the freeform variant — see T3.4.

---

## Additional fields read back by `metadata_extract.py`

Source: `audiobook_pipeline/metadata_extract.py:124` (`_mutagen_tags`)

These are tags the pipeline can also *read* from existing files (some are not written by `apply_tags`
but may be present from other sources):

| Tag atom | Mapped key | Written by apply_tags? |
|---|---|---|
| `©nam` | `title` | ✅ |
| `©ART` | `artist` | ✅ (as `author`) |
| `©alb` | `album` | ❌ |
| `aART` | `albumartist` | ❌ |
| `©wrt` | `composer` | ❌ |
| `©day` | `date` | ✅ (as `year`) |
| `desc` | `description` | ✅ |
| `©cmt` | `comment` | ❌ |
| `cprt` | `copyright` | ❌ |
| `soal` | `sortalbum` (series) | ✅ |
| `----:*:NARRATOR` | `narrator` | ✅ |
| `----:*:ASIN` | `asin` | ✅ |
| `----:*:ISBN` | `isbn` | ✅ |
| `----:*:LANGUAGE` | `language` | ✅ |
| `----:*:SERIES-PART` | `series-part` | ✅ |
| `----:*:PUBLISHER` | `publisher` | ✅ (fallback) |

---

## Sidecar / folder files written per book

Source: `audiobook_pipeline/metadata_apply.py:174,262`

| File | Content | Written by |
|---|---|---|
| `metadata.txt` | Human-readable summary of all fields | `write_metadata_txt()` |
| `metadata.json` | Machine-readable JSON (see keys below) | Updated in `finalize()` |
| `<Title> (<Year>) [<Series> <Num>] - cover.jpg` | JPEG cover image | `_convert_to_jpg()` + rename |

### `metadata.json` keys (observed from the output of `scripts/audiobook_meta_scraper.py`)

| Key | Type | Notes |
|---|---|---|
| `title` | string | |
| `author` | string | Single string, comma-separated if multiple |
| `series` | string | Series name |
| `series_number` | string | Book number within series (also stored as `series_num` in pipeline internals) |
| `year` | string | Publication year |
| `publisher` | string | |
| `description` | string | |
| `narrator` | string | |
| `asin` | string | Audible Standard Identification Number |
| `isbn` | string | |
| `language` | string | |
| `genres` | array of strings | |
| `cover` | string | URL or relative path to cover image |
| `cover_url` | string | Source URL the cover was downloaded from |
| `source` | string | Which lookup source won (`audnexus`, `google_books`, `openlibrary`, `ai`) |
| `confidence` | float | 0–1 match confidence score |
| `match_status` | string | Pipeline status flag |
| `audiobookshelf_id` | string | ABS library item ID (written back after ABS import) |
| `path` | string | Final file path |
| `change_log` | array | Audit trail of pipeline changes |
| `publishedYear` | string | Duplicate of `year` written in ABS-compatible key name |

---

## Internal-only pipeline fields (not embedded or in metadata.json)

These exist in the pipeline's internal `merged` dict and DB but are not surfaced to ABS:

| Field | Purpose |
|---|---|
| `cover_url` | Source URL for the cover download |
| `confidence` | Match confidence score (0–1) |
| `source` | Winning metadata source name |
| `history` | JSON audit log of all pipeline events |

---

## File/folder naming convention

Source: `audiobook_pipeline/metadata_apply.py:29` (`build_names`)

```
<Author>/[<Series>/]<Year> - <Title> [<Series> <Num>]/
    <Title> (<Year>) [<Series> <Num>].m4b
    <Title> (<Year>) [<Series> <Num>] - cover.jpg
    metadata.txt
    metadata.json
```

ABS uses folder structure as fallback metadata source — the path encodes `author`, `title`,
`year`, `series`, and `series_num` in a form ABS can parse via `folderStructure` metadata source.

---

## T3.2 — Mapping to ABS Book model fields

ABS Book model columns: `server/models/Book.js:144`
ABS tag ingestion pipeline: `prober.js` → `AudioMetaTags.js` → `AudioFileScanner.setBookMetadataFromAudioMetaTags()`

### Full field mapping

| book-processor field | MP4 tag written | ABS prober key | ABS metaTag | ABS Book field | Status |
|---|---|---|---|---|---|
| `title` | `©nam` | `file_tag_album` / `file_tag_title` | `tagAlbum` / `tagTitle` | `title` | ✅ Ingested |
| `author` | `©ART` | `file_tag_artist` | `tagArtist` | `authors[]` | ✅ Ingested |
| `series` | `soal` | `file_tag_series` (reads `series`, `show`, `mvnm`) | `tagSeries` | `series[]` | ✅ Ingested |
| `series_num` | `----:com.apple.iTunes:SERIES-PART` | `file_tag_seriespart` (reads `series-part`, `episode_id`, `mvin`, `part`) | `tagSeriesPart` | `series[].sequence` | ✅ Ingested |
| `year` | `©day` | `file_tag_date` | `tagDate` | `publishedYear` | ✅ Ingested |
| `publisher` | `©pub` / `----:com.apple.iTunes:PUBLISHER` | `file_tag_publisher` (reads `publisher`, `tpub`) | `tagPublisher` | `publisher` | ⚠️ Partial — `©pub` ingested; freeform PUBLISHER fallback **not** in prober (see gap 1) |
| `description` | `desc` | `file_tag_description` (reads `description`, `desc`) | `tagDescription` | `description` | ✅ Ingested |
| `isbn` | `----:com.apple.iTunes:ISBN` | `file_tag_isbn` (reads `isbn`) | `tagIsbn` | `isbn` | ✅ Ingested (ffprobe flattens freeform key to `isbn`) |
| `asin` | `----:com.apple.iTunes:ASIN` | `file_tag_asin` (reads `asin`, `audible_asin`) | `tagASIN` | `asin` | ✅ Ingested (ffprobe flattens freeform key to `asin`) |
| `language` | `----:com.apple.iTunes:LANGUAGE` | `file_tag_language` (reads `language`, `lang`) | `tagLanguage` | `language` | ✅ Ingested (ffprobe flattens freeform key to `language`) |
| `narrator` | `----:com.apple.iTunes:NARRATOR` | **not in prober.js** | **none** | `narrators[]` | ❌ **GAP 1 — narrator not ingested** (see below) |
| `covr` | `covr` | Handled by `CoverManager.saveEmbeddedCoverArt` | n/a | `coverPath` | ✅ Ingested (Epic 2) |

### metadata.json fields → ABS

`metadata.json` is read by `AbsMetadataFileScanner.scanBookMetadataFile()` when placed
in the book folder or `/metadata/items/<id>/`. The JSON keys map to `bookMetadata` directly.

| metadata.json key | ABS Book field | Status |
|---|---|---|
| `title` | `title` | ✅ |
| `author` → written as `authors: [author]` | `authors[]` | ✅ |
| `series` | `series[].name` | ✅ |
| `series_number` / `series_num` | `series[].sequence` | ⚠️ Key mismatch — ABS expects `series` as array of `{name, sequence}` objects; see `abmetadataGenerator.parseJson` |
| `publishedYear` / `year` | `publishedYear` | ✅ (both keys written; ABS uses `publishedYear`) |
| `publisher` | `publisher` | ✅ |
| `description` | `description` | ✅ |
| `narrator` | `narrators[]` | ⚠️ ABS parses via `abmetadataGenerator` — needs verification in T3.4 |
| `asin` | `asin` | ✅ |
| `isbn` | `isbn` | ✅ |
| `language` | `language` | ✅ |
| `genres` | `genres[]` | ✅ |
| `audiobookshelf_id` | n/a (external reference) | ℹ️ Not an ABS field; used by book-processor to track the ABS item |
| `confidence` / `source` / `match_status` / `path` | none | ℹ️ Pipeline-internal; no ABS slot |

---

## Gap list (input for T3.3)

### Gap 1 — Narrator freeform tag not probed ❌ (highest priority)

book-processor writes narrator to `----:com.apple.iTunes:NARRATOR`.
ffprobe flattens this to the key `narrator` in the format tags — but `prober.js` has
**no `file_tag_narrator`** entry and `AudioMetaTags.js` has no `tagNarrator`.

ABS reads narrators from `tagComposer` (`©wrt` / `composer`) instead. Since book-processor
does **not** write `©wrt`, narrators from book-processor books will be **blank** on scan.

**Fix for T3.4/T3.5:** add `file_tag_narrator: tryGrabTags(format, 'narrator')` to `prober.js`
and `this.tagNarrator = payload.file_tag_narrator || null` to `AudioMetaTags.js`, then add
`{ tag: 'tagNarrator', key: 'narrators' }` to the `MetadataMapArray` in `AudioFileScanner.js`
(alongside or replacing the `tagComposer` mapping).

### Gap 2 — Publisher freeform fallback ⚠️ (low priority)

When `©pub` atom is absent, book-processor falls back to `----:com.apple.iTunes:PUBLISHER`.
ffprobe flattens this to `publisher` — and `prober.js` already reads `publisher` via
`tryGrabTags(format, 'publisher', 'tpub', 'tpb')` — so this **is** actually ingested.
Marking as resolved: no action needed.

### Gap 3 — series_number key in metadata.json ⚠️ (low priority)

book-processor writes both `series_number` and `series_num` to metadata.json but ABS
`abmetadataGenerator.parseJson` expects series as `[{name, sequence}]` objects.
The `series` key is parsed via `parseSeriesString` which handles `"Name #N"` format.
Needs verification in T3.4 that book-processor's separate `series`/`series_number` keys
are merged into the right shape.

### Gap 4 — Pipeline-internal fields (no ABS slot, informational)

`confidence`, `source`, `match_status`, `audiobookshelf_id`, `cover_url` have no ABS
Book model column. These don't need to be displayed in ABS — they're pipeline bookkeeping.
If `audiobookshelf_id` is needed for round-tripping, it can be stored as a custom metadata field.

---

## T3.3 — Storage decision for gap fields

**Decision: no new columns or custom metadata fields needed.**

### Rationale

Every book-processor field maps to a **native ABS Book model column** (see T3.2 mapping table).
There are no fields that require a new DB column or the custom-metadata-provider mechanism.

| Gap | Decision | Rationale |
|---|---|---|
| **Gap 1 — narrator** | Fix ingestion in `prober.js` / `AudioMetaTags.js` / `AudioFileScanner.js` (T3.5) | `narrators` is already a native `Book` column (JSON array). The data exists in the file; it just isn't being read. No storage change needed — only the probe-to-field pipeline needs patching. |
| **Gap 2 — publisher freeform** | Resolved in T3.2 — already ingested | `prober.js` reads `publisher` key from ffprobe output, which covers the freeform fallback. |
| **Gap 3 — series_number in metadata.json** | Verify in T3.4 | `series` is a native relation. Need to confirm `abmetadataGenerator.parseJson` handles the separate `series`/`series_number` keys correctly. No new column either way. |
| **Gap 4 — pipeline-internal fields** (`confidence`, `source`, `audiobookshelf_id`, etc.) | Do not store in ABS | These are book-processor bookkeeping fields. They live in `metadata.json` alongside the book and are not useful to surface in the ABS UI. |

### What T3.5 actually changes

- `server/utils/prober.js` — add `file_tag_narrator: tryGrabTags(format, 'narrator')`
- `server/objects/metadata/AudioMetaTags.js` — add `tagNarrator` property
- `server/scanner/AudioFileScanner.js` — add `{ tag: 'tagNarrator', key: 'narrators' }` to `MetadataMapArray` (alongside `tagComposer` so books using ©wrt still work)

---

## T3.4 — Scanner ingestion verification

Full trace of both ingestion paths for each book-processor field.

### Path A: Audio meta tags (embedded in .m4b)

Pipeline: `ffprobe` → `prober.js` `file_tag_*` → `AudioMetaTags.js` `tag*` → `AudioFileScanner.setBookMetadataFromAudioMetaTags()` → `bookMetadata`

| book-processor field | MP4 atom | prober key | AudioMetaTags prop | ABS MetadataMapArray tag | Result |
|---|---|---|---|---|---|
| `title` | `©nam` | `file_tag_album` | `tagAlbum` | `tagAlbum` (altTag: `tagTitle`) | ✅ Ingested |
| `author` | `©ART` | `file_tag_artist` | `tagArtist` | `tagArtist` (altTag: `tagAlbumArtist`) | ✅ Ingested |
| `series` | `soal` | `file_tag_series` | `tagSeries` | `tagSeries` (altTag: `tagGrouping`) | ✅ Ingested |
| `series_num` | `----:…:SERIES-PART` | `file_tag_seriespart` | `tagSeriesPart` | (read alongside `tagSeries` in series branch) | ✅ Ingested |
| `year` | `©day` | `file_tag_date` | `tagDate` | `tagDate` → `publishedYear` | ✅ Ingested |
| `publisher` | `©pub` / freeform | `file_tag_publisher` | `tagPublisher` | `tagPublisher` | ✅ Ingested |
| `description` | `desc` | `file_tag_description` | `tagDescription` | `tagDescription` (altTag: `tagComment`) | ✅ Ingested |
| `asin` | `----:…:ASIN` | `file_tag_asin` | `tagASIN` | `tagASIN` | ✅ Ingested |
| `isbn` | `----:…:ISBN` | `file_tag_isbn` | `tagIsbn` | `tagIsbn` | ✅ Ingested |
| `language` | `----:…:LANGUAGE` | `file_tag_language` | `tagLanguage` | `tagLanguage` | ✅ Ingested |
| `narrator` | `----:…:NARRATOR` | ❌ **not in prober.js** | ❌ **no tagNarrator** | `tagComposer` (©wrt, which BP doesn't write) | ❌ **NOT ingested** |
| `covr` | `covr` | n/a (ffprobe flag) | `embeddedCoverArt` | `CoverManager.saveEmbeddedCoverArt` | ✅ Ingested (Epic 2) |

**Confirmed gap: narrator only.** `file_tag_narrator: tryGrabTags(format, 'narrator')` is absent from `prober.js`.

### Path B: metadata.json sidecar (absMetadata source)

Pipeline: `AbsMetadataFileScanner.scanBookMetadataFile()` → `abmetadataGenerator.parseJson()` → `bookMetadata[key] = abMetadata[key]`

`parseJson` passes the raw JSON through with minimal transformation:
- `series` array: each element passed through `parseSeriesString.parse()` which expects `"Name #N"` format
- `narrators` array: deduped and returned as-is ✅
- `authors` array: deduped ✅
- All other scalar keys: passed through unchanged

| metadata.json key | book-processor writes | ABS reads it as | Result |
|---|---|---|---|
| `title` | string | `bookMetadata.title` | ✅ |
| `authors` | array `[author]` | `bookMetadata.authors` | ✅ |
| `series` | **plain string** (e.g. `"The Kingkiller Chronicle"`) | parsed by `parseSeriesString.parse()` expecting `"Name #N"` | ⚠️ Series name only — no sequence number (see below) |
| `series_num` | **separate key** (e.g. `"1"`) | ❌ **not read** — `abmetadataGenerator` has no handling for `series_num` | ❌ **GAP 3 confirmed** |
| `publishedYear` | string | `bookMetadata.publishedYear` | ✅ |
| `year` | string (duplicate) | `bookMetadata.year` (set but Book model uses `publishedYear`) | ⚠️ Harmless — `publishedYear` wins via precedence |
| `publisher` | string | `bookMetadata.publisher` | ✅ |
| `description` | string | `bookMetadata.description` | ✅ |
| `narrator` | string | ❌ **not read** — `abmetadataGenerator` only handles `narrators` (array), not `narrator` (string) | ❌ **GAP 3b** |
| `narrators` | not written by BP | `bookMetadata.narrators` | n/a |
| `asin` | string | `bookMetadata.asin` | ✅ |
| `isbn` | string | `bookMetadata.isbn` | ✅ |
| `language` | string | `bookMetadata.language` | ✅ |
| `genres` | array | `bookMetadata.genres` | ✅ |

### Confirmed gaps requiring T3.5 fixes

| Gap | Affected path | Fix |
|---|---|---|
| **Gap 1 — narrator tag** | Path A (embedded tag) | Add `file_tag_narrator` to `prober.js`; add `tagNarrator` to `AudioMetaTags.js`; add `{ tag: 'tagNarrator', key: 'narrators' }` entry before `tagComposer` in `AudioFileScanner.js` MetadataMapArray |
| **Gap 3a — series_num in metadata.json** | Path B (sidecar JSON) | In `abmetadataGenerator.parseJson`, when `series` is a plain string AND `series_num` exists as a separate key, combine them into `[{ name: series, sequence: series_num }]` before passing to `parseSeriesString` |
| **Gap 3b — narrator string in metadata.json** | Path B (sidecar JSON) | In `abmetadataGenerator.parseJson`, if `narrator` (string) is present and `narrators` (array) is absent, convert: `narrators = [narrator]` |
