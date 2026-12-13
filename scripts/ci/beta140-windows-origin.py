"""Check the exact TeamClu domestic Beta manifest and Windows installer at OSS."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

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

def installer_identity_is_current(bucket, before):
    result = bucket.head_object(KEY)
    return (
        result.etag == before["etag"]
        and result.headers.get("x-oss-version-id", "") == before["version_id"]
        and result.headers.get("Last-Modified", "") == before["last_modified"]
        and int(result.headers["Content-Length"]) == before["bytes"]
    )

def public(key):
    url = f"{BASE}/{key}"
    result = subprocess.run(
        ["curl", "-fsS", "--connect-timeout", "12", "--max-time", "75", url],
        capture_output=True, check=False,
    )
    if result.returncode:
        raise RuntimeError(f"Public HTTPS request failed for {key} (curl {result.returncode})")
    return result.stdout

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
    signature = entry["signature"]
    signed = (BUILD / NAME).read_bytes()
    staged_signature = (BUILD / (NAME + ".sig")).read_text().strip()
    if sha(signed) != EXPECTED or signature != staged_signature or not verify(signed, signature):
        raise RuntimeError("Run 49102138257 Windows artifact did not pass hash and signature checks")
    installer, installer_metadata = origin(bucket, KEY)
    origin_ok = verify(installer, signature)
    report = {
        "version": VERSION,
        "manifest_origin": manifest_metadata,
        "installer_origin": installer_metadata,
        "installer_origin_signature_passed": origin_ok,
        "recovery_artifact_sha256": sha(signed),
        "recovery_artifact_signature_passed": True,
    }
    (EVIDENCE / "origin-verification.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2), flush=True)
    if origin_ok and sha(installer) != EXPECTED:
        raise RuntimeError("Signed origin object has an unexpected digest")
    if not origin_ok and sha(installer) != OLD:
        raise RuntimeError("Unsigned origin object differs from the two known publications")
    if public(MANIFEST) != manifest:
        raise RuntimeError("CDN and origin manifests differ. Recheck concurrent release state.")
    cdn_installer = public(KEY)
    report["installer_cdn_sha256"] = sha(cdn_installer)
    report["installer_cdn_signature_passed"] = verify(cdn_installer, signature)
    (EVIDENCE / "origin-verification.json").write_text(json.dumps(report, indent=2) + "\n")
    print(f"Before: CDN SHA-256 {sha(cdn_installer)}, signature pass {report['installer_cdn_signature_passed']}", flush=True)
    return bucket, manifest, report

def cdn(args, *, profile=True):
    executable = str(Path(os.environ["RUNNER_TEMP"]) / "aliyun")
    if profile:
        args += ["--profile", "beta140-release"]
    result = subprocess.run([executable, *args], capture_output=True, text=True, check=False)
    if result.returncode:
        # CLI failures can include service endpoints and profile details. Keep diagnostics scoped.
        try:
            error = json.loads(result.stderr)
            code = error.get("error_code") or error.get("Code")
        except json.JSONDecodeError:
            code = None
        raise RuntimeError(f"CDN CLI operation {args[1]} failed ({code or result.returncode})")
    return json.loads(result.stdout) if profile else None

def refresh(bucket, manifest, report):
    if not report["installer_origin_signature_passed"]:
        raise RuntimeError("Origin does not match the domestic manifest; use the immutable URL recovery")
    signature = json.loads(manifest)["platforms"][PLATFORM]["signature"]
    if not report["installer_cdn_signature_passed"]:
        latest, latest_meta = origin(bucket, MANIFEST)
        if (not installer_identity_is_current(bucket, report["installer_origin"])
                or latest_meta != report["manifest_origin"] or latest != manifest):
            raise RuntimeError("Origin changed since verification; stop before refreshing")
        region = os.environ.get("CDN_REFRESH_REGION", "")
        if region != "cn-hangzhou":
            raise RuntimeError("Unexpected TeamClu CDN region")
        cdn(["configure", "set", "--profile", "beta140-release", "--mode", "AK",
             "--access-key-id", os.environ["OSS_ACCESS_KEY_ID"],
             "--access-key-secret", os.environ["OSS_ACCESS_KEY_SECRET"],
             "--region", region], profile=False)
        url = f"{BASE}/{KEY}"
        submitted = cdn(["cdn", "RefreshObjectCaches", "--ObjectType", "File", "--ObjectPath", url])
        task = submitted["RefreshTaskId"]
        print(f"Submitted single-URL CDN refresh {task} for {url}", flush=True)
        for _ in range(24):
            result = cdn(["cdn", "DescribeRefreshTasks", "--TaskId", task, "--ObjectPath", url])
            tasks = result.get("Tasks", {}).get("CDNTask", [])
            if tasks and all(t["Status"].lower() in {"complete", "completed"} for t in tasks):
                print(f"Single-URL CDN refresh {task} complete", flush=True)
                break
            if any(t["Status"].lower() in {"failed", "error", "timeout", "canceled"} for t in tasks):
                raise RuntimeError(f"CDN refresh {task} failed")
            time.sleep(10)
        else:
            raise RuntimeError(f"Timed out waiting for CDN refresh {task}")
    else:
        task = None
        print("CDN already serves a signed installer; refresh skipped", flush=True)

    for _ in range(10):
        current = public(MANIFEST)
        if current != manifest:
            raise RuntimeError("Public release manifest changed during verification")
        downloaded = public(KEY)
        if sha(downloaded) == EXPECTED and verify(downloaded, signature):
            after_origin, after_meta = origin(bucket, MANIFEST)
            if (after_origin != manifest or after_meta != report["manifest_origin"]
                    or not installer_identity_is_current(bucket, report["installer_origin"])):
                raise RuntimeError("OSS release objects changed during recovery")
            proof = {
                "version": VERSION,
                "installer_url": f"{BASE}/{KEY}",
                "cdn_refresh_task": task,
                "manifest_sha256": sha(current),
                "installer_sha256": sha(downloaded),
                "installer_bytes": len(downloaded),
                "installer_signature_passed": True,
                "manifest_unchanged": True,
            }
            (EVIDENCE / "after-refresh.json").write_text(json.dumps(proof, indent=2) + "\n")
            print(json.dumps(proof, indent=2), flush=True)
            return
        time.sleep(8)
    raise RuntimeError("CDN did not serve the expected signed object after refresh")

if __name__ == "__main__":
    try:
        before = capture()
        if sys.argv[1:] == ["--refresh"]:
            refresh(*before)
    except oss2.exceptions.OssError as exc:
        sys.exit(f"OSS request failed ({exc.status}, {exc.code})")
