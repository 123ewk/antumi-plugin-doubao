import { describe, expect, it, vi } from 'vitest'
import { testPlugin } from '@antumi/plugin-sdk/testing'
import manifest from '../manifest.json' with { type: 'json' }
import type { DoubaoCliSession } from '../../../shared/doubao-auth.js'
import type { DoubaoStatusLookup } from '../../../shared/doubao-status.js'
import { createHandlers, type ProtocolHandlerDeps } from './handlers.js'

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
const config = {
  params: { device_id: '2000098765' },
  userAgent: 'Mozilla/5.0 Chrome/999.0.0.0',
  chromiumMajor: '999',
  pcVersion: '3.2.1',
  chromiumVersion: '999.0.1.2',
  sdkVersion: '1.2.0',
  sdkSource: 'fake'
}
const fingerprint = { screenWidth: 1920, screenHeight: 1080, hardwareConcurrency: 4, deviceMemoryGiB: 8, platform: 'Win32', language: 'zh-CN', uptimeMs: 1000 }

function plugin(overrides: ProtocolHandlerDeps = {}) {
  const deps: ProtocolHandlerDeps = {
    platform: 'win32',
    env: {},
    home: 'C:\\Users\\test',
    now: () => Date.parse('2026-12-23T02:00:00Z'),
    readSession: async () => session,
    resolveVersions: async () => versions,
    lookupStatus: async () => available,
    resolveDesktop: async () => config,
    collectFingerprint: async () => fingerprint,
    submit: async () => ({ kind: 'claimed', streakDays: 2, rewardAmount: 200, lastCheckinDate: '2026-12-23' }),
    ...overrides
  }
  return testPlugin({ manifest, ...createHandlers(deps) })
}

describe('Doubao protocol check-in plugin handlers', () => {
  it('reads the quota with subject and wallet, and reports inactive without activity', async () => {
    const p = plugin({
      lookupQuota: async () => ({ balance: '9865', plan: '免费体验' }),
      lookupStatus: async () => ({ active: false, reason: 'no-task' })
    })
    expect(await p.quota('doubao')).toEqual({ subject: '1000012345', plan: '免费体验', wallet: { balance: '9865' } })
    expect(await p.inspectCheckin('daily')).toEqual({ state: 'inactive' })
  })

  it('asks for the desktop app when versions are unavailable and for login when signed out', async () => {
    expect(await plugin({ resolveVersions: async () => null }).inspectCheckin('daily')).toMatchObject({ state: 'needs_action' })
    expect(await plugin({ readSession: async () => null }).inspectCheckin('daily')).toMatchObject({ state: 'needs_action' })
    expect(await plugin({ platform: 'linux' }).inspectCheckin('daily')).toMatchObject({ state: 'needs_action' })
  })

  it('submits once after checking subject and day and maps the receipt', async () => {
    let reads = 0
    const submit = vi.fn(async () => ({ kind: 'claimed' as const, streakDays: 3, rewardAmount: 200, lastCheckinDate: '2026-12-23' }))
    const p = plugin({ lookupStatus: async () => (++reads <= 2 ? available : done), submit })
    expect(await p.inspectCheckin('daily')).toMatchObject({ state: 'available', subject: '1000012345', serviceDay: '2026-12-23' })
    const receipt = await p.claimCheckin('daily', { expectedSubject: '1000012345', expectedDay: '2026-12-23' })
    expect(receipt).toMatchObject({ state: 'claimed', subject: '1000012345', serviceDay: '2026-12-23', streakDays: 3, reward: { amount: 200 } })
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('never submits when the account or day changed or when already checked in', async () => {
    const submit = vi.fn()
    const changed = plugin({ submit })
    expect(await changed.claimCheckin('daily', { expectedSubject: '999', expectedDay: '2026-12-23' })).toMatchObject({ state: 'failed' })
    expect(await changed.claimCheckin('daily', { expectedSubject: '1000012345', expectedDay: '2026-12-22' })).toMatchObject({ state: 'failed' })
    expect(submit).not.toHaveBeenCalled()
    const already = plugin({ lookupStatus: async () => done, submit })
    expect(await already.claimCheckin('daily', { expectedSubject: '1000012345', expectedDay: '2026-12-23' })).toMatchObject({ state: 'done', subject: '1000012345' })
    expect(submit).not.toHaveBeenCalled()
  })

  it('maps submission outcomes to host receipts', async () => {
    const claim = (outcome: unknown) => plugin({ submit: async () => outcome as never }).claimCheckin('daily', { expectedSubject: '1000012345', expectedDay: '2026-12-23' })
    expect(await claim({ kind: 'unconfirmed' })).toMatchObject({ state: 'unconfirmed', subject: '1000012345' })
    expect(await claim({ kind: 'failed', reason: 'refused', serviceCode: 710010702 })).toMatchObject({ state: 'failed', subject: '1000012345' })
    expect(await claim({ kind: 'auth-expired', submitted: true })).toMatchObject({ state: 'failed' })
    expect(await claim({ kind: 'inactive' })).toEqual({ state: 'inactive' })
  })
})
