#!/usr/bin/env python3
"""
Add the word "TEST" to specific audiobook tags, including ASIN

Supported tags:
- title
- author
- series
- series number (Series-Part)
- year
- asin
"""

import sys
from mutagen.mp4 import MP4

def append_test_to_tags(file_path):
    try:
        audio = MP4(file_path)
        
        print(f"Processing: {file_path}")
        print("=" * 60)

        # Define the tags we want to modify
        target_tags = {
            'title':         '\xa9nam',                    # Title (standard)
            'author':        '\xa9ART',                    # Author (standard)
            'series':        '----:com.apple.iTunes:Series',
            'series number': '----:com.apple.iTunes:Series-Part',
            'year':          '\xa9day',                    # Year (standard)
            'asin':          '----:com.apple.iTunes:ASIN', # ASIN (custom)
        }

        for display_name, tag_key in target_tags.items():
            # Get current value (if it exists)
            current_value = audio.tags.get(tag_key)

            if current_value and isinstance(current_value, list) and len(current_value) > 0:
                val = current_value[0]
                
                # Safely convert existing value to string
                if isinstance(val, bytes):
                    old_val = val.decode('utf-8', errors='replace').strip()
                else:
                    old_val = str(val).strip()
                
                new_val = old_val + " TEST"
                
                # Decide how to store based on tag type
                if tag_key.startswith('----:'):
                    # Freeform tags (Series, Series-Part, ASIN): store as bytes
                    audio.tags[tag_key] = [new_val.encode('utf-8')]
                else:
                    # Standard iTunes tags: store as str
                    audio.tags[tag_key] = [new_val]
                
                print(f"✓ {display_name:15} : \"{old_val}\" → \"{new_val}\"")
            else:
                # Tag doesn't exist → create it with "TEST"
                new_val = "TEST"
                
                if tag_key.startswith('----:'):
                    # Freeform: bytes
                    audio.tags[tag_key] = [new_val.encode('utf-8')]
                else:
                    # Standard: str
                    audio.tags[tag_key] = [new_val]
                
                print(f"✓ {display_name:15} : (not set) → \"{new_val}\"")

        # Save changes
        audio.save()
        print("\n✅ All changes saved successfully!")

    except Exception as e:
        print(f"❌ Error: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("Usage: python3 add_test_to_tags.py <audiobook_file.m4b>")
        sys.exit(1)

    file_path = sys.argv[1]
    append_test_to_tags(file_path)