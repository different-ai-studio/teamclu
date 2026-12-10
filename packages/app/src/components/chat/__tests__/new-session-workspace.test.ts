import { describe, expect, it } from 'vitest'
import { pickNewSessionWorkspaceId } from '../new-session-workspace'

const WS = [
  { id: 'a', path: '/Users/me/TeamClu' },
  { id: 'b', path: '/Users/me/other' },
]

describe('pickNewSessionWorkspaceId', () => {
  it('starts on the local agent default', () => {
    expect(pickNewSessionWorkspaceId({ currentId: '', workspaces: WS, defaultWorkspaceId: 'b' })).toBe('b')
  })

  it('keeps a pick that is still listed', () => {
    expect(pickNewSessionWorkspaceId({ currentId: 'a', workspaces: WS, defaultWorkspaceId: 'b' })).toBe('a')
  })

  it('drops a pick that is no longer listed', () => {
    expect(pickNewSessionWorkspaceId({ currentId: 'gone', workspaces: WS, defaultWorkspaceId: 'b' })).toBe('b')
  })

  it('never guesses the first row when there is no default', () => {
    expect(pickNewSessionWorkspaceId({ currentId: '', workspaces: WS, defaultWorkspaceId: '' })).toBe('')
  })
})
