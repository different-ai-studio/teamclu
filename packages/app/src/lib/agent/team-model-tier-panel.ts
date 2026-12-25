export interface PanelRect {
  left: number
  right: number
  top: number
  bottom: number
}

const EDGE = 8

/** Visible bounds: the window, tightened by any overflow-clipping ancestor. */
export function clippingBounds(el: HTMLElement): PanelRect {
  let left = 0
  let top = 0
  let right = window.innerWidth
  let bottom = window.innerHeight
  let node: HTMLElement | null = el
  while (node) {
    const style = getComputedStyle(node)
    const overflow = `${style.overflow} ${style.overflowX} ${style.overflowY}`
    if (/(auto|scroll|hidden|clip)/.test(overflow)) {
      const rect = node.getBoundingClientRect()
      left = Math.max(left, rect.left)
      top = Math.max(top, rect.top)
      right = Math.min(right, rect.right)
      bottom = Math.min(bottom, rect.bottom)
    }
    node = node.parentElement
  }
  return { left, right, top, bottom }
}

export function detailPanelSide(
  picker: Pick<PanelRect, 'left' | 'right'>,
  panelWidth: number,
  bounds: Pick<PanelRect, 'left' | 'right'>,
): 'left' | 'right' {
  const fitsRight = picker.right + panelWidth <= bounds.right - EDGE
  const fitsLeft = picker.left - panelWidth >= bounds.left + EDGE
  return !fitsRight && fitsLeft ? 'left' : 'right'
}

/** Cap a bottom-aligned card so it stays inside the clipping box. */
export function detailPanelMaxHeight(
  pickerBottom: number,
  bounds: Pick<PanelRect, 'top' | 'bottom'>,
): number {
  return Math.max(0, Math.min(pickerBottom, bounds.bottom) - bounds.top - EDGE)
}

