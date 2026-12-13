"""Immutable TeamClu domestic Windows Beta assets and release gate."""
import argparse
import base64
import binascii
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import glob
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import time
from urllib.parse import urlsplit

PLATFORM = "windows-x86_64"
DOMESTIC_CDN = "https://teamclaw.ucar.cc"
PREFIX = "beta"
PUBLIC_MANIFEST = f"{PREFIX}/latest.json"
IMMUTABLE_CACHE = "public, max-age=31536000, immutable"
NO_OVERWRITE = {"x-oss-forbid-overwrite": "true"}
PART_SIZE = 8 * 1024 * 1024


def digest(data):
    return hashlib.sha256(data).hexdigest()


def json_bytes(value):
    return (json.dumps(value, indent=2) + "\n").encode()


def version_key(version):
    match = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?", version)
    if not match:
        raise ValueError(f"Expected an official TeamClu version, got {version!r}")
    major, minor, patch, beta = match.groups()
    return int(major), int(minor), int(patch), beta is None, int(beta or 0)


def read_fragments(directory=Path("frags")):
    platforms, downloads, daemons = {}, [], []
    for filename in glob.glob(str(directory / "*.json")):
        fragment = json.loads(Path(filename).read_bytes())
        if "amuxd" in fragment:
            daemons.append(fragment["amuxd"])
        else:
            platforms[fragment["platform"]] = fragment["updater"]
            downloads.extend(fragment.get("downloads", []))
    return platforms, downloads, daemons


def manifest_data(tag, app_name, platforms, pub_date):
    return {"version": tag.removeprefix("v"), "notes": f"{app_name} {tag}",
            "pub_date": pub_date, "platforms": platforms}


def installer_name(version):
    return f"TeamClu_{version}_x64-setup.exe"


def installer_key(version, sha256):
    version_key(version)
    if not re.fullmatch(r"[a-f0-9]{64}", sha256):
        raise ValueError("Malformed Windows installer SHA-256")
    return f"{PREFIX}/v{version}/sha256-{sha256}/{installer_name(version)}"


def candidate_key(sha256):
    return f"{PREFIX}/candidates/sha256-{sha256}/latest.json"


def installer_fragment(version, bundle_dirs):
    name = installer_name(version)
    pairs = [directory / "nsis" / name for directory in bundle_dirs
             if (directory / "nsis" / name).is_file()]
    if len(pairs) != 1:
        raise ValueError(f"Expected exactly one {name} in the Windows NSIS bundle")
    exe = pairs[0]
    signature = exe.with_name(exe.name + ".sig").read_text(encoding="ascii").strip()
    if not signature:
        raise ValueError(f"Empty updater signature for {name}")
    data = exe.read_bytes()
    sha256 = digest(data)
    key = installer_key(version, sha256)
    url = f"{DOMESTIC_CDN}/{key}"
    fragment = {"platform": PLATFORM, "updater": {"signature": signature, "url": url},
                "downloads": [{"os": "windows", "arch": "x86_64", "label": "Windows",
                               "sub": "x64 · .exe", "filename": name, "url": url,
                               "size": len(data), "sha256": sha256}]}
    return key, data, fragment


def assert_domestic():
    if (os.environ["BRAND"], os.environ["OSS_PREFIX"], os.environ["CDN_BASE"].rstrip("/")) != (
        "teamclu", PREFIX, DOMESTIC_CDN
    ):
        raise ValueError("Windows release gate is limited to the TeamClu domestic Beta channel")


def remote_bytes(bucket, key):
    return bucket.get_object(key).read()


def retry_upload(operation):
    for attempt in range(3):
        try:
            return operation()
        except Exception as error:
            if attempt == 2 or getattr(error, "status", None) not in {-2, 429, 500, 502, 503, 504}:
                raise
            time.sleep(2 ** attempt)


def put_immutable(read_bucket, write_bucket, key, data, content_type):
    """Reuse an identical object, or create it once using OSS's atomic guard."""
    try:
        existing = remote_bytes(read_bucket, key)
    except Exception as error:
        if getattr(error, "status", None) != 404 or getattr(error, "code", None) != "NoSuchKey":
            raise
    else:
        if existing != data:
            raise ValueError(f"Immutable object contains different bytes: {key}")
        return

    # OSS ignores x-oss-forbid-overwrite on versioned or suspended buckets.
    if read_bucket.get_bucket_versioning().status:
        raise ValueError("Immutable TeamClu publication requires OSS bucket versioning to be unset")

    headers = {"Cache-Control": IMMUTABLE_CACHE, "Content-Type": content_type}
    try:
        if len(data) <= PART_SIZE:
            retry_upload(lambda: write_bucket.put_object(key, data, headers={**headers, **NO_OVERWRITE}))
        else:
            put_immutable_multipart(write_bucket, key, data, headers)
    except Exception as error:
        if getattr(error, "status", None) != 409 or getattr(error, "code", None) != "FileAlreadyExists":
            raise
        if remote_bytes(read_bucket, key) != data:
            raise ValueError(f"Concurrent immutable upload produced different bytes: {key}") from error


def put_immutable_multipart(bucket, key, data, headers):
    import oss2

    upload_id = retry_upload(lambda: bucket.init_multipart_upload(key, headers=headers)).upload_id

    def upload_part(part):
        number, offset = part
        block = data[offset:offset + PART_SIZE]
        result = retry_upload(lambda: bucket.upload_part(key, upload_id, number, block))
        return oss2.models.PartInfo(number, result.etag, size=len(block), part_crc=result.crc)

    try:
        with ThreadPoolExecutor(max_workers=4) as pool:
            parts = list(pool.map(upload_part, enumerate(range(0, len(data), PART_SIZE), 1)))
        # oss2.resumable_upload filters this header out of CompleteMultipartUpload.
        retry_upload(lambda: bucket.complete_multipart_upload(key, upload_id, parts, headers=NO_OVERWRITE))
    except Exception:
        try:
            bucket.abort_multipart_upload(key, upload_id)
        except Exception as cleanup_error:
            print(f"::warning::Could not abort the incomplete upload for {key} ({type(cleanup_error).__name__})")
        raise


def https_bytes(url):
    return subprocess.check_output([
        "curl", "--fail", "--silent", "--show-error", "--proto", "=https",
        "--connect-timeout", "12", "--max-time", "75", "--retry", "2",
        "--retry-max-time", "90", url,
    ])


def verify_signature(data, signature, public_key):
    with TemporaryDirectory() as work:
        root = Path(work)
        (root / "installer.exe").write_bytes(data)
        raw_signature = signature.strip()
        if "\n" not in raw_signature and len(raw_signature) > 100:
            try:
                decoded = base64.b64decode(raw_signature, validate=True).decode("ascii")
            except (binascii.Error, UnicodeDecodeError):
                pass
            else:
                if "untrusted comment:" in decoded and "trusted comment:" in decoded:
                    raw_signature = decoded
        (root / "installer.sig").write_bytes(raw_signature.replace("\r\n", "\n").replace("\r", "\n").encode())
        (root / "updater.pub").write_bytes(base64.b64decode(public_key.strip(), validate=True))
        subprocess.run(["minisign", "-Vm", "installer.exe", "-x", "installer.sig",
                        "-p", "updater.pub", "-q"], cwd=root, check=True)


def checked_url(url):
    parsed = urlsplit(url)
    if (parsed.scheme, parsed.netloc) != ("https", "teamclaw.ucar.cc") or not parsed.path.startswith(
        f"/{PREFIX}/"
    ) or parsed.query or parsed.fragment or "%" in parsed.path or ".." in parsed.path.split("/"):
        raise ValueError(f"Expected a direct HTTPS TeamClu Beta asset URL: {url}")
    return parsed.path


def checked_installer(manifest, public_key, expected=None):
    entry = manifest["platforms"][PLATFORM]
    version = manifest["version"]
    path = checked_url(entry["url"])
    if path == f"/{PREFIX}/v{version}/{installer_name(version)}":
        if expected is not None:
            raise ValueError("Candidate Windows installer does not use a content-addressed URL")
        embedded = None
    else:
        embedded = path.split("/")[-2].removeprefix("sha256-")
        if path != f"/{installer_key(version, embedded)}":
            raise ValueError("Unexpected TeamClu Windows installer path")
    data = https_bytes(entry["url"])
    actual = digest(data)
    if (embedded is not None and actual != embedded) or (expected is not None and actual != expected):
        raise ValueError(f"CDN Windows installer SHA-256 mismatch for {entry['url']}")
    verify_signature(data, entry["signature"], public_key)
    return data


def windows_download(manifest, downloads):
    matches = [item for item in downloads if (item.get("os"), item.get("arch")) == ("windows", "x86_64")]
    if len(matches) != 1:
        raise ValueError("Expected one Windows x64 download in the release fragments")
    item = matches[0]
    version = manifest["version"]
    expected_url = f"{DOMESTIC_CDN}/{installer_key(version, item['sha256'])}"
    if item["url"] != expected_url or manifest["platforms"][PLATFORM]["url"] != expected_url or (
        item["filename"] != installer_name(version)
    ):
        raise ValueError("Windows manual download does not match the candidate updater installer")
    return item


def previous_manifest(bucket, public, target_version, history):
    current = json.loads(public)
    target = version_key(target_version)
    current_version = version_key(current["version"])
    if current_version > target:
        raise ValueError(f"Public Beta {current['version']} is newer than {target_version}")
    if current_version < target and "-beta." in current["version"]:
        return current

    # Same-version rebuilds must still cover a real upgrade. Historical tag
    # manifests are written by the domestic publisher and keep their own URLs.
    for version in sorted(set(history()), key=version_key, reverse=True):
        if version_key(version) >= min(target, current_version) or "-beta." not in version:
            continue
        try:
            previous = json.loads(remote_bytes(bucket, f"{PREFIX}/v{version}/latest.json"))
        except Exception as error:
            if getattr(error, "code", None) == "NoSuchKey":
                continue
            raise
        if previous["version"] != version:
            raise ValueError(f"Versioned domestic manifest does not describe {version}")
        return previous
    raise ValueError(f"No earlier official domestic Beta for {target_version}")


def github_beta_history():
    lines = subprocess.check_output([
        "gh", "api", "--paginate", f"repos/{os.environ['GITHUB_REPOSITORY']}/releases?per_page=100",
        "--jq", ".[] | select(.draft == false) | .tag_name",
    ], text=True).splitlines()
    return [tag[1:] for tag in lines if re.fullmatch(r"v\d+\.\d+\.\d+-beta\.\d+", tag)]


def prepare_candidate(read_bucket, write_bucket, directory, tag, app_name, public_key, history):
    version = tag.removeprefix("v")
    public = remote_bytes(read_bucket, PUBLIC_MANIFEST)
    previous = previous_manifest(read_bucket, public, version, history)
    if previous["version"] == version:
        raise ValueError("The previous Windows Beta must be strictly older")
    platforms, downloads, _ = read_fragments()
    manifest = manifest_data(tag, app_name, platforms, datetime.now(timezone.utc).isoformat(timespec="seconds"))
    download = windows_download(manifest, downloads)
    raw = json_bytes(manifest)
    sha256 = digest(raw)
    key = candidate_key(sha256)
    put_immutable(read_bucket, write_bucket, key, raw, "application/json; charset=utf-8")

    url = f"{DOMESTIC_CDN}/{key}"
    observed = https_bytes(url)
    if observed != raw:
        raise ValueError("CDN candidate manifest differs from the immutable origin candidate")
    checked_installer(json.loads(observed), public_key, expected=download["sha256"])
    old_installer = checked_installer(previous, public_key)
    directory.mkdir(exist_ok=True, parents=True)
    (directory / "latest.json").write_bytes(raw)
    (directory / "previous-public.json").write_bytes(public)
    (directory / "previous-setup.exe").write_bytes(old_installer)
    (directory / "candidate.json").write_bytes(json_bytes({
        "public_feed": f"{DOMESTIC_CDN}/{PUBLIC_MANIFEST}",
        "public_before_sha256": digest(public),
        "candidate_url": url,
        "candidate_sha256": sha256,
        "previous_version": previous["version"],
        "previous_installer_sha256": digest(old_installer),
        "version": version,
        "installer_url": download["url"],
        "installer_sha256": download["sha256"],
    }))
    print(f"Verified the signed Windows assets for {previous['version']} → {version} and CDN candidate {sha256}")


def accepted_manifest(directory, proof_path, source, tag, app_name, platforms, downloads):
    raw = (directory / "latest.json").read_bytes()
    manifest = json.loads(raw)
    info = json.loads((directory / "candidate.json").read_bytes())
    proof = json.loads(proof_path.read_bytes())
    download = windows_download(manifest, downloads)
    if manifest != manifest_data(tag, app_name, platforms, manifest["pub_date"]):
        raise ValueError("Accepted manifest does not describe the current release fragments")
    if (digest(raw), info["candidate_url"], download["url"], download["sha256"], manifest["version"]) != (
        info["candidate_sha256"], f"{DOMESTIC_CDN}/{candidate_key(digest(raw))}",
        info["installer_url"], info["installer_sha256"], info["version"]
    ):
        raise ValueError("Candidate provenance does not match the release")
    if (proof["candidate_sha256"], proof["staged_installer_sha256"], proof["version_before"],
        proof["version_after_ui"], proof["previous_installer_sha256"]) != (
        digest(raw), download["sha256"], info["previous_version"], manifest["version"], info["previous_installer_sha256"]
    ) or not (
        proof["relaunched_from_same_install_path"] is True and proof["candidate_route_observed"] is True
        and proof["version_before_seen_in_ui"] is True and proof["architecture"] == "X64"
        and proof["first_pid"] != proof["relaunched_pid"]
        and proof["desktop_sha256_before"] != proof["desktop_sha256_after"]
        and version_key(proof["version_before"]) < version_key(proof["version_after_ui"])
    ):
        raise ValueError("Windows upgrade proof does not match the exact release candidate")
    ensure_public_baseline(source, raw, info)
    return raw, info


def ensure_public_baseline(source, candidate, info):
    current = remote_bytes(source, PUBLIC_MANIFEST)
    if current != candidate and digest(current) != info["public_before_sha256"]:
        raise ValueError("Public Beta changed during candidate acceptance; refusing to publish")
    if version_key(json.loads(current)["version"]) > version_key(json.loads(candidate)["version"]):
        raise ValueError("Refusing to move the public Beta version backwards")
    return current


def restore_public(directory, source, destination):
    attempted = directory / "publication-attempt"
    if not attempted.exists():
        return False

    info = json.loads((directory / "candidate.json").read_bytes())
    candidate = (directory / "latest.json").read_bytes()
    before = (directory / "previous-public.json").read_bytes()
    if (digest(candidate) != info["candidate_sha256"] or digest(before) != info["public_before_sha256"]
            or attempted.read_text() != digest(candidate)):
        raise ValueError("Public manifest backup or publication marker does not match the candidate")
    current = remote_bytes(source, PUBLIC_MANIFEST)
    if current == before:
        return False
    if current != candidate:
        raise ValueError("A different publication is current; refusing to restore an older manifest")
    destination.put_object(PUBLIC_MANIFEST, before, headers={
        "Cache-Control": "max-age=60, must-revalidate", "Content-Type": "application/json; charset=utf-8",
    })
    if remote_bytes(source, PUBLIC_MANIFEST) != before:
        raise ValueError("Public Beta origin did not read back its previous manifest")
    print(f"Restored previous TeamClu public Beta manifest {digest(before)}")
    return True


def confirm_public(directory, restore=False):
    expected_name, digest_key = ("previous-public.json", "public_before_sha256") if restore else (
        "latest.json", "candidate_sha256"
    )
    expected = (directory / expected_name).read_bytes()
    info = json.loads((directory / "candidate.json").read_bytes())
    if digest(expected) != info[digest_key] or info["public_feed"] != f"{DOMESTIC_CDN}/{PUBLIC_MANIFEST}":
        raise ValueError("Public manifest digest or URL differs from its release evidence")
    for attempt in range(10):
        try:
            observed = https_bytes(info["public_feed"])
        except subprocess.CalledProcessError:
            if attempt == 9:
                raise
        else:
            if observed == expected:
                print(f"Public Beta CDN manifest matches expected SHA-256 {info[digest_key]}")
                return
        if attempt != 9:
            time.sleep(8)
    raise RuntimeError("Public Beta CDN did not serve the expected manifest after refresh")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("installer", "prepare", "confirm-public", "restore-public", "confirm-restored"))
    parser.add_argument("--directory", type=Path, default=Path("candidate"))
    args = parser.parse_args()
    assert_domestic()
    if args.operation in {"confirm-public", "confirm-restored"}:
        confirm_public(args.directory, restore=args.operation == "confirm-restored")
        return
    from oss_upload import origin_bucket, upload_bucket

    source, destination = origin_bucket(), upload_bucket()
    if args.operation == "restore-public":
        restored = restore_public(args.directory, source, destination)
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print(f"restored={str(restored).lower()}", file=output)
        return
    tag = os.environ["TAG"]
    if args.operation == "installer":
        key, data, fragment = installer_fragment(tag.removeprefix("v"),
                                                 [Path("target/release/bundle"), Path("apps/desktop/target/release/bundle")])
        put_immutable(source, destination, key, data, "application/octet-stream")
        Path("frag").mkdir(exist_ok=True)
        Path(f"frag/{PLATFORM}.json").write_bytes(json_bytes(fragment))
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print(f"installer_url={fragment['updater']['url']}", file=output)
    else:
        public_key = json.loads(Path("build.config.json").read_bytes())["app"]["updater"]["pubkey"]
        prepare_candidate(source, destination, args.directory, tag, os.environ["APP_NAME"], public_key,
                          github_beta_history)


if __name__ == "__main__":
    main()
