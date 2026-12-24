import { describe, expect, it } from 'vitest'
import { detailPanelMaxHeight, detailPanelSide } from '../team-model-tier-panel'

describe('team-model-tier-panel', () => {
  it('flips left when the clipping box has no room on the right', () => {
    expect(
      detailPanelSide({ left: 620, right: 908 }, 260, { left: 100, right: 960 }),
    ).toBe('left')
  })

  it('stays on the right when the window is wide and the clip box allows it', () => {
    expect(
      detailPanelSide({ left: 400, right: 688 }, 260, { left: 0, right: 1400 }),
    ).toBe('right')
  })

  it('caps a bottom-aligned card to the clipping box', () => {
    expect(detailPanelMaxHeight(700, { top: 80, bottom: 760 })).toBe(612)
  })
})
