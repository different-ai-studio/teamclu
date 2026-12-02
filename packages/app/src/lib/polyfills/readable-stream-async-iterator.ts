/**
 * `ReadableStream` async iteration (`for await (const x of stream)`) for
 * WebKit, which does not implement it — WKWebView on macOS 26.3 still lacks
 * `ReadableStream.prototype[Symbol.asyncIterator]`.
 *
 * pdf.js 6 relies on it, unguarded, in `PDFPageProxy.getTextContent`, which
 * react-pdf calls for every page's text layer. Without this the call throws
 * `undefined is not a function (near '...value of readableStream...')` and
 * PDF preview never renders. Chromium (WebView2) has it natively, so there
 * this is a no-op.
 */
type IterableStream<T> = ReadableStream<T> & {
  values?: (options?: { preventCancel?: boolean }) => AsyncIterableIterator<T>
  [Symbol.asyncIterator]?: () => AsyncIterableIterator<T>
}

export function installReadableStreamAsyncIterator(): void {
  if (typeof ReadableStream === 'undefined') return
  const proto = ReadableStream.prototype as IterableStream<unknown>
  if (typeof proto[Symbol.asyncIterator] === 'function') return

  async function* values<T>(
    this: ReadableStream<T>,
    options?: { preventCancel?: boolean },
  ): AsyncGenerator<T, void, undefined> {
    const reader = this.getReader()
    let finished = false
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          finished = true
          return
        }
        yield value
      }
    } finally {
      // Leaving the loop early (break / throw) cancels the stream, as the
      // spec'd iterator does, unless asked not to.
      if (!finished && !options?.preventCancel) {
        await reader.cancel().catch(() => {})
      }
      reader.releaseLock()
    }
  }

  Object.defineProperty(proto, 'values', {
    value: values,
    writable: true,
    configurable: true,
  })
  Object.defineProperty(proto, Symbol.asyncIterator, {
    value: values,
    writable: true,
    configurable: true,
  })
}

installReadableStreamAsyncIterator()
