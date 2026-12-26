import { describe, expect, test } from 'vitest'
import en from '@/locales/en.json'
import zh from '@/locales/zh-CN.json'
import type { CapabilityPackConnector } from '@/lib/backend/cloud-api/capability-packs'
import { BAIDU_DRIVE_CONNECTOR } from '@/lib/capability-packs/baidu-drive'
import { DOUYIN_CONNECTOR } from '@/lib/capability-packs/douyin'
import { JIMENG_CONNECTOR } from '@/lib/capability-packs/jimeng'
import { QUARK_CONNECTOR } from '@/lib/capability-packs/quarkclouddrive'
import { XIAOHONGSHU_CONNECTOR } from '@/lib/capability-packs/xiaohongshu'
import { ZHIHU_CONNECTOR } from '@/lib/capability-packs/zhihu'
import { confirmLoginLabel, connectorLoginHint } from '../capability-pack-login'

// These keys reach t() through a variable, so the i18n source scan misses them.
const CONNECTORS: CapabilityPackConnector[] = [
  BAIDU_DRIVE_CONNECTOR,
  DOUYIN_CONNECTOR,
  JIMENG_CONNECTOR,
  QUARK_CONNECTOR,
  XIAOHONGSHU_CONNECTOR,
  ZHIHU_CONNECTOR,
]

describe('sign-in copy', () => {
  const keys = new Set(
    CONNECTORS.flatMap((connector) => [
      connectorLoginHint(connector).key,
      confirmLoginLabel(connector).key,
      confirmLoginLabel(connector, '{"status":"confirmation_required"}').key,
    ]),
  )

  test.each([...keys])('%s is translated', (key) => {
    const name = key.replace('teamShare.', '')
    expect((en.teamShare as Record<string, unknown>)[name]).toBeTypeOf('string')
    expect((zh.teamShare as Record<string, unknown>)[name]).toMatch(/[\u4e00-\u9fff]/)
  })
})
