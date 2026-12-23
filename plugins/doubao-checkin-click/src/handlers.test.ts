import { describe, expect, it, vi } from 'vitest'
import { testPlugin } from '@antumi/plugin-sdk/testing'
import manifest from '../manifest.json' with { type: 'json' }
import type { DoubaoCliSession } from '../../../shared/doubao-auth.js'
import type { DoubaoStatusLookup } from '../../../shared/doubao-status.js'
import { createHandlers, type ClickHandlerDeps } from './handlers.js'

const session: DoubaoCliSession = {
  userId: '1000012345',
  deviceId: '2000098765',
  cookies: { sessionid: 'tok' },
  cookieHeader: 'sessionid=tok',
  sessionToken: 'tok'
}
const versions = { pcVersion: '3.2.1', runtimeVersion: '7.7.7' }
const available: DoubaoStatusLookup = { active: true, group: 'group-1', checkedIn: false, streakDays: 1, lastCheckinDate: null, rewardAmount: null }
const done: DoubaoStatusLookup = { active: true, group: 'group-1', checkedIn: true, streakDays: 2, lastCheckinDate: '2026-12-23', rewardAmount: 200 }

function plugin(overrides: ClickHandlerDeps = {}) {
  const deps: ClickHandlerDeps = {
    platform: 'win32',
    env: {},
    home: 'C:\\Users\\test',
    now: () => Date.parse('2026-12-23T02:00:00Z'),
    sleep: async () => {},
    readSession: async () => session,
    resolveVersions: async () => versions,
    lookupStatus: async () => available,
    resolveExecutable: async () => 'D:\\Custom\\Doubao\\Doubao.exe',
    listProcesses: async () => [],
    clickButton: async () => ({ ok: true, clicked: true }),
    closeApp: async () => true,
    ...overrides
  }
  return testPlugin({ manifest, ...createHandlers(deps) })
}

describe('Doubao click check-in plugin handlers', () => {
  it('reports inactive without looking at the desktop app when there is no campaign', async () => {
    const p = plugin({ lookupStatus: async () => ({ active: false, reason: 'no-task' }) })
    expect(await p.inspectCheckin('daily')).toEqual({ state: 'inactive' })
  })

  it('asks the user to quit Doubao when it is running without accessibility', async () => {
    const p = plugin({ listProcesses: async () => [{ processId: 1, commandLine: '"C:\\Doubao.exe"' }] })
    const result = await p.inspectCheckin('daily')
    expect(result.state).toBe('needs_action')
    expect(result.message).toContain('请先完全退出')
  })

  it('reports available, then clicks, confirms through status, closes Doubao and returns the receipt', async () => {
    let reads = 0
    const clickButton = vi.fn(async () => ({ ok: true as const, clicked: true as const }))
    const closeApp = vi.fn(async () => true)
    const p = plugin({
      lookupStatus: async () => (++reads <= 2 ? available : done),
      clickButton,
      closeApp
    })
    expect(await p.inspectCheckin('daily')).toMatchObject({ state: 'available', subject: '1000012345', serviceDay: '2026-12-23', streakDays: 1 })
    const receipt = await p.claimCheckin('daily', { expectedSubject: '1000012345', expectedDay: '2026-12-23' })
    expect(receipt).toMatchObject({
      state: 'claimed',
      subject: '1000012345',
      serviceDay: '2026-12-23',
      streakDays: 2,
      reward: { amount: 200 }
    })
    expect(clickButton).toHaveBeenCalledTimes(1)
    expect(closeApp).toHaveBeenCalledTimes(1)
  })

  it('does not click when the account or day changed', async () => {
    const clickButton = vi.fn(async () => ({ ok: true as const, clicked: true as const }))
    const p = plugin({ clickButton })
    const receipt = await p.claimCheckin('daily', { expectedSubject: '999', expectedDay: '2026-12-23' })
    expect(receipt).toMatchObject({ state: 'failed', subject: '1000012345' })
    expect(clickButton).not.toHaveBeenCalled()
  })

  it('maps a failed click, an unknown result and a timeout appropriately', async () => {
    const failedClick = plugin({ clickButton: async () => ({ ok: false, code: 'button-not-found' }) })
    expect(await failedClick.claimCheckin('daily', { expectedSubject: '1000012345', expectedDay: '2026-12-23' })).toMatchObject({ state: 'failed' })
    const unconfirmedClick = plugin({ clickButton: async () => ({ ok: false, code: 'automation-failed' }) })
    expect(await unconfirmedClick.claimCheckin('daily', { expectedSubject: '1000012345', expectedDay: '2026-12-23' })).toMatchObject({ state: 'unconfirmed' })
    const neverConfirmed = plugin({ lookupStatus: async () => available })
    expect(await neverConfirmed.claimCheckin('daily', { expectedSubject: '1000012345', expectedDay: '2026-12-23' })).toMatchObject({ state: 'unconfirmed' })
  })

  it('returns done without clicking when already checked in and reports unsupported platforms', async () => {
    const clickButton = vi.fn()
    const p = plugin({ lookupStatus: async () => done, clickButton })
    expect(await p.claimCheckin('daily', { expectedSubject: '1000012345', expectedDay: '2026-12-23' })).toMatchObject({ state: 'done', subject: '1000012345', serviceDay: '2026-12-23' })
    expect(clickButton).not.toHaveBeenCalled()
    const linux = plugin({ platform: 'linux' })
    expect(await linux.inspectCheckin('daily')).toMatchObject({ state: 'needs_action' })
  })
})
