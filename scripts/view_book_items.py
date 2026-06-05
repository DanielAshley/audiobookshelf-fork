import requests

BASE_URL = "http://localhost:13378/api"  # Change to your server IP if remote
API_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJrZXlJZCI6ImM1NTgxMTAzLTkxZTUtNGIwNC05OTI3LWYyZTkyYmQ5ZGUyYyIsIm5hbWUiOiJNZXRhZGF0YS1zY3JpcHQiLCJ0eXBlIjoiYXBpIiwiaWF0IjoxNzY4OTcwNjM4fQ.s1--TDBS3bB1mRj26se1rEMXMrHgjYVg3Fb4W8vtrDQ"

headers = {
    "Authorization": f"Bearer {API_KEY}",
    "Content-Type": "application/json"
}

# Get libraries to find your audiobook library ID
response = requests.get(f"{BASE_URL}/libraries", headers=headers)
libraries = response.json()
print("Libraries:", libraries)  # Look for your library's 'id'
print("Libraries:", libraries["libraries"][0]["id"])  # Look for your library's 'id'

# Example: List all items in a library (adjust library_id)
library_id = libraries["libraries"][0]["id"]
items_response = requests.get(f"{BASE_URL}/libraries/{library_id}/items?limit=1000", headers=headers)
items = items_response.json()["results"]
print(f"Found {len(items)} items")
for item in items[:2]:  # Preview first few
    #if "seriesName" in item["media"]["metadata"]:
    #    print( "seriesName: " + item["media"]["metadata"]["seriesName"])
    #    if "series" in item["media"]["metadata"]:
    #        print( "series: " + item["media"]["metadata"]["series"])
        #print( item["media"]["metadata"])
    print("------------------------------")
    print( item["id"])
    

item_ids = [item["id"] for item in items[:2]]  # All items, or filter e.g. those with no cover

print( item_ids)

payload = {
    "libraryItemIds": item_ids,
    # Optional: "options": {"provider": "audible"}  # Specify provider if wanted
}

#match_response = requests.post(f"{BASE_URL}/items/batch/quickmatch", headers=headers, json=payload)
#print( match_response.json())
#print("Status code:", match_response.status_code)
#print("Response text:", match_response.text)  # Often shows error details if any
#if match_response.ok:
#    print("JSON response:", match_response.json())
#else:
#    print("Request failed – check path, auth, or permissions")
#print("Batch match response:", match_response.json())

# ... your payload ...
'''
match_response = requests.post(
    f"{BASE_URL}/items/batch/quickmatch",
    headers=headers,
    json=payload
)

# Same debug/safe prints as above
if match_response.ok:
    try:
        print("Response:", match_response.json())
    except:
        print("here")
        print("Non-JSON but success:", match_response.text)
print( match_response)

'''