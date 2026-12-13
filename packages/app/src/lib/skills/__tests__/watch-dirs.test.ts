import { describe, expect, it } from 'vitest'
import { resolveWatchableDirs } from '../watch-dirs'

const fsWith = (present: string[], forbidden: string[] = []) => async (path: string) => {
  if (forbidden.includes(path)) throw new Error(`forbidden path: ${path}`)
  return present.includes(path)
}

describe('resolveWatchableDirs', () => {
  it('watches existing roots and the parent of a missing one', async () => {
    const dirs = await resolveWatchableDirs(
      ['/ws/.claude/skills', '/home/u/.agents/skills'],
      fsWith(['/ws/.claude/skills', '/home/u/.agents']),
    )
    expect(dirs).toEqual(['/ws/.claude/skills', '/home/u/.agents'])
  })

  it('skips an out-of-scope parent instead of giving up on every root', async () => {
    const home = 'C:\\Users\\ljx'
    const dirs = await resolveWatchableDirs(
      ['D:\\ws/.claude/skills', `${home}/.agents/skills`, `${home}/.claude/skills`],
      fsWith(['D:\\ws/.claude/skills', `${home}/.agents/skills`], [`${home}/.claude`]),
    )
    expect(dirs).toEqual(['D:\\ws/.claude/skills', `${home}/.agents/skills`])
  })

  it('splits a backslash-only Windows path', async () => {
    const dirs = await resolveWatchableDirs(
      ['C:\\ws\\.agents\\skills'],
      fsWith(['C:\\ws\\.agents']),
    )
    expect(dirs).toEqual(['C:\\ws\\.agents'])
  })
})
