import { afterEach, describe, expect, it } from 'vitest'
import { isChatInputDropTarget, isPointOverElement, osDropClientPosition } from '@/lib/ui/chat-file-drop'

const originalPlatform = window.navigator.platform
const originalUserAgent = window.navigator.userAgent
const originalScale = window.devicePixelRatio

function setPlatform(platform: string, userAgent: string) {
  Object.defineProperty(window.navigator, 'platform', { value: platform, configurable: true })
  Object.defineProperty(window.navigator, 'userAgent', { value: userAgent, configurable: true })
}

function setScale(scale: number) {
  Object.defineProperty(window, 'devicePixelRatio', { value: scale, configurable: true })
}

afterEach(() => {
  setPlatform(originalPlatform, originalUserAgent)
  setScale(originalScale)
})

const box = () => {
  const el = document.createElement('div')
  el.getBoundingClientRect = () =>
    ({
      left: 400,
      top: 700,
      right: 900,
      bottom: 780,
      width: 500,
      height: 80,
      x: 400,
      y: 700,
      toJSON: () => ({}),
    }) as DOMRect
  return el
}

describe('isChatInputDropTarget', () => {
  it('returns false for null / unrelated elements', () => {
    expect(isChatInputDropTarget(null)).toBe(false)
    expect(isChatInputDropTarget(document.createElement('div'))).toBe(false)
  })

  it('returns true when the element is inside chat-input-area', () => {
    const root = document.createElement('div')
    root.setAttribute('data-testid', 'chat-input-area')
    const child = document.createElement('textarea')
    root.appendChild(child)
    document.body.appendChild(root)
    try {
      expect(isChatInputDropTarget(child)).toBe(true)
      expect(isChatInputDropTarget(root)).toBe(true)
    } finally {
      root.remove()
    }
  })
})

describe('isPointOverElement', () => {
  it('returns false when element is missing', () => {
    expect(isPointOverElement({ x: 10, y: 10 }, null)).toBe(false)
  })

  it('returns true when the point lies inside the element box', () => {
    const el = document.createElement('div')
    el.getBoundingClientRect = () =>
      ({
        left: 100,
        top: 200,
        right: 150,
        bottom: 240,
        width: 50,
        height: 40,
        x: 100,
        y: 200,
        toJSON: () => ({}),
      }) as DOMRect
    expect(isPointOverElement({ x: 120, y: 220 }, el)).toBe(true)
    expect(isPointOverElement({ x: 10, y: 10 }, el)).toBe(false)
  })
})

describe('os drop position on Windows HiDPI', () => {
  // CSS box is the composer at the bottom of the window. At 125% the physical
  // point sits entirely below that box, which is why the drop was silent.
  const physical = { x: 650 * 1.25, y: 740 * 1.25 }

  it('maps Windows physical pixels onto the CSS box', () => {
    setPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)')
    setScale(1.25)
    expect(osDropClientPosition(physical)).toEqual({ x: 650, y: 740 })
    expect(isPointOverElement(physical, box())).toBe(true)
    expect(isPointOverElement({ x: 10, y: 10 }, box())).toBe(false)
  })

  it('leaves macOS points alone even when devicePixelRatio is 2', () => {
    setPlatform('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')
    setScale(2)
    expect(osDropClientPosition({ x: 650, y: 740 })).toEqual({ x: 650, y: 740 })
    expect(isPointOverElement({ x: 650, y: 740 }, box())).toBe(true)
    // Dividing this point by 2 would land inside the box. It must stay a miss.
    expect(isPointOverElement({ x: 1300, y: 1480 }, box())).toBe(false)
  })
})
