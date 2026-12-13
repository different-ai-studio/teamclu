"""Check the exact TeamClu domestic Beta manifest and Windows installer at OSS."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.request

import oss2

BASE = "https://teamclaw.ucar.cc"
VERSION = "0.4.1-beta.140"
PLATFORM = "windows-x86_64"
MANIFEST = "beta/latest.json"
NAME = f"TeamClu_{VERSION}_x64-setup.exe"
KEY = f"beta/v{VERSION}/{NAME}"
EXPECTED = "82bb700506d7c3fd52a0042523b64a022765509ea4446f440f6122c01419b350"
OLD = "475182a44a19ef1cc1a6b3cb5306fdc83582e099e035b2c454362c2d0f99c919"
EVIDENCE = Path(os.environ["RUNNER_TEMP"]) / "beta140-origin"
BUILD = Path(os.environ["RUNNER_TEMP"]) / "beta140-signed"

def sha(data):
    return hashlib.sha256(data).hexdigest()

def origin(bucket, key):
    result = bucket.get_object(key)
    data = result.read()
    return data, {
        "etag": result.etag,
        "version_id": result.headers.get("x-oss-version-id", ""),
        "last_modified": result.headers.get("Last-Modified", ""),
        "cache_control": result.headers.get("Cache-Control", ""),
        "content_type": result.headers.get("Content-Type", ""),
        "sha256": sha(data),
        "bytes": len(data),
    }

def public(key):
    with urllib.request.urlopen(f"{BASE}/{key}", timeout=40) as response:
        return response.read()

def verify(message, signature):
    public_key = re.search(
        r'const DEFAULT_PUBKEY: &str = "([^"]+)"',
        Path("apps/desktop/src/commands/updater.rs").read_text(),
    ).group(1)
    work = Path(os.environ["RUNNER_TEMP"])
    key_file = work / "beta140.pub"
    sig_file = work / "beta140.sig"
    exe_file = work / "beta140-verify.exe"
    key_file.write_bytes(base64.b64decode(public_key))
    sig_file.write_bytes(base64.b64decode(signature).replace(b"\r\n", b"\n").replace(b"\r", b"\n"))
    exe_file.write_bytes(message)
    return subprocess.run(
        ["minisign", "-Vm", str(exe_file), "-p", str(key_file), "-x", str(sig_file), "-q"],
        capture_output=True,
        check=False,
    ).returncode == 0

def capture():
    EVIDENCE.mkdir(exist_ok=True)
    env = os.environ
    endpoint = env["OSS_ENDPOINT"]
    if not endpoint.startswith(("http://", "https://")):
        endpoint = "https://" + endpoint
    bucket = oss2.Bucket(
        oss2.Auth(env["OSS_ACCESS_KEY_ID"], env["OSS_ACCESS_KEY_SECRET"]),
        endpoint, env["OSS_BUCKET"], connect_timeout=15,
    )
    manifest, manifest_metadata = origin(bucket, MANIFEST)
    (EVIDENCE / "before-latest.json").write_bytes(manifest)
    body = json.loads(manifest)
    entry = body["platforms"][PLATFORM]
    if body["version"] != VERSION or entry["url"] != f"{BASE}/{KEY}":
        raise RuntimeError("Origin points to a different release or installer URL")
    cdn_manifest = public(MANIFEST)
    if cdn_manifest != manifest:
        raise RuntimeError("CDN and origin manifests differ. Recheck concurrent release state.")
    signature = entry["signature"]
    signed = (BUILD / NAME).read_bytes()
    staged_signature = (BUILD / (NAME + ".sig")).read_text().strip()
    if sha(signed) != EXPECTED or signature != staged_signature or not verify(signed, signature):
        raise RuntimeError("Run 49102138257 Windows artifact did not pass hash and signature checks")
    installer, installer_metadata = origin(bucket, KEY)
    cdn_installer = public(KEY)
    origin_ok = verify(installer, signature)
    report = {
        "version": VERSION,
        "manifest_origin": manifest_metadata,
        "installer_origin": installer_metadata,
        "installer_origin_signature_passed": origin_ok,
        "installer_cdn_sha256": sha(cdn_installer),
        "installer_cdn_signature_passed": verify(cdn_installer, signature),
        "recovery_artifact_sha256": sha(signed),
        "recovery_artifact_signature_passed": True,
    }
    (EVIDENCE / "origin-verification.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2), flush=True)
    if origin_ok and sha(installer) != EXPECTED:
        raise RuntimeError("Signed origin object has an unexpected digest")
    if not origin_ok and sha(installer) != OLD:
        raise RuntimeError("Unsigned origin object differs from the two known publications")
    return bucket, manifest, report

if __name__ == "__main__":
    try:
        capture()
    except oss2.exceptions.OssError as exc:
        sys.exit(f"OSS request failed ({exc.status}, {exc.code})")
