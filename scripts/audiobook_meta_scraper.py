#!/usr/bin/env python3
"""
Audiobookshelf Metadata Enrichment Script - Returns Updated Metadata
Uses correct /match endpoint + GET to retrieve final metadata after matching
Then reads embedded metadata from the actual audiobook file to fill remaining gaps
Prioritizes embedded file tags for narrator (most reliable source)
If narrator still null, searches Audible API directly
"""

import requests
import time
import json
from pathlib import Path
import re
from typing import Tuple, Optional, Dict, List

# ──────────────────────────────────────────────────────────────────────────────
# CONFIG
# ──────────────────────────────────────────────────────────────────────────────
BASE_URL = "http://192.168.0.126:13378/api"  # ← Change if remote
API_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJrZXlJZCI6ImM1NTgxMTAzLTkxZTUtNGIwNC05OTI3LWYyZTkyYmQ5ZGUyYyIsIm5hbWUiOiJNZXRhZGF0YS1zY3JpcHQiLCJ0eXBlIjoiYXBpIiwiaWF0IjoxNzY4OTcwNjM4fQ.s1--TDBS3bB1mRj26se1rEMXMrHgjYVg3Fb4W8vtrDQ"

headers = {
    "Authorization": f"Bearer {API_KEY}",
    "Content-Type": "application/json"
}

# Preferred provider order
PREFERRED_PROVIDERS = ["audible", "google"]

# ──────────────────────────────────────────────────────────────────────────────
# Parsing functions (unchanged)
# ──────────────────────────────────────────────────────────────────────────────

def parse_book_dir_name(book_name: str) -> Tuple[Optional[str], Optional[str], Optional[str], Optional[str]]:
    book_name = book_name.strip()
    if not book_name:
        return None, None, None, None

    year = None
    title = book_name
    series = None
    series_number = None

    match_with_year = re.match(r'^(\d{4})\s*-\s*(.+?)(?:\s*\[(.*?)\])?$', book_name)
    if match_with_year:
        year = match_with_year.group(1)
        title = match_with_year.group(2).strip()
        bracket_part = match_with_year.group(3)
    else:
        match_no_year = re.match(r'^(.*?)(?:\s*\[(.*?)\])?$', book_name)
        if match_no_year:
            title = match_no_year.group(1).strip()
            bracket_part = match_no_year.group(2)
        else:
            title = book_name

    if bracket_part:
        bracket = bracket_part.strip()
        num_pattern = r'(\d+(?:\.\d+)?(?:\s*-\s*\d+(?:\.\d+)?)?)$'
        num_match = re.search(num_pattern, bracket)
        if num_match:
            series_number = num_match.group(1).strip()
            series_part = bracket[:num_match.start()].rstrip(' -').strip()
            series = series_part if series_part else None
        else:
            series = bracket

    return year, title, series, series_number


def parse_metadata_from_path(book_path: str, root_dir: str, item_id: str) -> Optional[Dict]:
    book_path_obj = Path(book_path)
    root_path = Path(root_dir)

    try:
        rel_path = book_path_obj.relative_to(root_path)
    except ValueError:
        return None

    parts = list(rel_path.parts)
    if len(parts) not in (2, 3):
        return None

    author = parts[0].strip()
    if not author:
        return None

    book_dir_name = parts[-1].strip()
    if not book_dir_name:
        return None

    year, title, series, series_number = parse_book_dir_name(book_dir_name)
    if title is None:
        return None

    return {
        'audiobookshelf_id': item_id,
        'path': book_path,
        'author': author,
        'title': title,
        'year': year,
        'series': series,
        'series_number': series_number,
        'asin': None,
        'isbn': None
    }

def normalize_title(title: str) -> str:
    title = title.strip().lower()
    title = re.sub(r'\s*\(.*unabridged.*\)$', '', title)
    title = re.sub(r'\s*\(.*complete.*\)$', '', title)
    title = re.sub(r'\s*\[.*audible.*\]$', '', title)
    title = re.sub(r'\s*narrated by.*$', '', title)
    title = re.sub(r'[^\w\s:-]', ' ', title)
    title = re.sub(r'\s+', ' ', title)
    return title.strip()

# ──────────────────────────────────────────────────────────────────────────────
# Main logic
# ──────────────────────────────────────────────────────────────────────────────

def main():
    # Get libraries
    resp = requests.get(f"{BASE_URL}/libraries", headers=headers)
    if not resp.ok:
        print("Failed to get libraries:", resp.text)
        return
    libraries = resp.json().get("libraries", [])
    if not libraries:
        print("No libraries found.")
        return

    library = libraries[0]  # ← change if you have multiple
    library_id = library["id"]
    print(f"Using library: {library.get('name', 'Unknown')} (ID: {library_id})")

    folders = library.get("folders", [])
    root_dir = folders[0].get("fullPath") if folders else None
    if not root_dir:
        print("No root folder found.")
        return

    # Get all items
    items_resp = requests.get(f"{BASE_URL}/libraries/{library_id}/items?limit=10000", headers=headers)
    if not items_resp.ok:
        print("Failed to get items:", items_resp.text)
        return

    items = items_resp.json().get("results", [])
    print(f"Found {len(items)} items")

    updated_metadata = []  # Will store final metadata after all merges

    for item in items:
        book_path = item.get("path")
        item_id = item.get("id")
        if not book_path or not item_id:
            continue

        parsed = parse_metadata_from_path(book_path, root_dir, item_id)
        if not parsed:
            continue

        media = item.get("media", {})
        metadata = media.get("metadata", {})

        has_asin = bool(metadata.get("asin"))
        has_isbn = bool(metadata.get("isbn"))

        # Choose provider
        provider = "audible"
        if has_isbn and not has_asin:
            provider = "google"
        elif has_asin:
            provider = "audible"

        print(f"\nProcessing '{parsed['title']}' by {parsed['author']} (ID: {item_id})")
        print(f"  → Using provider: {provider}")

        # Quick match with correct endpoint + force
        payload = {
            "provider": provider,
            "force": True  # ← This will re-match even if already has metadata
        }

        match_resp = requests.post(
            f"{BASE_URL}/items/{item_id}/match",
            headers=headers,
            json=payload
        )

        if match_resp.ok:
            print("  → Quick match successful")
            time.sleep(2)  # Give server time to process

            # Fetch the updated item from Audiobookshelf
            get_resp = requests.get(f"{BASE_URL}/items/{item_id}", headers=headers)
            if get_resp.ok:
                updated_item = get_resp.json()
                media_metadata = updated_item.get("media", {}).get("metadata", {})

                # Helper to get value or None
                def get_or_none(value):
                    if value in (None, "", [], {}, "None"):
                        return None
                    return value

                # Merge: prefer match value if truthy, otherwise keep parsed
                merged_title      = get_or_none(media_metadata.get("title")) or parsed['title']
                merged_author     = get_or_none(media_metadata.get("authorName")) or parsed['author']
                merged_series     = get_or_none(media_metadata.get("seriesName")) or parsed['series']
                merged_series_num = get_or_none(media_metadata.get("seriesSequence")) or parsed['series_number']
                merged_year       = get_or_none(media_metadata.get("publishedYear")) or parsed['year']
                merged_asin       = get_or_none(media_metadata.get("asin")) or parsed['asin']
                merged_isbn       = get_or_none(media_metadata.get("isbn")) or parsed['isbn']

                final_meta = {
                    "audiobookshelf_id": item_id,
                    "path": book_path,
                    "title": merged_title,
                    "author": merged_author,
                    "series": merged_series,
                    "series_number": merged_series_num,
                    "year": merged_year,
                    "asin": merged_asin,
                    "isbn": merged_isbn,
                    "description": media_metadata.get("description"),
                    "narrator": media_metadata.get("narratorName"),
                    "publisher": media_metadata.get("publisher"),
                    "genres": media_metadata.get("genres", []),
                    "language": media_metadata.get("language"),
                    "cover": updated_item.get("media", {}).get("coverPath"),
                    "match_status": "success"
                }

                # ───────────────────────────────────────────────────────────────
                # STEP 3: Read embedded metadata from the actual audiobook file
                # ───────────────────────────────────────────────────────────────
                embedded = {
                    'title': None,
                    'author': None,
                    'series': None,
                    'series_number': None,
                    'year': None,
                    'asin': None,
                    'isbn': None,
                    'narrator': None,
                    'description': None,
                    'publisher': None,
                    'genres': [],
                    'language': None
                }

                file_path = book_path  # Full path to the .m4b file

                try:
                    from mutagen.mp4 import MP4

                    if file_path.lower().endswith(('.m4b', '.m4a')):
                        audio = MP4(file_path)

                        # Common iTunes/audiobook tags
                        embedded['title']       = audio.get('©nam', [None])[0]
                        embedded['author']      = audio.get('©ART', [None])[0] or audio.get('aART', [None])[0]
                        embedded['series']      = audio.get('----:com.apple.iTunes:series', [None])[0]
                        embedded['series_number'] = audio.get('----:com.apple.iTunes:series-part', [None])[0] or \
                                                    audio.get('----:com.apple.iTunes:episode-id', [None])[0]
                        embedded['year']        = audio.get('©day', [None])[0]
                        embedded['asin']        = audio.get('----:com.apple.iTunes:asin', [None])[0]
                        embedded['isbn']        = audio.get('----:com.apple.iTunes:isbn', [None])[0]
                        embedded['description'] = audio.get('desc', [None])[0] or audio.get('©cmt', [None])[0]
                        embedded['publisher']   = audio.get('©pub', [None])[0]
                        embedded['genres']      = audio.get('©gen', []) or audio.get('gnre', [])
                        embedded['language']    = audio.get('----:com.apple.iTunes:language', [None])[0]

                        # Improved narrator detection – most common sources
                        narrator_candidates = [
                            audio.get('aART', [None])[0],                               # Album Artist – MOST COMMON for Audible narrators
                            audio.get('©ART', [None])[0],                               # Artist fallback
                            audio.get('----:com.apple.iTunes:narrator', [None])[0],
                            audio.get('----:com.apple.iTunes:©nar', [None])[0],
                            audio.get('soal', [None])[0],                               # Sort Album Artist
                        ]
                        embedded['narrator'] = next((n for n in narrator_candidates if n), None)
                        if embedded['narrator']:
                            embedded['narrator'] = embedded['narrator'].strip().replace(' / ', ', ').replace('/', ', ')

                    print("  → Successfully read embedded metadata from file")

                except Exception as e:
                    print(f"  → Could not read embedded metadata: {e}")

                # ───────────────────────────────────────────────────────────────
                # STEP 4: FINAL MERGE – Fill remaining empty fields + prioritize narrator
                # ───────────────────────────────────────────────────────────────
                def fill_if_empty(current, embedded_key):
                    if current is None or current == "":
                        return embedded.get(embedded_key)
                    return current

                final_meta['title']       = fill_if_empty(final_meta['title'],       'title')
                final_meta['author']      = fill_if_empty(final_meta['author'],      'author')
                final_meta['series']      = fill_if_empty(final_meta['series'],      'series')
                final_meta['series_number'] = fill_if_empty(final_meta['series_number'], 'series_number')
                final_meta['year']        = fill_if_empty(final_meta['year'],        'year')
                final_meta['asin']        = fill_if_empty(final_meta['asin'],        'asin')
                final_meta['isbn']        = fill_if_empty(final_meta['isbn'],        'isbn')
                final_meta['description'] = fill_if_empty(final_meta['description'], 'description')
                final_meta['publisher']   = fill_if_empty(final_meta['publisher'],   'publisher')
                final_meta['language']    = fill_if_empty(final_meta['language'],    'language')

                # Always prefer embedded narrator (matches what UI shows)
                final_meta['narrator'] = embedded['narrator'] or final_meta['narrator']

                if not final_meta['genres'] and embedded['genres']:
                    final_meta['genres'] = embedded['genres']

                print("  → Final merge complete – narrator prioritized from file tags")

                # ───────────────────────────────────────────────────────────────
                # STEP 5: If narrator STILL null, search Audible API directly
                # ───────────────────────────────────────────────────────────────
                if not final_meta['narrator']:
                    # Prefer ASIN if available for much more accurate search
                    if final_meta['asin']:
                        search_query = final_meta['asin']
                        print(f"  → Narrator still null – searching Audible API using ASIN: {search_query}")
                    else:
                        search_query = f"{parsed['author']} {parsed['title']}"
                        print(f"  → Narrator still null – searching Audible API with: '{search_query}'")

                    groups = [
                        'contributors', 'product_attrs', 'media', 'product_desc',
                        'series', 'review_attrs', 'product_extended_attrs', 'product_plan_details'
                    ]
                    query_parts = [
                        f"keywords={requests.utils.quote(search_query)}",
                        "num_results=5",
                        "image_sizes=1215",
                        "products_sort_by=Relevance"
                    ]
                    for g in groups:
                        query_parts.append(f"response_groups={requests.utils.quote(g)}")

                    audible_url = "https://api.audible.com/1.0/catalog/products?" + "&".join(query_parts)

                    try:
                        audible_headers = {"User-Agent": "Mozilla/5.0"}
                        audible_resp = requests.get(audible_url, headers=audible_headers, timeout=10)
                        if audible_resp.ok:
                            data = audible_resp.json()
                            products = data.get("products", [])
                            if products:
                                # Find best match (highest title similarity + author match)
                                best_score = 0
                                best_match = None
                                for prod in products:
                                    prod_title = prod.get("title", "")
                                    prod_norm = normalize_title(prod_title)
                                    local_norm = normalize_title(parsed['title'])
                                    similarity = 0
                                    if prod_norm and local_norm:
                                        from difflib import SequenceMatcher
                                        similarity = SequenceMatcher(None, prod_norm, local_norm).ratio() * 100

                                    author_match = any(parsed['author'].lower() in author.get('name', '').lower() for author in prod.get('authors', []))

                                    score = similarity + (20 if author_match else 0)
                                    if score > best_score:
                                        best_score = score
                                        best_match = prod

                                if best_match:
                                    narrators = best_match.get("narrators", [])
                                    if narrators:
                                        narrator_names = ", ".join([n.get("name", "") for n in narrators])
                                        final_meta['narrator'] = narrator_names
                                        print(f"  → Found narrator from Audible: '{narrator_names}'")
                                    else:
                                        print("  → No narrators in best Audible match")
                                else:
                                    print("  → No best match found in Audible results")
                            else:
                                print("  → No products in Audible response")
                        else:
                            print(f"  → Audible API failed: {audible_resp.status_code} - {audible_resp.text}")
                    except Exception as e:
                        print(f"  → Error searching Audible API: {e}")

                updated_metadata.append(final_meta)
            else:
                print(f"  → Failed to fetch updated item: {get_resp.status_code} - {get_resp.text}")
        else:
            print(f"  → Quick match failed: {match_resp.status_code} - {match_resp.text}")

    # ───────────────────────────────────────────────────────────────
    # Results
    # ───────────────────────────────────────────────────────────────
    print(f"\nProcessed {len(updated_metadata)} books with final metadata.")

    # Print first few for preview
    if updated_metadata:
        print(json.dumps(updated_metadata[:3], indent=2, ensure_ascii=False))
        if len(updated_metadata) > 3:
            print(f"...and {len(updated_metadata)-3} more")

    # Save all to file
    with open("/mnt/hdd1/temp/updated_audiobook_metadata.json", "w", encoding="utf-8") as f:
        json.dump(updated_metadata, f, indent=2, ensure_ascii=False)
    print("\nSaved full updated metadata to: updated_audiobook_metadata.json")

if __name__ == "__main__":
    main()