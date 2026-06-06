# Metadata overwrite audit — `AbsMetadataFileScanner` (T1.4)

Research-only audit of which book fields `AbsMetadataFileScanner` can overwrite during a library scan,
and the exact code path. Input for **T1.5** (don't overwrite curated fields when the flag is on).

## Where it sits in the scan

`AbsMetadataFileScanner.scanBookMetadataFile()` is invoked as the **`absMetadata`** metadata source via
`BookScanner.BookMetadataSourceHandler.absMetadata()` (`server/scanner/BookScanner.js:804`).

Sources are applied in `getBookMetadataFromScanData()` (`server/scanner/BookScanner.js:651`) in the order of
`librarySettings.metadataPrecedence`, defaulting to (`server/models/Library.js:84`):

```
['folderStructure', 'audioMetatags', 'nfoFile', 'txtFiles', 'opfFile', 'absMetadata']
```

Each source **mutates the same `bookMetadata` object**, so a later source overrides an earlier one.
`absMetadata` (metadata.json) is **last → highest precedence**: it wins over folder names, embedded audio
tags, .nfo, desc/reader .txt, and .opf.

## What the file reads

`scanBookMetadataFile()` (`server/scanner/AbsMetadataFileScanner.js:18`) loads a `metadata.json` from, in order:
1. the library item folder (`libraryItemData.metadataJsonLibraryFile`), else
2. `/metadata/items/<existingLibraryItemId>/metadata.json`.

It parses via `abmetadataGenerator.parseJson()` and then:

```js
for (const key in abMetadata) {
  if (abMetadata[key] === undefined || abMetadata[key] === null) continue
  if (key === 'authors' && !abMetadata.authors?.length) continue
  if (key === 'genres'  && !abMetadata.genres?.length)  continue
  if (key === 'tags'    && !abMetadata.tags?.length)    continue
  if (key === 'chapters'&& !abMetadata.chapters?.length)continue
  bookMetadata[key] = abMetadata[key]   // <-- overwrite
}
```

So it overwrites **any key present and non-null** in metadata.json. Empty arrays are skipped only for
`authors`, `genres`, `tags`, `chapters` (an empty string/`0`/`false` for a scalar field still overwrites).

## Fields it can overwrite

Everything `parseJson` emits (`server/utils/generators/abmetadataGenerator.js`) — i.e. the full book metadata set:

| Field | Type | Empty-skip guard? |
|---|---|---|
| `title` | string | no |
| `subtitle` | string | no |
| `description` | string | no |
| `publisher` | string | no |
| `publishedYear` | string | no |
| `isbn` | string | no |
| `asin` | string | no |
| `language` | string | no |
| `explicit` | bool | no |
| `abridged` | bool | no |
| `authors` | array | yes (empty skipped) |
| `narrators` | array | no |
| `series` | array | yes (empty skipped) |
| `genres` | array | yes (empty skipped) |
| `tags` | array | yes (empty skipped) |
| `chapters` | array | yes (empty skipped) |

> Note: `coverPath` is **not** set by `absMetadata`; it's resolved separately from `imageLibraryFiles`
> (`cover.*`) / embedded art (`server/scanner/BookScanner.js:685`). Covered by Epic 2, not here.

## How the overwrite reaches the DB

The resulting `bookMetadata` is applied to the existing `media` record in the rescan update loop
(`server/scanner/BookScanner.js:218-336`): each field is compared and, if different, written to `media.*`
(e.g. `media.tags`, `media.narrators`, `media.genres`, `media.series`, scalar `media[key]`).

**Consequence:** on every rescan, values in metadata.json (and higher-precedence sources) replace the current
DB values — **including any edits made in the ABS UI**. This is the overwrite risk T1.5 must address.

## Implications for T1.5 (don't overwrite curated fields when flag on)

- This is a **local/file** source (not online fetching), so it's distinct from the Quick Match / Match All
  online paths already gated by the flag. It is also the channel by which book-processor's embedded/sidecar
  metadata legitimately enters ABS.
- The risk is specifically **clobbering already-populated `media` fields on rescan**. Options for T1.5:
  - When `isBuiltinMetadataUpdaterDisabled()` and a field on the existing `media` is already populated, skip
    the overwrite (only fill blanks) — preserves curated/UI edits while still ingesting new books.
  - Decide per-field vs. global; arrays (authors/series/tags) need set-merge vs. replace consideration.
- Open question for T1.5: should the guard live in `AbsMetadataFileScanner` (source level) or in the
  `media` update loop in `BookScanner.js` (apply level)? The apply level (`:218-336`) is where DB writes
  actually happen and would cover **all** sources, not just metadata.json — likely the better choke point.
