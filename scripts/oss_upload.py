"""Upload release files to OSS from a CI runner that may be far from the bucket.

GitHub's runners are abroad and the TeamClu bucket is in Shenzhen. A plain
`put_object_from_file` over that link sometimes stalls for the whole job
timeout with no output (beta.140 lost three runs this way). Two remedies:

- `OSS_UPLOAD_ENDPOINT`, when set, is used instead of `OSS_ENDPOINT` for
  writes, e.g. `https://oss-accelerate.aliyuncs.com` for a bucket with
  transfer acceleration on. `OSS_ENDPOINT` stays the public read endpoint:
  builds bake it into the app's updater fallback URL, and reads through the
  accelerate endpoint are billed.
- `put_file` uploads large files in parts, puts a timeout on every request,
  and retries the whole upload, picking up the parts already sent.

`OSS_MULTIPART=0` turns the parts off: every file goes up in one PutObject,
still with the timeout and retries. A brand bucket owned by another account
may grant only PutObject; copilot361-public answers multipart requests with
403 AccessDenied.
"""

import os
import sys
import tempfile
import time

import oss2

# Seconds per HTTP request (connect and each read). A stall fails the attempt
# instead of the job.
oss2.defaults.connect_timeout = 60

MULTIPART_THRESHOLD = 16 * 1024 * 1024
PART_SIZE = 8 * 1024 * 1024
ATTEMPTS = 5


def _with_scheme(endpoint):
    return endpoint if endpoint.startswith('http') else 'https://' + endpoint


def upload_bucket():
    """The bucket handle to write through (upload endpoint if configured)."""
    auth = oss2.Auth(os.environ['OSS_ACCESS_KEY_ID'], os.environ['OSS_ACCESS_KEY_SECRET'])
    endpoint = os.environ.get('OSS_UPLOAD_ENDPOINT') or os.environ['OSS_ENDPOINT']
    print(f'OSS upload endpoint: {endpoint}', flush=True)
    return oss2.Bucket(auth, _with_scheme(endpoint), os.environ['OSS_BUCKET'])


def origin_bucket():
    """Read from the configured OSS origin rather than the upload accelerator."""
    auth = oss2.Auth(os.environ['OSS_ACCESS_KEY_ID'], os.environ['OSS_ACCESS_KEY_SECRET'])
    return oss2.Bucket(auth, _with_scheme(os.environ['OSS_ENDPOINT']), os.environ['OSS_BUCKET'])


def multipart_threshold(size):
    """Size above which put_file uploads in parts; above `size` means one PUT."""
    if os.environ.get('OSS_MULTIPART', '1') == '0':
        return size + 1
    return MULTIPART_THRESHOLD


def put_file(bucket, key, path, headers=None):
    """Upload one file, retrying stalls and resuming multipart uploads."""
    store = oss2.ResumableStore(root=os.path.join(tempfile.gettempdir(), 'oss-resume'))
    size = os.path.getsize(path)
    threshold = multipart_threshold(size)
    for attempt in range(1, ATTEMPTS + 1):
        started = time.monotonic()
        try:
            oss2.resumable_upload(
                bucket, key, path,
                store=store,
                headers=headers,
                multipart_threshold=threshold,
                part_size=PART_SIZE,
                num_threads=4,
            )
            secs = max(time.monotonic() - started, 0.001)
            print(f'  uploaded {size} bytes in {secs:.0f}s ({size / secs / 1024:.0f} KB/s)', flush=True)
            return
        except (oss2.exceptions.OssError, OSError) as e:
            if attempt == ATTEMPTS:
                raise
            wait = 10 * attempt
            print(f'::warning::upload of {key} failed (attempt {attempt}/{ATTEMPTS}): {e}; retrying in {wait}s',
                  file=sys.stderr, flush=True)
            time.sleep(wait)
