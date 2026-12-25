import { describe, expect, it } from 'vitest'
import { PluginManifest } from '@antumi/plugin-sdk'
import manifest from '../manifest.json' with { type: 'json' }
import { AUTO_SCHEDULE_DECLARATIONS } from '../../../shared/doubao-auto-checkin.js'
import { createHandlers } from './handlers.js'

describe('plugin scaffold', () => {
  it('has a valid manifest with matching quota and check-in handlers', () => {
    const parsed = PluginManifest.parse(manifest)
    expect(parsed.platforms).toEqual(['windows'])
    const handlers = createHandlers()
    expect(Object.keys(handlers.quotas)).toEqual((parsed.contributes.quotas ?? []).map((quota) => quota.id))
    expect(Object.keys(handlers.checkins)).toEqual((parsed.contributes.checkins ?? []).map((checkin) => checkin.id))
    expect(Object.keys(handlers.schedules)).toEqual((parsed.contributes.schedules ?? []).map((schedule) => schedule.id))
    expect(parsed.contributes.schedules).toEqual(AUTO_SCHEDULE_DECLARATIONS)
    expect(Object.keys(handlers.commands)).toEqual((parsed.contributes.commands ?? []).map((command) => command.id))
  })
  it('puts Windows and the risk notice first, stays under the market limit and declares the Node child', () => {
    expect(manifest.platforms).toEqual(['windows'])
    expect(manifest.description.startsWith('仅 Windows')).toBe(true)
    expect(manifest.translations.en.description.startsWith('Windows only')).toBe(true)
    expect(manifest.translations.en.description.length).toBeLessThanOrEqual(400)
    expect(manifest.description).toContain('模拟豆包客户端环境生成签名')
    expect(manifest.description).toContain('运行豆包客户端自带的签名代码')
    expect(manifest.description).toContain('上报一次签到点击')
    expect(manifest.translations.en.description).toContain('simulates the Doubao client environment to generate signatures')
    expect(manifest.translations.en.description).toContain("Doubao's own signing code locally")
    expect(manifest.translations.en.description).toContain('reports one check-in click')
    expect(manifest.access.processes).toContain('node.exe')
  })
})
