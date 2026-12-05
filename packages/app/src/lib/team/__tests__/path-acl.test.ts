import { describe, expect, it } from 'vitest'
import { isUnderAclPrefix } from '../path-acl'

describe('isUnderAclPrefix', () => {
  it('matches a directory key and a file under the prefix, not a sibling', () => {
    const prefixes = ['documents/handbook/']
    expect(isUnderAclPrefix('documents/handbook', prefixes)).toBe(true)
    expect(isUnderAclPrefix('documents/handbook/policy.md', prefixes)).toBe(true)
    expect(isUnderAclPrefix('documents/handbook-public/a.md', prefixes)).toBe(false)
    expect(isUnderAclPrefix('knowledge/note.md', prefixes)).toBe(false)
  })
})
