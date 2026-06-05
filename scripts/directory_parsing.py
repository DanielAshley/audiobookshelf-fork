#!/usr/bin/env python3
"""
Audiobook Directory Parser
Scans a root directory with the structure:
  root/
    Author Name/
      Series Name/                OR   Standalone Title/
        2023 - Book Title [Series 3]/
          audiobook.m4b

Outputs a JSON list of dictionaries with parsed metadata.
"""

import os
import re
import json
import argparse
from pathlib import Path
from typing import Tuple, Optional, List, Dict


def parse_book_dir_name(book_name: str) -> Tuple[Optional[str], Optional[str], Optional[str], Optional[str]]:
    """
    Parse directory name in format: "YEAR - TITLE [SERIES SERIES_NUMBER]"
    Returns: (year, title, series, series_number) or (None, None, None, None) if invalid
    """
    book_name = book_name.strip()
    if not book_name:
        return None, None, None, None

    # More forgiving regex for year - title [optional bracket]
    match = re.match(r'^(\d{4})\s*-\s*(.+?)(?:\s*\[(.*?)\])?$', book_name)
    if not match:
        return None, None, None, None

    year = match.group(1)
    title = match.group(2).strip()
    bracket_part = match.group(3)

    series = None
    series_number = None

    if bracket_part:
        bracket = bracket_part.strip()
        # Look for trailing number (series number)
        num_match = re.search(r'(\d+)$', bracket)
        if num_match:
            series_number = num_match.group(1)
            series = bracket[:num_match.start()].strip()
            if not series:  # e.g. "[3]" → no series name
                series = None
        else:
            # No trailing number → whole bracket is series name
            series = bracket

    return year, title, series, series_number


def is_valid_book_directory(book_dir: str) -> bool:
    """Basic validation: must start with a 4-digit year"""
    if not book_dir or len(book_dir.strip()) < 5:
        return False
    if not re.match(r'^\d{4}', book_dir.strip()):
        return False
    return True


def find_audiobooks(root_dir: str) -> List[Dict]:
    """
    Find all audiobook files (.m4b or .m4a) with expected directory structure.
    Returns list of dictionaries with metadata.
    """
    audiobooks = []
    root_path = Path(root_dir).resolve()

    if not root_path.exists():
        print(f"Error: Directory does not exist: {root_dir}")
        return audiobooks

    if not root_path.is_dir():
        print(f"Error: Path is not a directory: {root_dir}")
        return audiobooks

    for dirpath, dirnames, filenames in os.walk(root_path):
        current_path = Path(dirpath)
        rel_path = current_path.relative_to(root_path)

        # Skip root itself
        if rel_path == Path('.'):
            continue

        parts = list(rel_path.parts)
        if len(parts) not in (2, 3):
            continue  # Only process author → (series/title) → book folder

        author = parts[0].strip()
        if not author:
            continue

        book_dir_name = parts[-1].strip()
        if not is_valid_book_directory(book_dir_name):
            continue

        # Parse the innermost directory name
        year, title, series, series_number = parse_book_dir_name(book_dir_name)
        if year is None:
            continue

        # Look for audiobook file in this directory
        for filename in filenames:
            if filename.lower().endswith(('.m4b', '.m4a')):
                full_path = str(current_path / filename)

                audiobook = {
                    'full_filename_with_path': full_path,
                    'author': author,
                    'title': title,
                    'year': year,
                    'series': series,
                    'series_number': series_number,
                }

                audiobooks.append(audiobook)
                break  # Assume only one audiobook per book folder

    return audiobooks


def main():
    parser = argparse.ArgumentParser(
        description="Parse audiobook directory structure and extract metadata."
    )
    parser.add_argument(
        "root_dir",
        type=str,
        help="Path to the root directory containing author folders"
    )
    parser.add_argument(
        "-o", "--output",
        type=str,
        default=None,
        help="Optional: Save results to a JSON file (default: print to console)"
    )

    args = parser.parse_args()

    print(f"Scanning directory: {args.root_dir}\n")

    audiobooks_list = find_audiobooks(args.root_dir)

    if not audiobooks_list:
        print("No valid audiobooks found.")
    else:
        print(f"Found {len(audiobooks_list)} audiobook(s):\n")
        output_data = json.dumps(audiobooks_list, indent=2, ensure_ascii=False)

        if args.output:
            try:
                with open(args.output, "w", encoding="utf-8") as f:
                    f.write(output_data)
                print(f"Results saved to: {args.output}")
            except Exception as e:
                print(f"Error saving to file: {e}")
                print("\nResults:\n")
                print(output_data)
        else:
            print(output_data)


if __name__ == "__main__":
    main()