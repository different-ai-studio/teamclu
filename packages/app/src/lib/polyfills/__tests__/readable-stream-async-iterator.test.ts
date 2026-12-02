import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installReadableStreamAsyncIterator } from '../readable-stream-async-iterator'

// Node ships the iterator; take it away to stand in for WebKit, which does not.
const proto = ReadableStream.prototype as unknown as Record<PropertyKey, unknown>
let saved: { iter?: PropertyDescriptor; values?: PropertyDescriptor }

function streamOf<T>(items: T[], onCancel?: () => void) {
  let i = 0
  return new ReadableStream<T>({
    pull(controller) {
      if (i < items.length) controller.enqueue(items[i++])
      else controller.close()
    },
    cancel: onCancel,
  })
}

describe('ReadableStream async iterator polyfill', () => {
  beforeEach(() => {
    saved = {
      iter: Object.getOwnPropertyDescriptor(proto, Symbol.asyncIterator),
      values: Object.getOwnPropertyDescriptor(proto, 'values'),
    }
    delete proto[Symbol.asyncIterator]
    delete proto.values
  })

  afterEach(() => {
    delete proto[Symbol.asyncIterator]
    delete proto.values
    if (saved.iter) Object.defineProperty(proto, Symbol.asyncIterator, saved.iter)
    if (saved.values) Object.defineProperty(proto, 'values', saved.values)
  })

  it('makes `for await` over a stream work, as pdf.js getTextContent needs', async () => {
    installReadableStreamAsyncIterator()
    const seen: number[] = []
    for await (const v of streamOf([1, 2, 3]) as unknown as AsyncIterable<number>) seen.push(v)
    expect(seen).toEqual([1, 2, 3])
  })

  it('cancels the stream when the loop exits early, and releases the lock', async () => {
    installReadableStreamAsyncIterator()
    let cancelled = false
    const stream = streamOf([1, 2, 3], () => {
      cancelled = true
    })
    for await (const v of stream as unknown as AsyncIterable<number>) {
      if (v === 1) break
    }
    expect(cancelled).toBe(true)
    expect(stream.locked).toBe(false)
  })

  it('leaves a native implementation alone', () => {
    const native = function* () {}
    Object.defineProperty(proto, Symbol.asyncIterator, { value: native, configurable: true, writable: true })
    installReadableStreamAsyncIterator()
    expect(proto[Symbol.asyncIterator]).toBe(native)
  })
})
