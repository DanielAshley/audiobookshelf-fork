import requests
from datetime import datetime  # Optional, if you want dated tags too

BASE_URL = "http://localhost:13378/api"  # Change to your server IP if remote
API_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJrZXlJZCI6ImM1NTgxMTAzLTkxZTUtNGIwNC05OTI3LWYyZTkyYmQ5ZGUyYyIsIm5hbWUiOiJNZXRhZGF0YS1zY3JpcHQiLCJ0eXBlIjoiYXBpIiwiaWF0IjoxNzY4OTcwNjM4fQ.s1--TDBS3bB1mRj26se1rEMXMrHgjYVg3Fb4W8vtrDQ"

headers = {
    "Authorization": f"Bearer {API_KEY}",
    "Content-Type": "application/json"
}

# Get libraries to find your audiobook library ID
response = requests.get(f"{BASE_URL}/libraries", headers=headers)
libraries = response.json()
LIBRARY_ID = libraries["libraries"][0]["id"] 

# Step 1: Fetch all items in the library
items_response = requests.get(
    f"{BASE_URL}/libraries/{LIBRARY_ID}/items?limit=5000",
    headers=headers
)

if not items_response.ok:
    print("Failed to fetch items:", items_response.status_code, items_response.text)
    exit()

items = items_response.json()["results"]
print(f"Found {len(items)} items")

# Step 2: Prepare batch payload – modify series names OR add a test series if none exists
batch_payload = []
for item in items:
    current_metadata = item.get("media", {}).get("metadata", {})
    current_series = current_metadata.get("series", [])  # [] if missing or empty

    if current_series:
        # Case 1: Series exists → append " TEST" to each series name (preserves id/sequence)
        updated_series = []
        for series_obj in current_series:
            current_name = series_obj.get("name", "")
            new_name = current_name + " TEST" if current_name else "TEST"
            
            updated_series.append({
                "id": series_obj.get("id"),          # Preserve existing series ID
                "name": new_name,                    # Updated name
                "sequence": series_obj.get("sequence")  # Preserve sequence if present
            })
    else:
        # Case 2: No series present → add a new test series
        updated_series = [
            {
                # "id": None,          # Omit id – server will create a new one
                "name": "TEST Series",
                "sequence": "1"        # Optional: start at book 1; change or remove as needed
            }
        ]

    # Always add to payload (even if no change – harmless, or you can skip if identical)
    batch_payload.append({
        "id": item["id"],
        "mediaPayload": {
            "metadata": {
                "series": updated_series
            }
        }
    })

# Step 3: Send batch update
if batch_payload:
    update_response = requests.post(
        f"{BASE_URL}/items/batch/update",
        headers=headers,
        json=batch_payload
    )
    
    print("Update Status:", update_response.status_code)
    print("Update Response:", update_response.text.strip() or update_response.json())
    
    if update_response.status_code == 200:
        print(f"Success! Processed series updates/additions for {len(batch_payload)} items.")
        print("   - Existing series: appended ' TEST' to name(s)")
        print("   - No series: added new 'TEST Series' (sequence 1)")
        print("Run your view script again to confirm changes in seriesName / series array.")
    else:
        print("Failed – check payload or permissions.")
else:
    print("No items found.")

# Optional: Quick verification snippet (uncomment to run immediately after update)
verify_response = requests.get(f"{BASE_URL}/libraries/{LIBRARY_ID}/items?limit=5000", headers=headers)
verify_items = verify_response.json()["results"]
for item in verify_items[:10]:  # Preview first 10
    meta = item.get("media", {}).get("metadata", {})
    print(f"Title: {meta.get('title')} | seriesName: {meta.get('seriesName')} | Full series: {meta.get('series')}")