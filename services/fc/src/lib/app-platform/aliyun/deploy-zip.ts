import { addAbortSignal, type Readable } from "node:stream";
import { crc32 } from "node:zlib";
import { fromBufferPromise } from "yauzl";
import { ApiError } from "../../http-utils.js";

// Match the daemon's upload limit. Bound decompression separately, while
// reading each entry to EOF so a corrupt body cannot pass a directory check.
const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 512 * 1024 * 1024;
const MAX_ENTRIES = 65_535;

function invalidZip() {
  return new ApiError(422, "invalid_deploy_artifact", "Build output must be a complete, supported ZIP archive");
}

export async function readDeployZip(body: Readable, size: number, signal: AbortSignal): Promise<Buffer> {
  try {
    if (!Number.isSafeInteger(size) || size < 0) throw Error("ZIP response has no valid length");
    if (size === 0 || size > MAX_ZIP_BYTES) throw invalidZip();
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    for await (const chunk of addAbortSignal(signal, body)) {
      if (chunk.length > size - offset) throw Error("ZIP response length changed");
      offset += chunk.copy(bytes, offset);
    }
    if (offset !== size) throw Error("ZIP response ended before its declared length");
    await validateZip(bytes, signal);
    return bytes;
  } finally {
    body.destroy();
  }
}

async function validateZip(bytes: Buffer, signal: AbortSignal): Promise<void> {
  try {
    const zip = await fromBufferPromise(bytes, { lazyEntries: true });
    try {
      if (zip.entryCount === 0 || zip.entryCount > MAX_ENTRIES) throw invalidZip();
      let expanded = 0;
      for await (const entry of zip.eachEntry()) {
        signal.throwIfAborted();
        expanded += entry.uncompressedSize;
        if (expanded > MAX_EXPANDED_BYTES) throw invalidZip();
        const body = await zip.openReadStreamPromise(entry);
        let checksum = 0;
        for await (const chunk of addAbortSignal(signal, body)) checksum = crc32(chunk, checksum);
        if (checksum !== entry.crc32) throw invalidZip();
      }
    } finally {
      zip.close();
    }
  } catch {
    signal.throwIfAborted();
    throw invalidZip();
  }
}
