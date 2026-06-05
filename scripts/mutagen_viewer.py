#!/usr/bin/env python3
"""
Display all metadata tags from an M4A/M4B audiobook file using Mutagen.
Binary data (like cover art) is shown as ---BLOB---.

Usage:
    python3 show_m4b_metadata.py /path/to/your/audiobook.m4b
"""

import sys
from mutagen.mp4 import MP4

def is_human_readable(value):
    """Quick check if a value is likely human-readable text."""
    if not isinstance(value, (str, bytes)):
        return False
    if isinstance(value, bytes):
        # Try to decode as UTF-8; if it fails, it's probably binary
        try:
            value.decode('utf-8')
            return True
        except UnicodeDecodeError:
            return False
    return True

def display_metadata(file_path):
    try:
        # Load the MP4 file
        audio = MP4(file_path)
        
        print(f"\nMetadata for: {file_path}")
        print("=" * 60)
        
        if not audio.tags:
            print("No metadata tags found in this file.")
            return
        
        # Get all tag keys and sort them for nicer output
        tag_keys = sorted(audio.tags.keys())
        
        for key in tag_keys:
            value = audio.tags[key]
            
            # Handle different types of values
            if isinstance(value, list):
                # Most MP4 tags store values in lists
                if len(value) == 0:
                    display_value = "[empty]"
                elif len(value) == 1:
                    # Single value
                    single_val = value[0]
                    if is_human_readable(single_val):
                        display_value = str(single_val)
                    else:
                        display_value = "---BLOB---"
                else:
                    # Multiple values - show each on its own line
                    display_values = []
                    for v in value:
                        if is_human_readable(v):
                            display_values.append(str(v))
                        else:
                            display_values.append("---BLOB---")
                    display_value = "\n    ".join(display_values)
                    display_value = f"[\n    {display_value}\n  ]"
            else:
                # Rare case of non-list value
                if is_human_readable(value):
                    display_value = str(value)
                else:
                    display_value = "---BLOB---"
            
            print(f"{key:20} : {display_value}")
        
        # Show basic file info
        print("\nBasic File Info:")
        print("-" * 60)
        print(f"Duration:          {audio.info.length:.2f} seconds")
        print(f"Bitrate:           {audio.info.bitrate // 1000} kbps")
        print(f"Sample rate:       {audio.info.sample_rate} Hz")
        print(f"Channels:          {audio.info.channels}")


        
        print("\n\n------------ASIN Search-------------\n\n")

        import requests

        BASE_URL = "http://localhost:13378/api"  # Change to your server IP if remote
        API_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJrZXlJZCI6ImM1NTgxMTAzLTkxZTUtNGIwNC05OTI3LWYyZTkyYmQ5ZGUyYyIsIm5hbWUiOiJNZXRhZGF0YS1zY3JpcHQiLCJ0eXBlIjoiYXBpIiwiaWF0IjoxNzY4OTcwNjM4fQ.s1--TDBS3bB1mRj26se1rEMXMrHgjYVg3Fb4W8vtrDQ"

        print(str(audio.tags.get('----:com.apple.iTunes:ASIN')[0].decode('utf-8')))

        ASIN = audio.tags.get('----:com.apple.iTunes:ASIN')[0].decode('utf-8')

        # Optional: Specify the provider (best results with 'audible' for ASINs)
        PROVIDER  = "audnexus"                             # Alternatives: "audnexus", "google", "itunes", "openlibrary"

        # === Headers ===
        headers = {
            "Authorization": f"Bearer {API_KEY}",
            "Content-Type": "application/json"
        }



        payload = {
            "provider": "audible",  # or "audnexus"
            "asin": ASIN
        }

        response = requests.post(
            f"{BASE_URL}/items/{ITEM_ID}/match",
            headers=headers,
            json=payload
        )

        print("Status:", response.status_code)
        print("Response:", response.text.strip() or response.json())




        '''
        # === Build the search URL ===
        search_url = f"{BASE_URL}/search/books"
        params = {
            "query": f"asin:{ASIN}",                      # Or just the raw ASIN if preferred: ASIN
            "provider": PROVIDER
        }

        print(f"Searching for ASIN: {ASIN} using provider: {PROVIDER}...\n")

        # === Make the API request ===
        response = requests.get(search_url, headers=headers, params=params)

        # === Handle the response ===
        if response.status_code == 200:
            results = response.json()
            
            if not results:
                print("No results found for this ASIN.")
            else:
                print(f"Found {len(results)} result(s):\n")
                
                for i, book in enumerate(results, 1):
                    meta = book.get("metadata", {})
                    series = meta.get("series", [])
                    series_info = ""
                    if series:
                        s = series[0]
                        series_info = f"Series: {s.get('name')} (Book {s.get('sequence') or 'N/A'})\n"
                    
                    print(f"Result {i}:")
                    print(f"  Title:       {meta.get('title', 'N/A')}")
                    print(f"  Subtitle:    {meta.get('subtitle', 'N/A')}")
                    print(f"  Authors:     {', '.join([a.get('name', 'N/A') for a in meta.get('authors', [])])}")
                    print(f"  Narrators:   {', '.join(meta.get('narrators', []))}")
                    print(series_info, end="")
                    print(f"  Published:   {meta.get('publishedYear', 'N/A')}")
                    print(f"  Publisher:   {meta.get('publisher', 'N/A')}")
                    print(f"  Duration:    {meta.get('duration', 'N/A')} seconds")
                    print(f"  Description: {meta.get('description', 'N/A')[:200]}...")  # Truncated
                    print(f"  Cover URL:   {meta.get('cover', 'N/A')}")
                    print(f"  ASIN:        {meta.get('asin', 'N/A')}")
                    print("-" * 60 + "\n")

        else:
            print(f"Error: {response.status_code}")
            print(response.text)

        '''
        
    except Exception as e:
        print(f"Error reading file: {e}", file=sys.stderr)
        sys.exit(1)

if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("Usage: python3 show_m4b_metadata.py <audiobook_file.m4b>")
        sys.exit(1)
    
    file_path = sys.argv[1]
    display_metadata(file_path)
