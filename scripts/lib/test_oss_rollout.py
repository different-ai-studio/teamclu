"""Unit tests for TeamClu domestic Beta staged rollout control (scripts/oss_rollout.py)."""
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
import beta_windows_release as gate
import oss_rollout as rollout

STABLE_VER = "0.4.1-beta.144"
CAND_VER = "0.4.1-beta.145"
CAND_TAG = f"v{CAND_VER}"
WIN_DATA = b"signed windows canary bytes"
WIN_SHA = gate.digest(WIN_DATA)
WIN_URL = f"{gate.DOMESTIC_CDN}/{gate.installer_key(CAND_VER, WIN_SHA)}"
MAC_URL = f"{gate.DOMESTIC_CDN}/beta/{CAND_TAG}/teamclu_{CAND_TAG}_aarch64.app.tar.gz"


class OssError(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


class FakeBucket:
    def __init__(self, items=None):
        self.objects = dict(items or {})
        self.writes = []
        self.deletes = []

    def get_object(self, key):
        if key not in self.objects:
            raise OssError(404, "NoSuchKey")
        return types.SimpleNamespace(read=lambda: self.objects[key])

    def put_object(self, key, data, headers=None):
        self.objects[key] = data
        self.writes.append(key)

    def put_object_from_file(self, key, filename, headers=None):
        self.objects[key] = Path(filename).read_bytes()
        self.writes.append(key)

    def delete_object(self, key):
        self.objects.pop(key, None)
        self.deletes.append(key)


def sample_stable():
    return {
        "version": STABLE_VER,
        "notes": f"TeamClu v{STABLE_VER}",
        "pub_date": "2026-12-28T00:00:00+00:00",
        "platforms": {
            "windows-x86_64": {
                "signature": "sig-stable-win",
                "url": f"{gate.DOMESTIC_CDN}/{gate.installer_key(STABLE_VER, gate.digest(b'old'))}",
            }
        },
    }


def sample_candidate():
    return {
        "version": CAND_VER,
        "notes": f"TeamClu {CAND_TAG}",
        "pub_date": "2026-12-29T00:00:00+00:00",
        "platforms": {
            "windows-x86_64": {"signature": "sig-win", "url": WIN_URL},
            "darwin-aarch64": {"signature": "sig-mac", "url": MAC_URL},
        },
    }


class RolloutLogicTest(unittest.TestCase):
    def test_bucket_matches_rust_golden_vector_and_is_monotonic(self):
        # Must match commands::updater::rollout_tests::rollout_bucket_is_deterministic_and_monotonic
        self.assertEqual(
            rollout.rollout_bucket("cbeb25f1-bbf8-595d-9d0a-7f32278ddb7c", rollout.CHANNEL),
            97,
        )
        hit_10 = [f"dev-{i}" for i in range(200) if rollout.rollout_bucket(f"dev-{i}") < 10]
        self.assertTrue(hit_10)
        for dev in hit_10:
            self.assertLess(rollout.rollout_bucket(dev), 30)

    def test_parse_id_list_handles_blank_clear_and_deduplication(self):
        self.assertIsNone(rollout.parse_id_list(None))
        self.assertIsNone(rollout.parse_id_list("   "))
        self.assertEqual(rollout.parse_id_list("clear"), [])
        self.assertEqual(rollout.parse_id_list("-"), [])
        self.assertEqual(
            rollout.parse_id_list("dev-1, DEV-1\ndev-2 ,  "),
            ["dev-1", "dev-2"],
        )

    def test_start_rejects_older_or_non_content_addressed_candidate(self):
        stable = sample_stable()
        cand = sample_candidate()

        # Equal or older version refused.
        old_cand = dict(cand, version=STABLE_VER)
        old_cand["platforms"] = {
            "darwin-aarch64": {"signature": "s", "url": MAC_URL}
        }
        with self.assertRaisesRegex(ValueError, "strictly newer"):
            rollout.build_new_rollout(
                candidate=old_cand,
                stable_manifest=stable,
                percentage=0,
                allow_device_ids=[],
                allow_team_ids=[],
                actor="alice",
                at="2026-12-29T09:00:00+00:00",
            )

        # Windows candidate without sha256 content-addressed URL refused.
        bad_win = json.loads(json.dumps(cand))
        bad_win["platforms"]["windows-x86_64"]["url"] = (
            f"{gate.DOMESTIC_CDN}/beta/{CAND_TAG}/TeamClu_{CAND_VER}_x64-setup.exe"
        )
        with self.assertRaisesRegex(ValueError, "content-addressed"):
            rollout.build_new_rollout(
                candidate=bad_win,
                stable_manifest=stable,
                percentage=0,
                allow_device_ids=[],
                allow_team_ids=[],
                actor="alice",
                at="2026-12-29T09:00:00+00:00",
            )

        # Out-of-range percentage refused.
        with self.assertRaisesRegex(ValueError, "between 0 and 100"):
            rollout.build_new_rollout(
                candidate=cand,
                stable_manifest=stable,
                percentage=101,
                allow_device_ids=[],
                allow_team_ids=[],
                actor="alice",
                at="2026-12-29T09:00:00+00:00",
            )

    def test_full_lifecycle_start_scale_pause_resume_promote_records_audit_history(self):
        stable = sample_stable()
        cand = sample_candidate()

        p0 = rollout.build_new_rollout(
            candidate=cand,
            stable_manifest=stable,
            percentage=0,
            allow_device_ids=["dev-internal"],
            allow_team_ids=["team-internal"],
            actor="alice",
            at="2026-12-29T09:00:00+00:00",
            note="internal canary",
        )
        self.assertEqual(p0["status"], "rolling")
        self.assertEqual(p0["percentage"], 0)
        self.assertEqual(p0["allow_device_ids"], ["dev-internal"])
        self.assertEqual(p0["allow_team_ids"], ["team-internal"])

        # Scale percentage only -> keeps existing allowlists!
        p1 = rollout.apply_scale(
            p0,
            actor="bob",
            at="2026-12-29T10:00:00+00:00",
            percentage=10,
            allow_device_ids=None,
            allow_team_ids=None,
            note="10% ramp",
        )
        self.assertEqual(p1["percentage"], 10)
        self.assertEqual(p1["allow_device_ids"], ["dev-internal"])
        self.assertEqual(p1["allow_team_ids"], ["team-internal"])
        self.assertEqual(p1["history"][-1]["from_percentage"], 0)
        self.assertEqual(p1["history"][-1]["to_percentage"], 10)
        self.assertEqual(p1["history"][-1]["by"], "bob")

        # Pause keeps percentage and blocks promote without --force.
        p2 = rollout.apply_pause(p1, actor="carol", at="2026-12-29T11:00:00+00:00")
        self.assertEqual(p2["status"], "paused")
        self.assertEqual(p2["percentage"], 10)
        with self.assertRaisesRegex(ValueError, "Cannot promote"):
            rollout.apply_promote(p2, stable, actor="carol", at="2026-12-29T11:05:00+00:00")

        # Resume back to rolling at 30%.
        p3 = rollout.apply_resume(p2, actor="carol", at="2026-12-29T12:00:00+00:00", percentage=30)
        self.assertEqual(p3["status"], "rolling")
        self.assertEqual(p3["percentage"], 30)

        # Promote marks status=promoted and percentage=100.
        p4 = rollout.apply_promote(p3, stable, actor="dave", at="2026-12-29T13:00:00+00:00")
        self.assertEqual(p4["status"], "promoted")
        self.assertEqual(p4["percentage"], 100)
        self.assertEqual([h["action"] for h in p4["history"]], ["start", "scale", "pause", "resume", "promote"])

        # Cannot abort or scale after promote.
        with self.assertRaisesRegex(ValueError, "Cannot abort"):
            rollout.apply_abort(p4, actor="dave", at="2026-12-29T14:00:00+00:00")

    def test_abort_marks_aborted_and_zeros_percentage(self):
        p0 = rollout.build_new_rollout(
            candidate=sample_candidate(),
            stable_manifest=sample_stable(),
            percentage=25,
            allow_device_ids=[],
            allow_team_ids=[],
            actor="alice",
            at="2026-12-29T09:00:00+00:00",
        )
        aborted = rollout.apply_abort(p0, actor="bob", at="2026-12-29T09:30:00+00:00", note="crash spike")
        self.assertEqual(aborted["status"], "aborted")
        self.assertEqual(aborted["percentage"], 0)
        self.assertEqual(aborted["history"][-1]["from_percentage"], 25)
        self.assertEqual(aborted["history"][-1]["to_percentage"], 0)

    def test_expected_rollout_id_guard_blocks_stale_mutation(self):
        p0 = rollout.build_new_rollout(
            candidate=sample_candidate(),
            stable_manifest=sample_stable(),
            percentage=10,
            allow_device_ids=[],
            allow_team_ids=[],
            actor="alice",
            at="2026-12-29T09:00:00+00:00",
        )
        with self.assertRaisesRegex(ValueError, "Active rollout_id"):
            rollout.apply_pause(
                p0,
                actor="bob",
                at="2026-12-29T09:05:00+00:00",
                expected_rollout_id="wrong-id",
            )

    def test_cli_start_scale_abort_and_restore_against_fake_bucket(self):
        stable = sample_stable()
        cand = sample_candidate()
        bucket = FakeBucket({
            gate.PUBLIC_MANIFEST: gate.json_bytes(stable),
            f"beta/{CAND_TAG}/latest.json": gate.json_bytes(cand),
        })
        stub_upload = types.SimpleNamespace(origin_bucket=lambda: bucket, upload_bucket=lambda: bucket)

        with tempfile.TemporaryDirectory() as work, patch.dict(sys.modules, {"oss_upload": stub_upload, "oss2": types.SimpleNamespace()}):
            state_dir = Path(work) / "state"
            # Start rollout -> latest.json untouched!
            rc = rollout.main([
                "start", "--tag", CAND_TAG, "--percentage", "0",
                "--allow-device-ids", "dev-1", "--actor", "alice",
                "--state-dir", str(state_dir),
            ])
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(bucket.objects[gate.PUBLIC_MANIFEST])["version"], STABLE_VER)
            published = json.loads(bucket.objects[rollout.ROLLOUT_KEY])
            self.assertEqual(published["status"], "rolling")
            self.assertEqual(published["candidate"]["version"], CAND_VER)

            # Restore when absent before -> deletes rollout.json.
            restored, deleted = rollout.restore_rollout(state_dir, bucket, bucket)
            self.assertTrue(restored)
            self.assertTrue(deleted)
            self.assertNotIn(rollout.ROLLOUT_KEY, bucket.objects)

            # Start again, then scale, then restore back to start snapshot.
            rollout.main(["start", "--tag", CAND_TAG, "--percentage", "0", "--actor", "alice", "--state-dir", str(state_dir)])
            before_scale = bucket.objects[rollout.ROLLOUT_KEY]
            rollout.main(["scale", "--percentage", "20", "--actor", "bob", "--state-dir", str(state_dir)])
            self.assertEqual(json.loads(bucket.objects[rollout.ROLLOUT_KEY])["percentage"], 20)
            restored, deleted = rollout.restore_rollout(state_dir, bucket, bucket)
            self.assertTrue(restored)
            self.assertFalse(deleted)
            self.assertEqual(bucket.objects[rollout.ROLLOUT_KEY], before_scale)

    def test_cli_promote_updates_latest_json_and_marks_rollout_promoted(self):
        stable = sample_stable()
        cand = sample_candidate()
        p0 = rollout.build_new_rollout(
            candidate=cand,
            stable_manifest=stable,
            percentage=50,
            allow_device_ids=[],
            allow_team_ids=[],
            actor="alice",
            at="2026-12-29T09:00:00+00:00",
        )
        bucket = FakeBucket({
            gate.PUBLIC_MANIFEST: gate.json_bytes(stable),
            rollout.ROLLOUT_KEY: gate.json_bytes(p0),
        })
        stub_upload = types.SimpleNamespace(origin_bucket=lambda: bucket, upload_bucket=lambda: bucket)

        with tempfile.TemporaryDirectory() as work, patch.dict(sys.modules, {"oss_upload": stub_upload, "oss2": types.SimpleNamespace()}):
            state_dir = Path(work) / "state"
            rc = rollout.main(["promote", "--actor", "dave", "--state-dir", str(state_dir)])
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(bucket.objects[gate.PUBLIC_MANIFEST])["version"], CAND_VER)
            self.assertEqual(bucket.objects["beta/latest.txt"].decode(), CAND_VER)
            after = json.loads(bucket.objects[rollout.ROLLOUT_KEY])
            self.assertEqual(after["status"], "promoted")
            self.assertEqual(after["percentage"], 100)
            # Commit order: latest.json written before rollout.json marked promoted.
            latest_idx = bucket.writes.index(gate.PUBLIC_MANIFEST)
            rollout_idx = bucket.writes.index(rollout.ROLLOUT_KEY)
            self.assertLess(latest_idx, rollout_idx)


if __name__ == "__main__":
    unittest.main()
