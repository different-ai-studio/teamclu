#!/usr/bin/env python3
"""Trim the rendered card screenshot and post it to a WeCom group robot.

Usage: send.py CARD.png [--dry-run]

The webhook key comes from WECOM_DAILY_REPORT_KEY (a repo secret; the repo is
public, so it must never appear in the source). The screenshot is taken taller
than the card, so the empty background below the card is cropped off first.
WeCom image messages carry the PNG as base64 plus its md5, at most 2 MB.
"""
import base64, hashlib, io, json, os, sys, urllib.request
from PIL import Image

src = sys.argv[1]
dry = "--dry-run" in sys.argv

img = Image.open(src).convert("RGB")
bg = img.getpixel((img.width - 1, img.height - 1))
w, h = img.size
px = img.load()
bottom = h
for y in range(h - 1, -1, -1):
    if any(px[x, y] != bg for x in range(0, w, 2)):
        bottom = min(h, y + 36)        # keep the card's bottom padding
        break
img = img.crop((0, 0, w, bottom))
buf = io.BytesIO()
img.save(buf, "PNG", optimize=True)
data = buf.getvalue()
if len(data) > 2 * 1024 * 1024:
    sys.exit(f"card is {len(data)} bytes, over WeCom's 2 MB image limit")
out = os.path.splitext(src)[0] + "-trimmed.png"
with open(out, "wb") as f:
    f.write(data)
print(f"{out}: {img.size[0]}x{img.size[1]}, {len(data)} bytes")
if dry:
    sys.exit(0)

key = os.environ.get("WECOM_DAILY_REPORT_KEY")
if not key:
    sys.exit("WECOM_DAILY_REPORT_KEY is not set")
body = json.dumps({"msgtype": "image", "image": {
    "base64": base64.b64encode(data).decode(), "md5": hashlib.md5(data).hexdigest()}}).encode()
req = urllib.request.Request(f"https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key={key}",
                             data=body, headers={"Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=30) as r:
    res = json.load(r)
if res.get("errcode") != 0:
    sys.exit(f"WeCom rejected the image: {res}")
print("sent")
