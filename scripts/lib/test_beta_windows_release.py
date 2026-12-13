"""Regression tests for the TeamClu Windows Beta release gate."""
import base64
import importlib.util
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import ssl
import subprocess
import sys
import tempfile
from threading import Thread
import types
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
import beta_windows_release as gate

VERSION = "0.4.1-beta.141"
OLD = "0.4.1-beta.140"
TAG = f"v{VERSION}"
APP = "TeamClu"
DATA = b"official signed Windows bytes"


class OssError(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


class FakeBucket:
    def __init__(self, items=None, status=None):
        self.objects = dict(items or {})
        self.status = status
        self.writes = []
        self.pending = {}
        self.completions = []
        self.conflict = None

    def get_object(self, key):
        if key not in self.objects:
            raise OssError(404, "NoSuchKey")
        return types.SimpleNamespace(read=lambda: self.objects[key])

    def get_bucket_versioning(self):
        return types.SimpleNamespace(status=self.status)

    def put_object(self, key, data, headers):
        assert headers.get("x-oss-forbid-overwrite") == "true"
        if self.conflict is not None:
            self.objects[key] = self.conflict
        if key in self.objects:
            raise OssError(409, "FileAlreadyExists")
        self.objects[key] = data
        self.writes.append(key)

    def init_multipart_upload(self, key, headers):
        self.pending[key] = {}
        return types.SimpleNamespace(upload_id=key)

    def upload_part(self, key, upload_id, number, block):
        self.pending[upload_id][number] = block
        return types.SimpleNamespace(etag=f"part-{number}", crc=0)

    def complete_multipart_upload(self, key, upload_id, parts, headers):
        self.completions.append(headers.copy())
        data = b"".join(self.pending[upload_id][number] for number in sorted(self.pending[upload_id]))
        self.put_object(key, data, headers)

    def abort_multipart_upload(self, key, upload_id):
        del self.pending[upload_id]


def manifest(version, url, signature="signature"):
    return gate.manifest_data(f"v{version}", APP, {gate.PLATFORM: {"signature": signature, "url": url}}, "timestamp")


def candidate(data=DATA):
    sha256 = gate.digest(data)
    url = f"{gate.DOMESTIC_CDN}/{gate.installer_key(VERSION, sha256)}"
    item = {"os": "windows", "arch": "x86_64", "filename": gate.installer_name(VERSION), "url": url,
            "size": len(data), "sha256": sha256}
    return manifest(VERSION, url), item


class ReleaseGateTest(unittest.TestCase):
    def test_selects_exact_exe_and_matching_sidecar(self):
        with tempfile.TemporaryDirectory() as work:
            bundle = Path(work)
            nsis = bundle / "nsis"
            nsis.mkdir()
            exe = nsis / gate.installer_name(VERSION)
            exe.write_bytes(DATA)
            (nsis / "someone-else.exe.sig").write_text("wrong signature")
            with self.assertRaises(FileNotFoundError):
                gate.installer_fragment(VERSION, [bundle])
            exe.with_name(exe.name + ".sig").write_text("correct signature")
            first_key, _, first = gate.installer_fragment(VERSION, [bundle])
            self.assertEqual(first["updater"]["signature"], "correct signature")
            self.assertEqual(first["updater"]["url"], first["downloads"][0]["url"])
            self.assertEqual(first["downloads"][0]["sha256"], gate.digest(DATA))
            self.assertEqual(gate.installer_fragment(VERSION, [bundle])[0], first_key)
            exe.write_bytes(DATA + b"second build")
            self.assertNotEqual(gate.installer_fragment(VERSION, [bundle])[0], first_key)

    def test_immutable_write_is_idempotent_and_rejects_conflicting_bytes(self):
        bucket = FakeBucket()
        key = gate.installer_key(VERSION, gate.digest(DATA))
        for _ in range(2):
            gate.put_immutable(bucket, bucket, key, DATA, "application/octet-stream")
        self.assertEqual(bucket.writes, [key])
        with self.assertRaisesRegex(ValueError, "different bytes"):
            gate.put_immutable(bucket, bucket, key, b"different", "application/octet-stream")

    def test_concurrent_create_is_reused_only_when_the_bytes_match(self):
        bucket = FakeBucket()
        bucket.conflict = DATA
        gate.put_immutable(bucket, bucket, "good", DATA, "application/octet-stream")
        self.assertEqual(bucket.objects["good"], DATA)
        bucket.conflict = b"foreign bytes"
        with self.assertRaisesRegex(ValueError, "Concurrent immutable"):
            gate.put_immutable(bucket, bucket, "bad", DATA, "application/octet-stream")

    def test_multipart_completion_is_guarded(self):
        bucket = FakeBucket()
        stub = types.SimpleNamespace(models=types.SimpleNamespace(PartInfo=lambda *args, **kwargs: None))
        with patch.object(gate, "PART_SIZE", 4), patch.dict(sys.modules, {"oss2": stub}):
            gate.put_immutable(bucket, bucket, "multipart", DATA, "application/octet-stream")
        self.assertEqual(bucket.objects["multipart"], DATA)
        self.assertEqual(bucket.completions, [{"x-oss-forbid-overwrite": "true"}])

    def test_versioned_bucket_fails_before_upload(self):
        bucket = FakeBucket(status="Suspended")
        with self.assertRaisesRegex(ValueError, "versioning"):
            gate.put_immutable(bucket, bucket, "not-written", DATA, "application/octet-stream")
        self.assertEqual(bucket.objects, {})

    def test_mismatched_cdn_bytes_fail_before_signature_check(self):
        proposed, _ = candidate()
        with patch.object(gate, "https_bytes", return_value=b"changed by edge"), patch.object(gate, "verify_signature") as signer:
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                gate.checked_installer(proposed, "public key", expected=gate.digest(DATA))
        signer.assert_not_called()

    def test_tampered_bytes_from_the_exact_https_asset_url_do_not_pass(self):
        proposed, _ = candidate()
        requested = []

        class CDNFixture(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                requested.append((self.headers["Host"], self.path))
                body = b"changed by edge"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        with tempfile.TemporaryDirectory() as work, ThreadingHTTPServer(("127.0.0.1", 0), CDNFixture) as server:
            cert = Path(work) / "test-ca.pem"
            key = Path(work) / "test-ca.key"
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                            "-subj", "/CN=teamclaw.ucar.cc", "-addext", "subjectAltName=DNS:teamclaw.ucar.cc",
                            "-keyout", str(key), "-out", str(cert)], check=True, capture_output=True)
            server_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            server_tls.load_cert_chain(cert, key)
            server.socket = server_tls.wrap_socket(server.socket, server_side=True)
            thread = Thread(target=server.serve_forever)
            thread.start()
            curl = subprocess.check_output

            def curl_to_fixture(args, **kwargs):
                transport = ["--connect-to", f"teamclaw.ucar.cc:443:127.0.0.1:{server.server_port}",
                             "--noproxy", "*", "--cacert", str(cert)]
                return curl(args[:-1] + transport + args[-1:], **kwargs)

            try:
                with patch.object(gate.subprocess, "check_output", side_effect=curl_to_fixture):
                    with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                        gate.checked_installer(proposed, "public key", expected=gate.digest(DATA))
            finally:
                server.shutdown()
                thread.join()
        expected_path = gate.checked_url(proposed["platforms"][gate.PLATFORM]["url"])
        self.assertEqual(requested, [("teamclaw.ucar.cc", expected_path)])

    @unittest.skipUnless(shutil.which("minisign"), "minisign is installed in the release gate")
    def test_real_signature_rejects_another_signed_file_for_the_same_version(self):
        with tempfile.TemporaryDirectory() as work:
            directory = Path(work)
            private, public = directory / "fixture.key", directory / "fixture.pub"
            first, second = directory / "first.exe", directory / "second.exe"
            first.write_bytes(DATA)
            second.write_bytes(DATA + b"different build")
            subprocess.run(["minisign", "-G", "-W", "-p", str(public), "-s", str(private)],
                           check=True, capture_output=True)
            sidecar = directory / "first.exe.sig"
            subprocess.run(["minisign", "-S", "-s", str(private), "-m", str(first), "-x", str(sidecar)], check=True)
            signature = base64.b64encode(sidecar.read_bytes()).decode()
            public_key = base64.b64encode(public.read_bytes()).decode()
            proposed, _ = candidate(DATA)
            proposed["platforms"][gate.PLATFORM]["signature"] = signature
            with patch.object(gate, "https_bytes", return_value=DATA):
                self.assertEqual(gate.checked_installer(proposed, public_key, expected=gate.digest(DATA)), DATA)
            mismatch, _ = candidate(second.read_bytes())
            mismatch["platforms"][gate.PLATFORM]["signature"] = signature
            with patch.object(gate, "https_bytes", return_value=second.read_bytes()), self.assertRaises(subprocess.CalledProcessError):
                gate.checked_installer(mismatch, public_key, expected=gate.digest(second.read_bytes()))

    def test_same_version_rerun_selects_an_earlier_domestic_beta(self):
        proposed, _ = candidate()
        previous = manifest(OLD, "previous")
        # A GitHub Beta without a domestic manifest is skipped.
        bucket = FakeBucket({f"beta/v{OLD}/latest.json": gate.json_bytes(previous)})
        self.assertEqual(gate.previous_manifest(bucket, gate.json_bytes(proposed), VERSION,
                                                lambda: [OLD, "0.4.1-beta.139"]), previous)
        self.assertEqual(gate.previous_manifest(bucket, gate.json_bytes(previous), VERSION,
                                                lambda: self.fail("history is only needed for a rerelease")), previous)
        with self.assertRaisesRegex(ValueError, "newer"):
            gate.previous_manifest(bucket, gate.json_bytes(proposed), OLD, lambda: [])

    def test_publish_refuses_missing_upgrade_proof_before_opening_write_client(self):
        stub_upload = types.SimpleNamespace(origin_bucket=lambda: FakeBucket(),
                                            upload_bucket=lambda: self.fail("no writes before proof"))
        spec = importlib.util.spec_from_file_location("oss_publisher", SCRIPTS / "publish-oss-release.py")
        publisher = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {"oss_upload": stub_upload, "oss2": types.SimpleNamespace()}):
            spec.loader.exec_module(publisher)
        proposed, item = candidate()
        with tempfile.TemporaryDirectory() as work:
            previous_cwd = Path.cwd()
            try:
                os.chdir(work)
                Path("frags").mkdir()
                Path("build.config.json").write_text("{}")
                Path("frags/windows.json").write_bytes(gate.json_bytes({
                    "platform": gate.PLATFORM, "updater": proposed["platforms"][gate.PLATFORM], "downloads": [item],
                }))
                with patch.dict(os.environ, {"BRAND": "teamclu", "OSS_PREFIX": "beta", "CDN_BASE": gate.DOMESTIC_CDN,
                                             "TAG": TAG, "APP_NAME": APP, "APP_SLUG": "teamclu"}):
                    with self.assertRaises(FileNotFoundError):
                        publisher.main()
            finally:
                os.chdir(previous_cwd)

    def test_post_publish_failure_restores_only_this_runs_public_manifest(self):
        before = gate.json_bytes(manifest(OLD, "old"))
        current = gate.json_bytes(candidate()[0])

        class PublicBucket(FakeBucket):
            def put_object(self, key, data, headers):
                self.objects[key] = data
                self.writes.append(key)

        bucket = PublicBucket({gate.PUBLIC_MANIFEST: current})
        with tempfile.TemporaryDirectory() as work:
            directory = Path(work)
            (directory / "latest.json").write_bytes(current)
            (directory / "previous-public.json").write_bytes(before)
            (directory / "candidate.json").write_bytes(gate.json_bytes({
                "candidate_sha256": gate.digest(current), "public_before_sha256": gate.digest(before),
            }))
            self.assertFalse(gate.restore_public(directory, bucket, bucket))
            (directory / "publication-attempt").write_text(gate.digest(current))
            bucket.objects[gate.PUBLIC_MANIFEST] = gate.json_bytes(manifest(VERSION, "other publication"))
            with self.assertRaisesRegex(ValueError, "different publication"):
                gate.restore_public(directory, bucket, bucket)
            bucket.objects[gate.PUBLIC_MANIFEST] = current
            self.assertTrue(gate.restore_public(directory, bucket, bucket))
            self.assertFalse(gate.restore_public(directory, bucket, bucket))
        self.assertEqual(bucket.writes, [gate.PUBLIC_MANIFEST])
        self.assertEqual(bucket.objects[gate.PUBLIC_MANIFEST], before)

    def test_only_exact_candidate_proof_can_advance_unchanged_public_pointer(self):
        proposed, item = candidate()
        raw = gate.json_bytes(proposed)
        info = {"public_before_sha256": gate.digest(gate.json_bytes(manifest(OLD, "old"))),
                "candidate_url": f"{gate.DOMESTIC_CDN}/{gate.candidate_key(gate.digest(raw))}",
                "candidate_sha256": gate.digest(raw), "version": VERSION,
                "installer_sha256": item["sha256"], "installer_url": item["url"],
                "previous_version": OLD, "previous_installer_sha256": gate.digest(b"old installer")}
        proof = {"candidate_sha256": gate.digest(raw), "staged_installer_sha256": item["sha256"],
                 "version_before": OLD, "version_after_ui": VERSION,
                 "previous_installer_sha256": info["previous_installer_sha256"], "first_pid": 123,
                 "relaunched_pid": 456, "relaunched_from_same_install_path": True, "candidate_route_observed": True,
                 "version_before_seen_in_ui": True, "architecture": "X64",
                 "desktop_sha256_before": gate.digest(b"old"), "desktop_sha256_after": gate.digest(b"new")}
        bucket = FakeBucket({gate.PUBLIC_MANIFEST: gate.json_bytes(manifest(OLD, "old"))})
        with tempfile.TemporaryDirectory() as work:
            directory = Path(work)
            (directory / "latest.json").write_bytes(raw)
            (directory / "candidate.json").write_bytes(gate.json_bytes(info))
            output = directory / "upgrade-results.json"
            output.write_bytes(gate.json_bytes(proof))
            args = (directory, output, bucket, TAG, APP, proposed["platforms"], [item])
            self.assertEqual(gate.accepted_manifest(*args)[0], raw)
            output.write_bytes(gate.json_bytes({**proof, "candidate_route_observed": False}))
            with self.assertRaisesRegex(ValueError, "upgrade proof"):
                gate.accepted_manifest(*args)
            output.write_bytes(gate.json_bytes(proof))
            bucket.objects[gate.PUBLIC_MANIFEST] = gate.json_bytes(manifest(VERSION, "other publication"))
            with self.assertRaisesRegex(ValueError, "changed during"):
                gate.accepted_manifest(*args)
        self.assertEqual(bucket.writes, [])


if __name__ == "__main__":
    unittest.main()
