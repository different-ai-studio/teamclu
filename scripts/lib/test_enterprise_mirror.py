"""Regression cases for production mirror input and byte-preserving publication."""
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[2] / ".github/scripts/publish-enterprise-mirror.py"
MODULE = importlib.util.spec_from_file_location("enterprise_mirror", SCRIPT)
mirror = importlib.util.module_from_spec(MODULE)
MODULE.loader.exec_module(mirror)
CONFIG = b'{"os":"linux","architecture":"amd64"}'
MANIFEST = json.dumps({
    "schemaVersion": 2,
    "layers": [],
    "config": {"digest": mirror.sha256(CONFIG)},
}).encode()
SPEC = {
    "source": "registry.cn-hangzhou.aliyuncs.com/teamclu/teamclu-test-mirror",
    "digest": mirror.sha256(MANIFEST),
    "repository": "teamclu-test-mirror",
}


class EnterpriseMirrorTest(unittest.TestCase):
    def test_inventory_rejects_noncanonical_source_and_personal_cross_repository(self):
        mirror.validate_inventory({"test": SPEC})
        for source in ("untrusted.example/test", SPEC["source"] + ":latest",
                       "registry.cn-hangzhou.aliyuncs.com/teamclu/teamclu-other"):
            with self.subTest(source=source), self.assertRaises(ValueError):
                mirror.validate_inventory({"test": {**SPEC, "source": source}})

    def test_read_only_verifies_existing_manifest_without_a_copy(self):
        with patch.object(mirror, "inspect", side_effect=[MANIFEST, MANIFEST, MANIFEST, CONFIG]), \
                patch.object(mirror.subprocess, "run") as copy:
            result = mirror.publish_mirror(SPEC, verify_only=True)
        copy.assert_not_called()
        self.assertEqual(result["config_digest"], mirror.sha256(CONFIG))
        self.assertTrue(result["image_ref"].startswith(f"{mirror.ENTERPRISE_VPC}/teamclu/"))

    def test_publish_refuses_a_conflicting_canonical_tag(self):
        with patch.object(mirror, "inspect", return_value=b"unexpected bytes"), \
                patch.object(mirror.subprocess, "run") as copy:
            with self.assertRaisesRegex(ValueError, "Refusing to overwrite"):
                mirror.publish_mirror(SPEC, verify_only=False)
        copy.assert_not_called()

    def test_publish_verifies_source_before_copy_and_target_after_copy(self):
        with patch.object(mirror, "inspect",
                          side_effect=[None, MANIFEST, CONFIG, MANIFEST, MANIFEST, b"{}"]), \
                patch.object(mirror.subprocess, "run") as copy:
            with self.assertRaisesRegex(ValueError, "Config digest or platform verification"):
                mirror.publish_mirror(SPEC, verify_only=False)
        copy.assert_called_once()
        self.assertIn("--preserve-digests", copy.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
