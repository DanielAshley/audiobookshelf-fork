import requests
from datetime import datetime

BASE_URL = "http://localhost:13378/api"  # Change to your server IP if remote
API_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJrZXlJZCI6ImM1NTgxMTAzLTkxZTUtNGIwNC05OTI3LWYyZTkyYmQ5ZGUyYyIsIm5hbWUiOiJNZXRhZGF0YS1zY3JpcHQiLCJ0eXBlIjoiYXBpIiwiaWF0IjoxNzY4OTcwNjM4fQ.s1--TDBS3bB1mRj26se1rEMXMrHgjYVg3Fb4W8vtrDQ"

headers = {
    "Authorization": f"Bearer {API_KEY}",
    "Content-Type": "application/json"
}

# Get libraries to find your audiobook library ID
response = requests.get(f"{BASE_URL}/libraries", headers=headers)
libraries = response.json()
#print("Libraries:", libraries)  # Look for your library's 'id'
#print("Libraries:", libraries["libraries"][0]["id"])  # Look for your library's 'id'


LIBRARY_ID = libraries["libraries"][0]["id"]  # e.g. "lib_audiobooks123"

# Your desired tag (auto date example)
update_tag = f"metadata-updated-{datetime.now().strftime('%Y-%m')}"

headers = {
    "Authorization": f"Bearer {API_KEY}",
    "Content-Type": "application/json"
}

# Step 1: Get all items in the library
items_response = requests.get(
    f"{BASE_URL}/libraries/{LIBRARY_ID}/items?limit=5000",  # high limit for large libraries
    headers=headers
)
items = items_response.json()["results"]

print(f"Found {len(items)} items")

# Step 2: Prepare batch payload (add tag if not already present)
batch_payload = []
for item in items:
    current_tags = item.get("media", {}).get("tags", [])
    current_metadata = item.get("media", {}).get("metadata", [])
    if "seriesName" in current_metadata:
        if "series" not in current_metadata:
            current_metadata["series"] = []
        current_metadata["series"].append({"name": current_metadata["seriesName"], "sequence": "2"})
        current_metadata["seriesName"] = current_metadata["seriesName"] + "TEST"
        print( item["media"]["metadata"]["seriesName"])
        print( item["media"]["metadata"]["series"])
        print( current_metadata)
    
    batch_payload.append({
        "id": item["id"],
        "mediaPayload": {
            "tags": current_tags,  # full updated list (preserves old tags)
            # Optional: add other metadata changes here, e.g.
            "metadata": current_metadata
        }
    })

# Step 3: Send batch update

if batch_payload:
    update_response = requests.post(
        f"{BASE_URL}/items/batch/update",
        headers=headers,
        json=batch_payload
    )
    
    print("Status:", update_response.status_code)
    print("Response:", update_response.text.strip())
    
    if update_response.status_code == 200:
        print(f"Success! Added tag '{update_tag}' to {len(batch_payload)} items.")
    else:
        print("Failed:", update_response.text)
else:
    print("No items needed updating.")
