import { describe, expect, it } from 'vitest'
import { PluginManifest } from '@antumi/plugin-sdk'
import manifest from '../manifest.json' with { type: 'json' }
import { AUTO_SCHEDULE_DECLARATIONS } from '../../../shared/doubao-auto-checkin.js'
import { createHandlers } from './handlers.js'

describe('plugin scaffold', () => {
  it('has a valid manifest with matching quota and check-in handlers', () => {
    const parsed = PluginManifest.parse(manifest)
    const handlers = createHandlers()
    expect(Object.keys(handlers.quotas)).toEqual((parsed.contributes.quotas ?? []).map((quota) => quota.id))
    expect(Object.keys(handlers.checkins)).toEqual((parsed.contributes.checkins ?? []).map((checkin) => checkin.id))
    expect(Object.keys(handlers.schedules)).toEqual((parsed.contributes.schedules ?? []).map((schedule) => schedule.id))
    expect(parsed.contributes.schedules).toEqual(AUTO_SCHEDULE_DECLARATIONS)
    expect(Object.keys(handlers.commands)).toEqual((parsed.contributes.commands ?? []).map((command) => command.id))
  })
})
