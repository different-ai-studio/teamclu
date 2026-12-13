"""One-off TeamClu candidate acceptance. No public object may be written."""
import argparse
import json
from pathlib import Path
import sys
import subprocess

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import beta_windows_release as gate

OLD = "0.4.1-beta.139"
TARGET = "0.4.1-beta.140"
OLD_SHA = "d0a1afa647d22c0468a896279dba823727ea67df729f58f26b3fd78416df2678"
TARGET_SHA = "82bb700506d7c3fd52a0042523b64a022765509ea4446f440f6122c01419b350"
PUBLIC = f"{gate.DOMESTIC_CDN}/{gate.PUBLIC_MANIFEST}"
EVIDENCE = Path("public-evidence")
CANDIDATE = Path("candidate")
OWNER_SHA = "7d129439521f7afc017baebe50690a902ab87ed727bb602da0f0e6d1da9e46fa"
BUCKET_SHA = "01df9e43f13add02837f6bfa0496d6065c610f4b8045ee14c49c9b4bdf81cf8d"
PROOF = {"get_bucket_info": "allowed", "owner_and_bucket_match": True,
         "get_bucket_versioning": "allowed", "status": "Unversioned"}


def https_bytes(url):
    # The overseas runner occasionally cannot reach the CDN's selected edge.
    # IPv4 preserves the normal DNS answer, certificate and HTTPS hostname.
    return subprocess.check_output([
        "curl", "--ipv4", "--fail", "--silent", "--show-error", "--proto", "=https",
        "--connect-timeout", "18", "--max-time", "75", "--retry", "2",
        "--retry-max-time", "90", url,
    ])


def origin_snapshot(origin):
    raw = gate.remote_bytes(origin, gate.PUBLIC_MANIFEST)
    return {"origin_sha256": gate.digest(raw), "origin_version": json.loads(raw)["version"]}


def cdn_snapshot():
    raw = https_bytes(PUBLIC)
    return {"cdn_sha256": gate.digest(raw), "cdn_version": json.loads(raw)["version"]}

def store(name, metadata):
    EVIDENCE.mkdir(exist_ok=True)
    (EVIDENCE / f"{name}.json").write_bytes(gate.json_bytes(metadata))
    print(json.dumps(metadata), flush=True)


def inspect_bucket(origin):
    info = origin.get_bucket_info()
    matched = (gate.digest(str(info.owner.id).encode()) == OWNER_SHA
               and gate.digest(info.name.encode()) == BUCKET_SHA)
    proof = {"get_bucket_info": "allowed", "owner_and_bucket_match": matched}
    store("bucket-identity", proof)
    if not matched:
        raise ValueError("Bucket reported by OSS does not match the authorized owner and bucket")
    status = origin.get_bucket_versioning().status or "Unversioned"
    return {**proof, "get_bucket_versioning": "allowed", "status": status}


def preflight():
    from oss_upload import origin_bucket

    origin = origin_bucket()
    baseline = origin_snapshot(origin)
    store("before", baseline)
    result = inspect_bucket(origin)
    store("permissions", result)
    if result != PROOF:
        raise ValueError("Isolated writes require an unversioned OSS bucket")
    try:
        cdn = cdn_snapshot()
    except subprocess.CalledProcessError:
        print("::warning::Runner could not capture the public CDN baseline; OSS baseline was captured", flush=True)
    else:
        store("before", {**baseline, **cdn})
        if baseline["origin_sha256"] != cdn["cdn_sha256"]:
            raise ValueError("Public OSS and CDN snapshots differ; isolated writes blocked")


def readback():
    from oss_upload import origin_bucket

    origin = origin_snapshot(origin_bucket())
    store("after", origin)
    before = json.loads((EVIDENCE / "before.json").read_bytes())
    if any(before[key] != value for key, value in origin.items()):
        raise ValueError("Public OSS snapshot changed during isolated acceptance")
    print("Public OSS snapshot unchanged", flush=True)
    cdn = cdn_snapshot()
    store("after", {**origin, **cdn})
    if "cdn_sha256" in before and any(before[key] != value for key, value in cdn.items()):
        raise ValueError("Public CDN snapshot changed during isolated acceptance")
    if cdn["cdn_sha256"] != origin["origin_sha256"]:
        raise ValueError("Public OSS and CDN snapshots differ after isolated acceptance")
    print("Public CDN and OSS snapshots agree with the captured baseline", flush=True)

def known_installer(directory, version, expected, public_key):
    path = Path(directory) / gate.installer_name(version)
    image = path.read_bytes()
    signature = path.with_name(path.name + ".sig").read_text(encoding="ascii").strip()
    if gate.digest(image) != expected:
        raise ValueError(f"{version} Actions artifact is not the previously verified official build")
    gate.verify_signature(image, signature, public_key)
    return image, signature


def prepare(use_cdn):
    public_key = json.loads(Path("build.config.production.json").read_bytes())["app"]["updater"]["pubkey"]
    previous, _ = known_installer("official-old", OLD, OLD_SHA, public_key)
    target, signature = known_installer("official-target", TARGET, TARGET_SHA, public_key)
    file = gate.installer_name(TARGET)
    key = f"beta/candidates/validation/sha256-{TARGET_SHA}/{file}" if use_cdn else f"beta/v{TARGET}/{file}"
    installer_url = f"{gate.DOMESTIC_CDN}/{key}"
    manifest = gate.manifest_data(f"v{TARGET}", "TeamClu isolated acceptance", {
        gate.PLATFORM: {"signature": signature, "url": installer_url}}, "2026-12-13T00:00:00Z")
    raw = gate.json_bytes(manifest)
    sha = gate.digest(raw)
    manifest_key = gate.candidate_key(sha)
    manifest_url = f"{gate.DOMESTIC_CDN}/{manifest_key}"

    if use_cdn:
        from oss_upload import origin_bucket, upload_bucket

        proof = json.loads((EVIDENCE / "permissions.json").read_bytes())
        baseline = json.loads((EVIDENCE / "before.json").read_bytes())
        if proof != PROOF:
            raise ValueError("Isolated writes require successful read-only permission proof")
        origin = origin_bucket()
        now = origin_snapshot(origin)
        if any(baseline[key] != value for key, value in now.items()) or inspect_bucket(origin) != PROOF:
            raise ValueError("Scope changed after read-only preflight")
        if not (key.startswith("beta/candidates/validation/") and manifest_key.startswith("beta/candidates/")):
            raise ValueError("Write rejected outside the isolated candidate prefix")
        upload = upload_bucket()
        gate.put_immutable(origin, upload, key, target, "application/octet-stream")
        gate.put_immutable(origin, upload, manifest_key, raw, "application/json; charset=utf-8")
        if https_bytes(manifest_url) != raw:
            raise ValueError("Isolated candidate manifest read-back failed")

    actual = https_bytes(installer_url)
    if gate.digest(actual) != TARGET_SHA:
        raise ValueError("Actual HTTPS installer does not match the pinned official build")
    gate.verify_signature(actual, signature, public_key)
    CANDIDATE.mkdir(exist_ok=True)
    (CANDIDATE / "previous-setup.exe").write_bytes(previous)
    (CANDIDATE / "latest.json").write_bytes(raw)
    info = {"public_feed": PUBLIC, "candidate_url": manifest_url, "candidate_sha256": sha,
            "previous_version": OLD, "previous_installer_sha256": OLD_SHA, "version": TARGET,
            "installer_url": installer_url, "installer_sha256": TARGET_SHA,
            "validation_mode": "isolated-cdn" if use_cdn else "isolated-local"}
    (CANDIDATE / "candidate.json").write_bytes(gate.json_bytes(info))
    print(json.dumps(info), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("preflight", "readback", "cdn", "local"))
    operation = parser.parse_args().operation
    try:
        if operation == "preflight":
            preflight()
        elif operation == "readback":
            readback()
        else:
            prepare(operation == "cdn")
    except Exception as error:
        if getattr(error, "status", None) is not None:
            sys.exit(f"OSS request failed ({error.status}, {getattr(error, 'code', '')})")
        raise
