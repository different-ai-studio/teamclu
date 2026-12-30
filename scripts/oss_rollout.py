#!/usr/bin/env python3
"""Manage staged desktop update rollouts for TeamClu domestic Beta (OSS).

Keeps `beta/latest.json` pinned to the stable release so legacy clients and
ineligible clients never see a canary candidate. Rollout-aware clients evaluate
`beta/rollout.json` alongside `beta/latest.json`.

Operations:
  bucket             Compute a device's deterministic rollout bucket (0..99).
  status             Print current stable version and rollout policy state.
  start-from-release Start a rollout from an accepted release-oss.yml candidate.
  start              Start a rollout from an already-uploaded beta/<tag>/latest.json.
  scale              Adjust rollout percentage and/or allowlists.
  pause              Pause an active rollout (new checks stay on stable).
  resume             Resume a paused rollout.
  abort              Abort a rollout (mark aborted or delete rollout.json).
  promote            Promote the rollout candidate to latest.json (and release page).
  confirm-rollout    Read back beta/rollout.json from CDN and verify exact match.
  confirm-promote    Read back beta/latest.json and beta/rollout.json from CDN.
  restore-rollout    Restore previous beta/rollout.json if CDN verification fails.
"""

import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from beta_windows_release import (  # noqa: E402
    DOMESTIC_CDN,
    PLATFORM as WINDOWS_PLATFORM,
    PREFIX,
    PUBLIC_MANIFEST,
    accepted_manifest,
    assert_domestic,
    checked_url,
    digest,
    https_bytes,
    installer_key,
    json_bytes,
    read_fragments,
    remote_bytes,
    version_key,
)

CHANNEL = f"{DOMESTIC_CDN}/{PREFIX}"
ROLLOUT_KEY = f"{PREFIX}/rollout.json"
ROLLOUT_URL = f"{DOMESTIC_CDN}/{ROLLOUT_KEY}"
PUBLIC_URL = f"{DOMESTIC_CDN}/{PUBLIC_MANIFEST}"
SHORT_CACHE = {"Cache-Control": "max-age=60, must-revalidate"}
JSON_CT = {"Content-Type": "application/json; charset=utf-8"}
VALID_STATUSES = ("rolling", "paused", "promoted", "aborted")
CLEAR_TOKENS = {"-", "clear", "none", "[]"}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def rollout_bucket(install_id: str, channel: str = CHANNEL) -> int:
    """Deterministic bucket in 0..99 matching apps/desktop/src/commands/updater.rs."""
    raw = f"{install_id}:{channel}".encode("utf-8")
    digest_bytes = hashlib.sha256(raw).digest()
    return int.from_bytes(digest_bytes[:8], "big") % 100


def parse_id_list(raw: str | None) -> list[str] | None:
    """Parse a comma/newline-separated ID list.

    Returns None when raw is empty/omitted (meaning "leave unchanged" on scale),
    [] when an explicit clear token is passed, or a deduplicated list of IDs.
    """
    if raw is None:
        return None
    stripped = raw.strip()
    if not stripped:
        return None
    if stripped.lower() in CLEAR_TOKENS:
        return []
    seen = set()
    items = []
    for part in re.split(r"[\s,]+", stripped):
        item = part.strip()
        if item and item.lower() not in seen:
            seen.add(item.lower())
            items.append(item)
    return items


def validate_percentage(value: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not (0 <= value <= 100):
        raise ValueError(f"Rollout percentage must be an integer between 0 and 100, got {value!r}")
    return value


def validate_candidate_manifest(candidate: dict) -> dict:
    if not isinstance(candidate, dict):
        raise ValueError("Candidate manifest must be a JSON object")
    version = candidate.get("version")
    if not isinstance(version, str) or not version.strip():
        raise ValueError("Candidate manifest is missing version")
    version_key(version)
    platforms = candidate.get("platforms")
    if not isinstance(platforms, dict) or not platforms:
        raise ValueError("Candidate manifest must include at least one platform")
    for plat, entry in platforms.items():
        if not isinstance(entry, dict):
            raise ValueError(f"Malformed platform entry for {plat}")
        url = entry.get("url")
        sig = entry.get("signature")
        if not isinstance(url, str) or not url.strip():
            raise ValueError(f"Missing download URL for platform {plat}")
        if not isinstance(sig, str) or not sig.strip():
            raise ValueError(f"Missing updater signature for platform {plat}")
        path = checked_url(url)
        if plat == WINDOWS_PLATFORM:
            segments = path.split("/")
            if len(segments) < 4 or not segments[-2].startswith("sha256-"):
                raise ValueError(
                    f"Windows rollout candidate must use a content-addressed sha256 URL: {url}"
                )
            embedded = segments[-2].removeprefix("sha256-")
            expected_path = f"/{installer_key(version, embedded)}"
            if path != expected_path:
                raise ValueError(f"Unexpected Windows rollout installer path: {url}")
    return candidate


def make_rollout_id(version: str, at: str) -> str:
    compact = re.sub(r"[^0-9A-Za-z]", "", at.split("+")[0])
    return f"{compact}-v{version}"


def make_audit_entry(
    *,
    action: str,
    actor: str,
    at: str,
    from_status: str | None,
    to_status: str | None,
    from_percentage: int | None,
    to_percentage: int | None,
    note: str = "",
) -> dict:
    entry = {
        "action": action,
        "at": at,
        "by": actor or "unknown",
        "from_status": from_status,
        "to_status": to_status,
        "from_percentage": from_percentage,
        "to_percentage": to_percentage,
    }
    if note.strip():
        entry["note"] = note.strip()
    return entry


def build_new_rollout(
    *,
    candidate: dict,
    stable_manifest: dict,
    percentage: int,
    allow_device_ids: list[str],
    allow_team_ids: list[str],
    actor: str,
    at: str,
    note: str = "",
    previous_policy: dict | None = None,
) -> dict:
    validate_candidate_manifest(candidate)
    pct = validate_percentage(percentage)
    cand_ver = candidate["version"]
    stable_ver = stable_manifest["version"]
    if version_key(cand_ver) <= version_key(stable_ver):
        raise ValueError(
            f"Rollout candidate {cand_ver} must be strictly newer than current stable {stable_ver}"
        )
    prev_status = previous_policy.get("status") if isinstance(previous_policy, dict) else None
    prev_pct = previous_policy.get("percentage") if isinstance(previous_policy, dict) else None
    return {
        "schema_version": 1,
        "status": "rolling",
        "rollout_id": make_rollout_id(cand_ver, at),
        "percentage": pct,
        "allow_device_ids": list(allow_device_ids),
        "allow_team_ids": list(allow_team_ids),
        "candidate": candidate,
        "updated_at": at,
        "updated_by": actor or "unknown",
        "history": [
            make_audit_entry(
                action="start",
                actor=actor,
                at=at,
                from_status=prev_status,
                to_status="rolling",
                from_percentage=prev_pct,
                to_percentage=pct,
                note=note,
            )
        ],
    }


def _check_expected_rollout(policy: dict | None, expected_rollout_id: str | None) -> dict:
    if not isinstance(policy, dict):
        raise ValueError("No rollout.json exists on OSS")
    if expected_rollout_id and policy.get("rollout_id") != expected_rollout_id.strip():
        raise ValueError(
            f"Active rollout_id is {policy.get('rollout_id')!r}, expected {expected_rollout_id!r}"
        )
    return policy


def _clone_policy(policy: dict) -> dict:
    return json.loads(json.dumps(policy))


def apply_scale(
    policy: dict,
    *,
    actor: str,
    at: str,
    percentage: int | None = None,
    allow_device_ids: list[str] | None = None,
    allow_team_ids: list[str] | None = None,
    note: str = "",
    expected_rollout_id: str | None = None,
) -> dict:
    policy = _check_expected_rollout(policy, expected_rollout_id)
    if policy.get("status") not in ("rolling", "paused"):
        raise ValueError(f"Cannot scale rollout in status {policy.get('status')!r}")
    if percentage is None and allow_device_ids is None and allow_team_ids is None:
        raise ValueError("Specify at least one of percentage, allow_device_ids, or allow_team_ids")

    updated = _clone_policy(policy)
    before_pct = int(updated.get("percentage", 0))
    after_pct = before_pct if percentage is None else validate_percentage(percentage)
    updated["percentage"] = after_pct
    if allow_device_ids is not None:
        updated["allow_device_ids"] = list(allow_device_ids)
    if allow_team_ids is not None:
        updated["allow_team_ids"] = list(allow_team_ids)
    updated["updated_at"] = at
    updated["updated_by"] = actor or "unknown"
    history = list(updated.get("history") or [])
    history.append(
        make_audit_entry(
            action="scale",
            actor=actor,
            at=at,
            from_status=policy.get("status"),
            to_status=updated["status"],
            from_percentage=before_pct,
            to_percentage=after_pct,
            note=note,
        )
    )
    updated["history"] = history
    return updated


def apply_pause(
    policy: dict,
    *,
    actor: str,
    at: str,
    note: str = "",
    expected_rollout_id: str | None = None,
) -> dict:
    policy = _check_expected_rollout(policy, expected_rollout_id)
    if policy.get("status") != "rolling":
        raise ValueError(f"Can only pause a rolling rollout, current status is {policy.get('status')!r}")
    updated = _clone_policy(policy)
    pct = int(updated.get("percentage", 0))
    updated["status"] = "paused"
    updated["updated_at"] = at
    updated["updated_by"] = actor or "unknown"
    history = list(updated.get("history") or [])
    history.append(
        make_audit_entry(
            action="pause",
            actor=actor,
            at=at,
            from_status="rolling",
            to_status="paused",
            from_percentage=pct,
            to_percentage=pct,
            note=note,
        )
    )
    updated["history"] = history
    return updated


def apply_resume(
    policy: dict,
    *,
    actor: str,
    at: str,
    percentage: int | None = None,
    note: str = "",
    expected_rollout_id: str | None = None,
) -> dict:
    policy = _check_expected_rollout(policy, expected_rollout_id)
    if policy.get("status") != "paused":
        raise ValueError(f"Can only resume a paused rollout, current status is {policy.get('status')!r}")
    updated = _clone_policy(policy)
    before_pct = int(updated.get("percentage", 0))
    after_pct = before_pct if percentage is None else validate_percentage(percentage)
    updated["status"] = "rolling"
    updated["percentage"] = after_pct
    updated["updated_at"] = at
    updated["updated_by"] = actor or "unknown"
    history = list(updated.get("history") or [])
    history.append(
        make_audit_entry(
            action="resume",
            actor=actor,
            at=at,
            from_status="paused",
            to_status="rolling",
            from_percentage=before_pct,
            to_percentage=after_pct,
            note=note,
        )
    )
    updated["history"] = history
    return updated


def apply_abort(
    policy: dict,
    *,
    actor: str,
    at: str,
    note: str = "",
    expected_rollout_id: str | None = None,
) -> dict:
    policy = _check_expected_rollout(policy, expected_rollout_id)
    if policy.get("status") not in ("rolling", "paused"):
        raise ValueError(f"Cannot abort rollout in status {policy.get('status')!r}")
    updated = _clone_policy(policy)
    before_status = updated["status"]
    before_pct = int(updated.get("percentage", 0))
    updated["status"] = "aborted"
    updated["percentage"] = 0
    updated["updated_at"] = at
    updated["updated_by"] = actor or "unknown"
    history = list(updated.get("history") or [])
    history.append(
        make_audit_entry(
            action="abort",
            actor=actor,
            at=at,
            from_status=before_status,
            to_status="aborted",
            from_percentage=before_pct,
            to_percentage=0,
            note=note,
        )
    )
    updated["history"] = history
    return updated


def apply_promote(
    policy: dict,
    stable_manifest: dict,
    *,
    actor: str,
    at: str,
    note: str = "",
    force: bool = False,
    expected_rollout_id: str | None = None,
) -> dict:
    policy = _check_expected_rollout(policy, expected_rollout_id)
    allowed = ("rolling", "paused") if force else ("rolling",)
    if policy.get("status") not in allowed:
        raise ValueError(
            f"Cannot promote rollout in status {policy.get('status')!r} (expected {', '.join(allowed)})"
        )
    candidate = validate_candidate_manifest(policy.get("candidate"))
    if version_key(candidate["version"]) <= version_key(stable_manifest["version"]):
        raise ValueError(
            f"Refusing to promote candidate {candidate['version']} over stable {stable_manifest['version']}"
        )
    updated = _clone_policy(policy)
    before_status = updated["status"]
    before_pct = int(updated.get("percentage", 0))
    updated["status"] = "promoted"
    updated["percentage"] = 100
    updated["updated_at"] = at
    updated["updated_by"] = actor or "unknown"
    history = list(updated.get("history") or [])
    history.append(
        make_audit_entry(
            action="promote",
            actor=actor,
            at=at,
            from_status=before_status,
            to_status="promoted",
            from_percentage=before_pct,
            to_percentage=100,
            note=note,
        )
    )
    updated["history"] = history
    return updated


def read_optional_object(bucket, key: str) -> bytes | None:
    try:
        return remote_bytes(bucket, key)
    except Exception as error:
        if getattr(error, "status", None) == 404 or getattr(error, "code", None) == "NoSuchKey":
            return None
        raise


def write_state_backup(state_dir: Path, before_rollout: bytes | None, after_rollout: bytes | None,
                       before_latest: bytes | None = None, after_latest: bytes | None = None) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    if before_rollout is None:
        (state_dir / "previous-rollout.absent").write_text("true\n", encoding="utf-8")
        (state_dir / "previous-rollout.json").unlink(missing_ok=True)
    else:
        (state_dir / "previous-rollout.json").write_bytes(before_rollout)
        (state_dir / "previous-rollout.absent").unlink(missing_ok=True)

    if after_rollout is None:
        (state_dir / "rollout.deleted").write_text("true\n", encoding="utf-8")
        (state_dir / "rollout.json").unlink(missing_ok=True)
        (state_dir / "rollout-attempt").write_text("deleted", encoding="utf-8")
    else:
        (state_dir / "rollout.json").write_bytes(after_rollout)
        (state_dir / "rollout.deleted").unlink(missing_ok=True)
        (state_dir / "rollout-attempt").write_text(digest(after_rollout), encoding="utf-8")

    if before_latest is not None:
        (state_dir / "previous-latest.json").write_bytes(before_latest)
    if after_latest is not None:
        (state_dir / "latest.json").write_bytes(after_latest)


def confirm_cdn_bytes(url: str, expected: bytes | None, label: str, attempts: int = 10, delay: int = 8) -> None:
    for attempt in range(attempts):
        if expected is None:
            result = subprocess.run(
                [
                    "curl", "--silent", "--output", os.devnull, "--write-out", "%{http_code}",
                    "--proto", "=https", "--connect-timeout", "12", "--max-time", "30", url,
                ],
                text=True,
                capture_output=True,
            )
            if result.returncode == 0 and result.stdout.strip() == "404":
                print(f"{label} CDN confirmed absent (404)")
                return
        else:
            try:
                observed = https_bytes(url)
            except subprocess.CalledProcessError:
                if attempt == attempts - 1:
                    raise
            else:
                if observed == expected:
                    print(f"{label} CDN matches expected SHA-256 {digest(expected)}")
                    return
        if attempt != attempts - 1:
            time.sleep(delay)
    raise RuntimeError(f"{label} CDN did not converge to expected state after refresh ({url})")


def restore_rollout(state_dir: Path, source, destination) -> tuple[bool, bool]:
    """Restore beta/rollout.json after a failed publish/refresh.

    Returns (restored, deleted_now).
    """
    attempt_path = state_dir / "rollout-attempt"
    if not attempt_path.exists():
        return False, False
    expected_attempt = attempt_path.read_text(encoding="utf-8").strip()
    current = read_optional_object(source, ROLLOUT_KEY)
    if expected_attempt == "deleted":
        if current is not None:
            return False, False
    else:
        if current is None or digest(current) != expected_attempt:
            raise ValueError("Active rollout.json changed concurrently; refusing to restore")

    if (state_dir / "previous-rollout.absent").exists():
        if current is not None:
            destination.delete_object(ROLLOUT_KEY)
        print("Removed beta/rollout.json to restore absent state")
        return True, True

    before = (state_dir / "previous-rollout.json").read_bytes()
    destination.put_object(ROLLOUT_KEY, before, headers={**SHORT_CACHE, **JSON_CT})
    if read_optional_object(source, ROLLOUT_KEY) != before:
        raise ValueError("Origin did not read back restored beta/rollout.json")
    print(f"Restored previous beta/rollout.json {digest(before)}")
    return True, False


def write_step_summary(markdown: str) -> None:
    print(markdown)
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as handle:
            handle.write(markdown + "\n")


def format_audit_summary(action: str, before: dict | None, after: dict | None, *, stable_version: str) -> str:
    b_status = before.get("status") if isinstance(before, dict) else "none"
    b_pct = before.get("percentage") if isinstance(before, dict) else "-"
    a_status = after.get("status") if isinstance(after, dict) else "deleted"
    a_pct = after.get("percentage") if isinstance(after, dict) else "-"
    rollout_id = (after or before or {}).get("rollout_id", "-")
    cand_ver = ((after or before or {}).get("candidate") or {}).get("version", "-")
    actor = (after or {}).get("updated_by") or os.environ.get("GITHUB_ACTOR") or "local"
    at = (after or {}).get("updated_at") or now_iso()
    devices = (after or {}).get("allow_device_ids") or []
    teams = (after or {}).get("allow_team_ids") or []
    lines = [
        f"### Desktop Beta Rollout: `{action}`",
        "",
        "| Field | Value |",
        "| --- | --- |",
        f"| Operator | `{actor}` |",
        f"| Time (UTC) | `{at}` |",
        f"| Rollout ID | `{rollout_id}` |",
        f"| Stable (`latest.json`) | `{stable_version}` |",
        f"| Candidate | `{cand_ver}` |",
        f"| Status | `{b_status}` -> `{a_status}` |",
        f"| Percentage | `{b_pct}%` -> `{a_pct}%` |",
        f"| Allow devices | `{len(devices)}` |",
        f"| Allow teams | `{len(teams)}` |",
    ]
    if action in ("pause", "abort"):
        lines.append("")
        lines.append(
            "> Note: Pausing or aborting only stops clients that have not upgraded yet. "
            "Machines already on the candidate version will not auto-downgrade; publish a "
            "higher hotfix version or reinstall manually if rollback is required."
        )
    return "\n".join(lines)


def _load_publish_module():
    spec = importlib.util.spec_from_file_location("publish_oss_release", SCRIPTS_DIR / "publish-oss-release.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _write_github_output(values: dict[str, str]) -> None:
    out_path = os.environ.get("GITHUB_OUTPUT")
    if not out_path:
        return
    with open(out_path, "a", encoding="utf-8") as handle:
        for key, value in values.items():
            handle.write(f"{key}={value}\n")


def cmd_start_from_release(args) -> int:
    assert_domestic()
    from oss_upload import origin_bucket, upload_bucket

    tag = os.environ["TAG"]
    version = tag.removeprefix("v")
    app_name = os.environ["APP_NAME"]
    product_name = os.environ.get("APP_PRODUCT_NAME") or app_name
    app_slug = os.environ["APP_SLUG"]

    with open("build.config.json", encoding="utf-8") as f:
        build_config = json.load(f)
    scheme = (build_config.get("app") or {}).get("scheme") or "teamclu"

    platforms, downloads, amuxd_downloads = read_fragments()
    if not platforms:
        raise ValueError("No updater fragments found — nothing to publish")
    mismatched = [d["filename"] for d in downloads if version not in d.get("filename", "")]
    if mismatched:
        raise ValueError(f"Installer filename(s) do not carry version {version!r}: {mismatched}")

    source = origin_bucket()
    candidate_raw, _info = accepted_manifest(
        args.directory, args.proof, source, tag, app_name, platforms, downloads
    )
    candidate = json.loads(candidate_raw)
    stable = json.loads(remote_bytes(source, PUBLIC_MANIFEST))

    before_rollout_raw = read_optional_object(source, ROLLOUT_KEY)
    before_rollout = json.loads(before_rollout_raw) if before_rollout_raw else None

    actor = args.actor or os.environ.get("GITHUB_ACTOR") or "github-actions"
    at = now_iso()
    policy = build_new_rollout(
        candidate=candidate,
        stable_manifest=stable,
        percentage=args.percentage,
        allow_device_ids=parse_id_list(args.allow_device_ids) or [],
        allow_team_ids=parse_id_list(args.allow_team_ids) or [],
        actor=actor,
        at=at,
        note=args.note or f"Started via release-oss.yml for {tag}",
        previous_policy=before_rollout,
    )
    policy_raw = json_bytes(policy)

    bundle = {
        "tag": tag,
        "version": version,
        "pub_date": candidate["pub_date"],
        "app_name": app_name,
        "product_name": product_name,
        "app_slug": app_slug,
        "scheme": scheme,
        "candidate_sha256": digest(candidate_raw),
        "downloads": downloads,
        "amuxd_downloads": amuxd_downloads,
    }

    destination = upload_bucket()
    destination.put_object(f"{PREFIX}/{tag}/latest.json", candidate_raw, headers=JSON_CT)
    destination.put_object(f"{PREFIX}/{tag}/release-bundle.json", json_bytes(bundle), headers=JSON_CT)
    write_state_backup(args.directory, before_rollout_raw, policy_raw)
    destination.put_object(ROLLOUT_KEY, policy_raw, headers={**SHORT_CACHE, **JSON_CT})

    write_step_summary(format_audit_summary("start", before_rollout, policy, stable_version=stable["version"]))
    return 0


def cmd_status(_args) -> int:
    from oss_upload import origin_bucket

    source = origin_bucket()
    stable = json.loads(remote_bytes(source, PUBLIC_MANIFEST))
    raw = read_optional_object(source, ROLLOUT_KEY)
    policy = json.loads(raw) if raw else None
    summary = {
        "channel": CHANNEL,
        "stable_version": stable.get("version"),
        "rollout": policy,
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    write_step_summary(format_audit_summary("status", policy, policy, stable_version=stable.get("version", "-")))
    return 0


def cmd_start(args) -> int:
    from oss_upload import origin_bucket, upload_bucket

    tag = args.tag if args.tag.startswith("v") else f"v{args.tag}"
    source, destination = origin_bucket(), upload_bucket()
    stable = json.loads(remote_bytes(source, PUBLIC_MANIFEST))
    candidate_raw = read_optional_object(source, f"{PREFIX}/{tag}/latest.json")
    if candidate_raw is None:
        raise ValueError(f"Versioned manifest {PREFIX}/{tag}/latest.json does not exist on OSS")
    candidate = json.loads(candidate_raw)
    before_raw = read_optional_object(source, ROLLOUT_KEY)
    before = json.loads(before_raw) if before_raw else None

    actor = args.actor or os.environ.get("GITHUB_ACTOR") or "local"
    at = now_iso()
    policy = build_new_rollout(
        candidate=candidate,
        stable_manifest=stable,
        percentage=args.percentage,
        allow_device_ids=parse_id_list(args.allow_device_ids) or [],
        allow_team_ids=parse_id_list(args.allow_team_ids) or [],
        actor=actor,
        at=at,
        note=args.note,
        previous_policy=before,
    )
    policy_raw = json_bytes(policy)
    write_state_backup(args.state_dir, before_raw, policy_raw)
    destination.put_object(ROLLOUT_KEY, policy_raw, headers={**SHORT_CACHE, **JSON_CT})
    write_step_summary(format_audit_summary("start", before, policy, stable_version=stable["version"]))
    return 0


def cmd_mutate(args, action: str) -> int:
    from oss_upload import origin_bucket, upload_bucket

    source, destination = origin_bucket(), upload_bucket()
    stable = json.loads(remote_bytes(source, PUBLIC_MANIFEST))
    before_raw = read_optional_object(source, ROLLOUT_KEY)
    before = json.loads(before_raw) if before_raw else None
    actor = args.actor or os.environ.get("GITHUB_ACTOR") or "local"
    at = now_iso()

    if action == "scale":
        after = apply_scale(
            before,
            actor=actor,
            at=at,
            percentage=args.percentage,
            allow_device_ids=parse_id_list(args.allow_device_ids),
            allow_team_ids=parse_id_list(args.allow_team_ids),
            note=args.note,
            expected_rollout_id=args.expected_rollout_id,
        )
    elif action == "pause":
        after = apply_pause(
            before, actor=actor, at=at, note=args.note, expected_rollout_id=args.expected_rollout_id
        )
    elif action == "resume":
        after = apply_resume(
            before,
            actor=actor,
            at=at,
            percentage=args.percentage,
            note=args.note,
            expected_rollout_id=args.expected_rollout_id,
        )
    elif action == "abort":
        after = apply_abort(
            before, actor=actor, at=at, note=args.note, expected_rollout_id=args.expected_rollout_id
        )
    else:
        raise ValueError(f"Unsupported action: {action}")

    if action == "abort" and args.delete:
        write_state_backup(args.state_dir, before_raw, None)
        destination.delete_object(ROLLOUT_KEY)
        write_step_summary(format_audit_summary("abort (delete)", before, None, stable_version=stable["version"]))
        return 0

    after_raw = json_bytes(after)
    write_state_backup(args.state_dir, before_raw, after_raw)
    destination.put_object(ROLLOUT_KEY, after_raw, headers={**SHORT_CACHE, **JSON_CT})
    write_step_summary(format_audit_summary(action, before, after, stable_version=stable["version"]))
    return 0


def cmd_promote(args) -> int:
    from oss_upload import origin_bucket, upload_bucket

    source, destination = origin_bucket(), upload_bucket()
    stable_raw = remote_bytes(source, PUBLIC_MANIFEST)
    stable = json.loads(stable_raw)
    before_raw = read_optional_object(source, ROLLOUT_KEY)
    before = json.loads(before_raw) if before_raw else None
    actor = args.actor or os.environ.get("GITHUB_ACTOR") or "local"
    at = now_iso()

    after = apply_promote(
        before,
        stable,
        actor=actor,
        at=at,
        note=args.note,
        force=args.force,
        expected_rollout_id=args.expected_rollout_id,
    )
    candidate = after["candidate"]
    version = candidate["version"]
    tag = f"v{version}"
    candidate_raw = json_bytes(candidate)
    after_raw = json_bytes(after)

    write_state_backup(args.state_dir, before_raw, after_raw, before_latest=stable_raw, after_latest=candidate_raw)

    bundle_raw = read_optional_object(source, f"{PREFIX}/{tag}/release-bundle.json")
    promoted_site = False
    if bundle_raw is not None:
        bundle = json.loads(bundle_raw)
        publish_mod = _load_publish_module()
        build_config = {}
        if os.path.isfile("build.config.json"):
            with open("build.config.json", encoding="utf-8") as f:
                build_config = json.load(f)
        page_cfg = {}
        if os.path.isfile("brand-page.json"):
            with open("brand-page.json", encoding="utf-8") as f:
                page_cfg = json.load(f) or {}
        publish_mod.publish_release_site(
            destination,
            tag=tag,
            version=version,
            prefix=PREFIX,
            cdn=DOMESTIC_CDN,
            app_name=bundle.get("app_name") or "TeamClu",
            product_name=bundle.get("product_name") or bundle.get("app_name") or "TeamClu",
            app_slug=bundle.get("app_slug") or "teamclu",
            scheme=bundle.get("scheme") or "teamclu",
            build_config=build_config,
            page_cfg=page_cfg,
            public_manifest=candidate_raw,
            pub_date=bundle.get("pub_date") or candidate.get("pub_date") or at,
            downloads=bundle.get("downloads") or [],
            amuxd_downloads=bundle.get("amuxd_downloads") or [],
            write_latest_json=False,
        )
        promoted_site = True
    else:
        destination.put_object(
            f"{PREFIX}/latest.txt",
            version.encode("utf-8"),
            headers={**SHORT_CACHE, "Content-Type": "text/plain; charset=utf-8"},
        )

    # Commit point: promote latest.json first, then mark rollout.json promoted.
    destination.put_object(PUBLIC_MANIFEST, candidate_raw, headers={**SHORT_CACHE, **JSON_CT})
    destination.put_object(ROLLOUT_KEY, after_raw, headers={**SHORT_CACHE, **JSON_CT})

    _write_github_output({
        "promoted_site": str(promoted_site).lower(),
        "tag": tag,
        "version": version,
    })
    write_step_summary(format_audit_summary("promote", before, after, stable_version=version))
    return 0


def cmd_confirm_rollout(args) -> int:
    if (args.state_dir / "rollout.deleted").exists():
        confirm_cdn_bytes(ROLLOUT_URL, None, "Rollout policy")
    else:
        expected = (args.state_dir / "rollout.json").read_bytes()
        confirm_cdn_bytes(ROLLOUT_URL, expected, "Rollout policy")
    return 0


def cmd_confirm_promote(args) -> int:
    expected_latest = (args.state_dir / "latest.json").read_bytes()
    expected_rollout = (args.state_dir / "rollout.json").read_bytes()
    confirm_cdn_bytes(PUBLIC_URL, expected_latest, "Public Beta latest.json")
    confirm_cdn_bytes(ROLLOUT_URL, expected_rollout, "Rollout policy")
    return 0


def cmd_restore_rollout(args) -> int:
    from oss_upload import origin_bucket, upload_bucket

    restored, deleted = restore_rollout(args.state_dir, origin_bucket(), upload_bucket())
    _write_github_output({
        "restored": str(restored).lower(),
        "deleted": str(deleted).lower(),
    })
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_bucket = sub.add_parser("bucket", help="Compute deterministic rollout bucket (0..99)")
    p_bucket.add_argument("--device-id", required=True)
    p_bucket.add_argument("--channel", default=CHANNEL)

    sub.add_parser("status", help="Inspect current stable manifest and rollout policy")

    p_sfr = sub.add_parser("start-from-release", help="Start rollout from accepted release-oss candidate")
    p_sfr.add_argument("--directory", type=Path, default=Path("candidate"))
    p_sfr.add_argument("--proof", type=Path, default=Path("upgrade-proof/upgrade-results.json"))
    p_sfr.add_argument("--percentage", type=int, default=0)
    p_sfr.add_argument("--allow-device-ids", default="")
    p_sfr.add_argument("--allow-team-ids", default="")
    p_sfr.add_argument("--actor", default="")
    p_sfr.add_argument("--note", default="")

    p_start = sub.add_parser("start", help="Start rollout from an uploaded beta/<tag>/latest.json")
    p_start.add_argument("--tag", required=True)
    p_start.add_argument("--percentage", type=int, default=0)
    p_start.add_argument("--allow-device-ids", default="")
    p_start.add_argument("--allow-team-ids", default="")
    p_start.add_argument("--actor", default="")
    p_start.add_argument("--note", default="")
    p_start.add_argument("--state-dir", type=Path, default=Path("rollout-state"))

    p_scale = sub.add_parser("scale", help="Update rollout percentage and/or allowlists")
    p_scale.add_argument("--percentage", type=int, default=None)
    p_scale.add_argument("--allow-device-ids", default=None)
    p_scale.add_argument("--allow-team-ids", default=None)
    p_scale.add_argument("--expected-rollout-id", default=None)
    p_scale.add_argument("--actor", default="")
    p_scale.add_argument("--note", default="")
    p_scale.add_argument("--state-dir", type=Path, default=Path("rollout-state"))

    p_pause = sub.add_parser("pause", help="Pause an active rollout")
    p_pause.add_argument("--expected-rollout-id", default=None)
    p_pause.add_argument("--actor", default="")
    p_pause.add_argument("--note", default="")
    p_pause.add_argument("--state-dir", type=Path, default=Path("rollout-state"))

    p_resume = sub.add_parser("resume", help="Resume a paused rollout")
    p_resume.add_argument("--percentage", type=int, default=None)
    p_resume.add_argument("--expected-rollout-id", default=None)
    p_resume.add_argument("--actor", default="")
    p_resume.add_argument("--note", default="")
    p_resume.add_argument("--state-dir", type=Path, default=Path("rollout-state"))

    p_abort = sub.add_parser("abort", help="Abort an active or paused rollout")
    p_abort.add_argument("--delete", action="store_true", help="Delete rollout.json instead of marking status=aborted")
    p_abort.add_argument("--expected-rollout-id", default=None)
    p_abort.add_argument("--actor", default="")
    p_abort.add_argument("--note", default="")
    p_abort.add_argument("--state-dir", type=Path, default=Path("rollout-state"))

    p_promote = sub.add_parser("promote", help="Promote active rollout candidate to latest.json")
    p_promote.add_argument("--force", action="store_true", help="Allow promoting a paused rollout")
    p_promote.add_argument("--expected-rollout-id", default=None)
    p_promote.add_argument("--actor", default="")
    p_promote.add_argument("--note", default="")
    p_promote.add_argument("--state-dir", type=Path, default=Path("rollout-state"))

    p_cr = sub.add_parser("confirm-rollout", help="Read back beta/rollout.json from CDN")
    p_cr.add_argument("--state-dir", type=Path, default=Path("rollout-state"))

    p_cp = sub.add_parser("confirm-promote", help="Read back beta/latest.json and beta/rollout.json from CDN")
    p_cp.add_argument("--state-dir", type=Path, default=Path("rollout-state"))

    p_rr = sub.add_parser("restore-rollout", help="Restore previous beta/rollout.json on failure")
    p_rr.add_argument("--state-dir", type=Path, default=Path("rollout-state"))

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "bucket":
        print(rollout_bucket(args.device_id, args.channel))
        return 0
    if args.command == "status":
        return cmd_status(args)
    if args.command == "start-from-release":
        return cmd_start_from_release(args)
    if args.command == "start":
        return cmd_start(args)
    if args.command in ("scale", "pause", "resume", "abort"):
        return cmd_mutate(args, args.command)
    if args.command == "promote":
        return cmd_promote(args)
    if args.command == "confirm-rollout":
        return cmd_confirm_rollout(args)
    if args.command == "confirm-promote":
        return cmd_confirm_promote(args)
    if args.command == "restore-rollout":
        return cmd_restore_rollout(args)
    parser.error(f"Unknown command: {args.command}")
    return 2


if __name__ == "__main__":
    sys.exit(main())
