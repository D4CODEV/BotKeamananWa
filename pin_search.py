import sys
import json
from pinterest_downloader import Pinterest

query = sys.argv[1]
limit = int(sys.argv[2]) if len(sys.argv) > 2 else 10

p = Pinterest()
result = p.search(query, page_size=min(limit, 25))

images = []
if result.get("ok") and result.get("pins"):
    for pin in result["pins"]:
        if pin.get("media_type") == "image":
            img = pin.get("images", {}).get("736x") or pin.get("images", {}).get("474x") or pin.get("images", {}).get("orig")
            if img and img.get("url"):
                images.append(img["url"])
        if len(images) >= limit:
            break

print(json.dumps({"ok": True, "images": images, "total": len(images)}))
