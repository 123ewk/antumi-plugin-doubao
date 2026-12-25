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
  it('puts Windows first, explains the foreground and cursor effect and keeps hourly catch-up schedules', () => {
    expect(manifest.platforms).toEqual(['windows'])
    expect(manifest.description.startsWith('仅 Windows')).toBe(true)
    expect(manifest.translations.en.description.startsWith('Windows only')).toBe(true)
    const setting = manifest.contributes.settings[0]
    const hint = setting?.hint ?? ''
    expect(hint).toContain('把豆包窗口置顶并短暂移动鼠标')
    expect(hint).toContain('从 15:40 开始每小时检查一次')
    expect(setting?.translations.en.hint).toContain('moves the mouse pointer')
    const crons = Object.fromEntries(manifest.contributes.schedules.map((schedule) => [schedule.id, schedule.cron]))
    expect(crons['afternoon-catchup-early']).toBe('40 15 * * *')
    expect(crons['afternoon-catchup-late']).toBe('0 16-23 * * *')
    expect(crons['afternoon-catchup-end']).toBe('55 23 * * *')
    expect(manifest.contributes.schedules).toHaveLength(8)
  })
})
