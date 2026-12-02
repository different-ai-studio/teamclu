import { describe, expect, it } from 'vitest'
import { installPdfjsMapMethods } from '../pdfjs-map-polyfill.js'

class Store {
  #entries = new Map()
  has(key: unknown) {
    return this.#entries.has(key)
  }
  get(key: unknown) {
    return this.#entries.get(key)
  }
  set(key: unknown, value: unknown) {
    this.#entries.set(key, value)
    return this
  }
}

describe('pdfjs map polyfill', () => {
  it('fills a missing key once and leaves an existing key alone', () => {
    installPdfjsMapMethods(Store)
    const map = new Store() as Store & {
      getOrInsert: (key: unknown, value: unknown) => unknown
      getOrInsertComputed: (key: unknown, callback: (key: unknown) => unknown) => unknown
    }

    expect(map.getOrInsert('a', 1)).toBe(1)
    expect(map.getOrInsert('a', 2)).toBe(1)

    let calls = 0
    expect(
      map.getOrInsertComputed('b', () => {
        calls += 1
        return 'computed'
      }),
    ).toBe('computed')
    expect(
      map.getOrInsertComputed('b', () => {
        calls += 1
        return 'again'
      }),
    ).toBe('computed')
    expect(calls).toBe(1)
  })

  it('does not insert a key when the callback throws', () => {
    installPdfjsMapMethods(Store)
    const map = new Store() as Store & {
      getOrInsertComputed: (key: unknown, callback: (key: unknown) => unknown) => unknown
    }
    expect(() =>
      map.getOrInsertComputed('missing', () => {
        throw new Error('nope')
      }),
    ).toThrow('nope')
    expect(map.has('missing')).toBe(false)
  })
})
