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

### `metadata.json` keys (observed from `scripts/updated_audiobook_metadata.json`)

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
