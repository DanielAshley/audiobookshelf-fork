# Helper scripts

One-off / maintenance scripts for working with an Audiobookshelf library and the
embedded tags of the underlying `.m4b` files. They are **not** part of the server
runtime — run them manually from a host with Python 3.

## Install

```bash
pip install -r scripts/requirements.txt
```

`directory_parsing.py` uses only the standard library and needs no install.

## Configuration

The API scripts talk to the server over its HTTP API and expect two values near
the top of each file:

- `BASE_URL` — e.g. `http://localhost:13378/api` (change for a remote server)
- `API_KEY` — an Audiobookshelf API token (Settings → Users → API token)

> ⚠️ These scripts currently have a `BASE_URL`/`API_KEY` hardcoded at the top.
> Replace them with your own before running, and **do not commit a real token** —
> prefer pulling it from an environment variable for anything beyond a quick local
> run.

## Scripts

### API scripts (need `requests` + a configured `BASE_URL`/`API_KEY`)

| Script | What it does |
| --- | --- |
| `view_book_items.py` | List libraries and preview library items (sanity-check connectivity and inspect item JSON shape). |
| `bulk_meta_change.py` | Add a single tag (e.g. `metadata-updated-YYYY-MM`) to every item in the first library. |
| `bulk_meta_change2.py` | Variant of the bulk tagger over all items in a library. |
| `audiobook_meta_scraper.py` | Enrich metadata: call the server `/match` endpoint, re-read the matched result, then fall back to embedded file tags (and a direct Audible lookup) to fill gaps such as narrator. |

### File-tag scripts (need `mutagen`, operate directly on `.m4b`/`.m4a` files)

| Script | What it does |
| --- | --- |
| `mutagen_viewer.py` | Print all embedded metadata tags of an M4A/M4B file (binary blobs shown as `---BLOB---`). Usage: `python3 mutagen_viewer.py /path/to/book.m4b`. |
| `add_test_to_tags.py` | Append the word `TEST` to selected tags (title, author, series, series-part, year, ASIN) — handy for verifying which fields a tool reads/writes. Usage: `python3 add_test_to_tags.py /path/to/book.m4b`. |

### Standard-library scripts (no dependencies)

| Script | What it does |
| --- | --- |
| `directory_parsing.py` | Scan an `Author/Series/YEAR - Title [Series N]/` directory tree and emit parsed metadata as JSON. |
