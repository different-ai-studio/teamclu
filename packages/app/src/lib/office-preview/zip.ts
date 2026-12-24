/**
 * Minimal ZIP reader for OOXML / OpenDocument packages. Uses the central
 * directory so data-descriptor entries (common in Office files) still resolve.
 */

const EOCD = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50

function u16(view: DataView, offset: number): number {
  return view.getUint16(offset, true)
}

function u32(view: DataView, offset: number): number {
  return view.getUint32(offset, true)
}

function findEocd(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const min = Math.max(0, bytes.length - 22 - 0xffff)
  for (let i = bytes.length - 22; i >= min; i--) {
    if (u32(view, i) === EOCD) return i
  }
  throw new Error('Invalid ZIP: end of central directory not found')
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('ZIP inflate is not available in this environment')
  }
  const copy = new Uint8Array(data.byteLength)
  copy.set(data)
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

export async function readZipEntries(buffer: ArrayBuffer): Promise<Map<string, Uint8Array>> {
  const bytes = new Uint8Array(buffer)
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error('Invalid ZIP package')
  }
  const view = new DataView(buffer)
  const eocd = findEocd(bytes)
  const count = u16(view, eocd + 10)
  let offset = u32(view, eocd + 16)
  const entries = new Map<string, Uint8Array>()

  for (let i = 0; i < count; i++) {
    if (u32(view, offset) !== CENTRAL) throw new Error('Invalid ZIP central directory')
    const method = u16(view, offset + 10)
    const compressedSize = u32(view, offset + 20)
    const nameLen = u16(view, offset + 28)
    const extraLen = u16(view, offset + 30)
    const commentLen = u16(view, offset + 32)
    const localOffset = u32(view, offset + 42)
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLen))
    offset += 46 + nameLen + extraLen + commentLen

    if (u32(view, localOffset) !== LOCAL) throw new Error(`Invalid ZIP local header for ${name}`)
    const localNameLen = u16(view, localOffset + 26)
    const localExtraLen = u16(view, localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize)
    let content: Uint8Array
    if (method === 0) content = compressed
    else if (method === 8) content = await inflateRaw(compressed)
    else throw new Error(`Unsupported ZIP compression method ${method}`)
    entries.set(name.replace(/\\/g, '/'), content)
  }
  return entries
}

export function zipText(entries: Map<string, Uint8Array>, path: string): string | null {
  const data = entries.get(path)
  return data ? new TextDecoder().decode(data) : null
}
