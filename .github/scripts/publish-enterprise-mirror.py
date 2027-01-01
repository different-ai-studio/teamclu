"""Publish an approved Linux amd64 mirror without changing its manifest digest."""
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path


PERSONAL = "registry.cn-hangzhou.aliyuncs.com"
ENTERPRISE = "teamclu-prod-registry.cn-hangzhou.cr.aliyuncs.com"
ENTERPRISE_VPC = "teamclu-prod-registry-vpc.cn-hangzhou.cr.aliyuncs.com"
SOURCE_HOSTS = {"docker.io", "ghcr.io", "quay.io", "public.ecr.aws", PERSONAL}
REPOSITORY = r"[a-z0-9][a-z0-9.-]*(?:/[a-z0-9][a-z0-9._-]*)+"
DIGEST = r"sha256:[0-9a-f]{64}"
NAME = r"[a-z0-9][a-z0-9-]*"


def validate_inventory(inventory):
    if not isinstance(inventory, dict) or not inventory:
        raise ValueError("Expected a non-empty mirror inventory")
    for name, spec in inventory.items():
        if not re.fullmatch(NAME, name) or set(spec) != {"source", "digest", "repository"}:
            raise ValueError(f"{name}: invalid mirror inventory entry")
        source, digest, repository = (spec[key] for key in ("source", "digest", "repository"))
        if not re.fullmatch(REPOSITORY, source) or source.split("/", 1)[0] not in SOURCE_HOSTS:
            raise ValueError(f"{name}: invalid source repository")
        if not re.fullmatch(DIGEST, digest) or not re.fullmatch("teamclu-" + NAME, repository):
            raise ValueError(f"{name}: invalid digest or destination repository")
        if source.startswith(PERSONAL + "/") and source != f"{PERSONAL}/teamclu/{repository}":
            raise ValueError(f"{name}: Personal source must be the archived destination repository")


def sha256(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def inspect(reference, *, config=False, allow_missing=False):
    flags = ["--config"] if config else []
    result = subprocess.run(
        ["skopeo", "inspect", "--raw", *flags, f"docker://{reference}"],
        capture_output=True,
        check=False,
    )
    if result.returncode:
        error = result.stderr.decode(errors="replace").strip()
        if allow_missing and "manifest unknown" in error.lower():
            return None
        raise RuntimeError(f"Skopeo inspection of {reference} failed: {error}")
    return result.stdout


def verify_image(repository, digest, tag_manifest=None):
    reference = f"{repository}@{digest}"
    manifest = inspect(reference)
    if sha256(manifest) != digest or (tag_manifest is not None and tag_manifest != manifest):
        raise ValueError(f"Exact manifest verification failed for {reference}")
    data = json.loads(manifest)
    if data.get("schemaVersion") != 2 or not isinstance(data.get("layers"), list):
        raise ValueError(f"Expected a single platform manifest for {reference}")
    expected_config = data["config"]["digest"]
    config = inspect(reference, config=True)
    metadata = json.loads(config)
    if sha256(config) != expected_config or (metadata.get("os"), metadata.get("architecture")) != ("linux", "amd64"):
        raise ValueError(f"Config digest or platform verification failed for {reference}")
    return expected_config


def publish_mirror(spec, *, verify_only):
    source, digest, repository = (spec[key] for key in ("source", "digest", "repository"))
    target = f"{ENTERPRISE}/teamclu/{repository}"
    tag = f"{target}:sha256-{digest.removeprefix('sha256:')}"
    before = inspect(tag, allow_missing=not verify_only)
    if before is None:
        verify_image(source, digest)
        subprocess.run(
            ["skopeo", "copy", "--preserve-digests", "--retry-times", "2",
             f"docker://{source}@{digest}", f"docker://{tag}"],
            check=True,
        )
    elif sha256(before) != digest:
        raise ValueError(f"Refusing to overwrite {tag}")
    config_digest = verify_image(target, digest, inspect(tag))
    return {
        "source": f"{source}@{digest}",
        "digest": digest,
        "image_ref": f"{ENTERPRISE_VPC}/teamclu/{repository}@{digest}",
        "config_digest": config_digest,
        "platform": "linux/amd64",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inventory", type=Path)
    parser.add_argument("--name")
    parser.add_argument("--publish", action="store_true")
    parser.add_argument("--metadata", type=Path)
    args = parser.parse_args()
    inventory = json.loads(args.inventory.read_text())
    validate_inventory(inventory)
    if args.name is None:
        if args.publish or args.metadata is not None:
            parser.error("Publishing and readback require an approved inventory entry")
        return
    if args.metadata is None or args.metadata.exists():
        parser.error("Readback requires a new metadata file")
    metadata = publish_mirror(inventory[args.name], verify_only=not args.publish)
    args.metadata.write_text(json.dumps(metadata, indent=2) + "\n")
    print(f"Verified {metadata['image_ref']}")


if __name__ == "__main__":
    main()
