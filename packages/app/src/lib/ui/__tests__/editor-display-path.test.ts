import { describe, expect, it } from 'vitest'
import { editorDisplayPath } from '@/lib/ui/editor-display-path'

const SYNC = '/Users/x/.amuxd-teamclaw/teams/t1/shared/team-sync'
const WORKSPACE = '/Users/x/TeamClaw'

describe('editorDisplayPath', () => {
  it('keeps a workspace file relative to the workspace', () => {
    expect(
      editorDisplayPath(`${WORKSPACE}/src/main.ts`, {
        workspacePath: WORKSPACE,
        syncRoot: SYNC,
      }),
    ).toBe('src/main.ts')
  })

  it('shows a 资料库 file as a sync-relative path, not the home directory', () => {
    expect(
      editorDisplayPath(`${SYNC}/documents/会话结论/对账口径.md`, {
        workspacePath: WORKSPACE,
        syncRoot: SYNC,
      }),
    ).toBe('documents/会话结论/对账口径.md')
  })

  it('shows a 知识库 file as a sync-relative path', () => {
    expect(
      editorDisplayPath(`${SYNC}/knowledge/wiki/请假.md`, {
        workspacePath: WORKSPACE,
        syncRoot: SYNC,
      }),
    ).toBe('knowledge/wiki/请假.md')
  })

  it('maps a workspace team-documents link to the documents sync key', () => {
    expect(
      editorDisplayPath(`${WORKSPACE}/team-documents/会话结论/对账口径.md`, {
        workspacePath: WORKSPACE,
        syncRoot: SYNC,
      }),
    ).toBe('team-documents/会话结论/对账口径.md')
  })
})
