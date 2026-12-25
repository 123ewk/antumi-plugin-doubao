import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { testPlugin, type TestPluginOptions } from '@antumi/plugin-sdk/testing'
import manifest from '../manifest.json' with { type: 'json' }
import type { DoubaoCliSession } from '../../../shared/doubao-auth.js'
import { DoubaoError } from '../../../shared/doubao-errors.js'
import type { DoubaoStatusLookup } from '../../../shared/doubao-status.js'
import { AUTO_CHECKIN_SLOTS, AUTO_FINE_JITTER_MS, readAutoCheckinState, writeAutoCheckinState } from '../../../shared/doubao-auto-checkin.js'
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

const tempDirs: string[] = []
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const tempDataDir = () => { const dir = mkdtempSync(path.join(os.tmpdir(), 'doubao-protocol-auto-')); tempDirs.push(dir); return dir }
const localTime = (hour: number, minute: number) => new Date(2026, 11, 24, hour, minute, 0, 0).getTime()

function plugin(overrides: ProtocolHandlerDeps = {}, options: Pick<TestPluginOptions, 'settings' | 'dataDir' | 'answers'> = {}) {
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
  return testPlugin({ manifest, answers: { notify: async () => ({ shown: 1 }), ...options.answers }, ...options, ...createHandlers(deps) })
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

  it('reports a failed quota read when the answer has no balance', async () => {
    const p = plugin({ lookupQuota: async () => { throw new DoubaoError('invalid', '豆包没有返回额度余额') } })
    await expect(p.quota('doubao')).rejects.toThrow('读取豆包额度失败')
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

describe('protocol scheduled auto check-in', () => {
  it('does nothing by default when not enabled', async () => {
    const dataDir = tempDataDir()
    const readSession = vi.fn(async () => session)
    const p = plugin({ now: () => localTime(14, 0), readSession }, { dataDir })
    await p.schedule('afternoon-1400')
    await p.schedule('afternoon-catchup-late')
    expect(readSession).not.toHaveBeenCalled()
    expect(await readAutoCheckinState(dataDir)).toBeNull()
  })

  it('uses a random afternoon slot, jitter and submits once, then stops later slots', async () => {
    const dataDir = tempDataDir()
    let current = localTime(13, 30)
    const sleep = vi.fn(async () => {})
    const submit = vi.fn(async () => ({ kind: 'claimed' as const, streakDays: 3, rewardAmount: 200, lastCheckinDate: '2026-12-24' }))
    const p = plugin({
      now: () => current,
      sleep,
      randomInt: (max) => max === AUTO_CHECKIN_SLOTS.length ? 1 : 1234,
      submit
    }, { settings: { autoCheckin: true }, dataDir })
    await p.schedule('afternoon-1330')
    expect(submit).not.toHaveBeenCalled()
    expect(await readAutoCheckinState(dataDir)).toMatchObject({ day: '2026-12-24', targetMinute: 14 * 60 })
    current = localTime(14, 0)
    await p.schedule('afternoon-1400')
    expect(submit).toHaveBeenCalledTimes(1)
    expect((submit.mock.calls[0] as unknown[] | undefined)?.[2]).toBe('group-1')
    expect(sleep).toHaveBeenCalledWith(1234)
    expect(await readAutoCheckinState(dataDir)).toMatchObject({ result: 'done' })
    await p.schedule('afternoon-1430')
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('catches up once at a later hourly trigger after 15:30 when the afternoon window was missed', async () => {
    const dataDir = tempDataDir()
    const readSession = vi.fn(async () => session)
    const submit = vi.fn(async () => ({ kind: 'claimed' as const, streakDays: 1, rewardAmount: 200, lastCheckinDate: '2026-12-24' }))
    const p = plugin({ now: () => localTime(16, 10), readSession, submit }, { settings: { autoCheckin: true }, dataDir })
    await p.schedule('afternoon-catchup-late')
    expect(submit).toHaveBeenCalledTimes(1)
    expect(await readAutoCheckinState(dataDir)).toMatchObject({ result: 'done' })
    await p.schedule('afternoon-catchup-end')
    expect(submit).toHaveBeenCalledTimes(1)
    expect(readSession).toHaveBeenCalledTimes(1)
  })

  it('stops for the day after an explicit failure, unconfirmed result, inactive or already done', async () => {
    for (const [outcome, expected] of [
      [{ kind: 'failed', reason: 'refused', serviceCode: 710010702 }, 'failed'],
      [{ kind: 'unconfirmed' }, 'failed'],
      [{ kind: 'inactive' }, 'inactive']
    ] as const) {
      const dataDir = tempDataDir()
      const submit = vi.fn(async () => outcome as never)
      const p = plugin({ now: () => localTime(14, 0), submit, randomInt: () => 1 }, { settings: { autoCheckin: true }, dataDir })
      await p.schedule('afternoon-1400')
      expect(submit).toHaveBeenCalledTimes(1)
      expect(await readAutoCheckinState(dataDir)).toMatchObject({ result: expected })
      await p.schedule('afternoon-1430')
      expect(submit).toHaveBeenCalledTimes(1)
    }
    const inactiveDir = tempDataDir()
    const submit = vi.fn()
    const inactive = plugin({ now: () => localTime(14, 0), lookupStatus: async () => ({ active: false, reason: 'no-task' }), submit, randomInt: () => 1 }, { settings: { autoCheckin: true }, dataDir: inactiveDir })
    await inactive.schedule('afternoon-1400')
    expect(submit).not.toHaveBeenCalled()
    expect(await readAutoCheckinState(inactiveDir)).toMatchObject({ result: 'inactive' })
  })

  it('does not mark the day attempted when desktop config is unavailable, so a later slot can still retry', async () => {
    const dataDir = tempDataDir()
    let configReady = false
    const submit = vi.fn(async () => ({ kind: 'claimed' as const, streakDays: 1, rewardAmount: 200, lastCheckinDate: '2026-12-24' }))
    const p = plugin({
      now: () => localTime(14, 0),
      randomInt: () => 1,
      resolveDesktop: async () => configReady ? config : null,
      submit
    }, { settings: { autoCheckin: true }, dataDir })
    await p.schedule('afternoon-1400')
    expect(submit).not.toHaveBeenCalled()
    expect((await readAutoCheckinState(dataDir))?.result).toBeUndefined()
    configReady = true
    await p.schedule('afternoon-1430')
    expect(submit).toHaveBeenCalledTimes(1)
  })
  it('pauses on a non-login submit failure, notifies, persists across days and resets through the command', async () => {
    const dataDir = tempDataDir()
    let current = localTime(14, 0)
    const submit = vi.fn(async (): Promise<Awaited<ReturnType<typeof import('./doubao-protocol-checkin.js').submitDoubaoProtocolCheckin>>> => ({ kind: 'failed', reason: 'refused', serviceCode: 710010702 }))
    const p = plugin({ now: () => current, randomInt: () => 1, submit }, { settings: { autoCheckin: true }, dataDir })
    await p.schedule('afternoon-1400')
    expect(submit).toHaveBeenCalledTimes(1)
    expect(await readAutoCheckinState(dataDir)).toMatchObject({ paused: { reason: expect.stringContaining('710010702'), code: 710010702 } })
    expect(p.calls.some((call) => call.method === 'notify')).toBe(true)
    current = new Date(2026, 11, 25, 14, 0, 0, 0).getTime()
    await p.schedule('afternoon-1400')
    expect(submit).toHaveBeenCalledTimes(1)
    expect(await p.command('reset-auto-checkin')).toMatchObject({ notice: expect.stringContaining('已清除') })
    expect((await readAutoCheckinState(dataDir))?.paused).toBeUndefined()
    submit.mockImplementation(async () => ({ kind: 'claimed' as const, streakDays: 1, rewardAmount: 200, lastCheckinDate: '2026-12-26' }))
    current = new Date(2026, 11, 26, 14, 0, 0, 0).getTime()
    await p.schedule('afternoon-1400')
    expect(submit).toHaveBeenCalledTimes(2)
  })

  it('does not pause on login expiry', async () => {
    const dataDir = tempDataDir()
    const submit = vi.fn(async () => ({ kind: 'auth-expired' as const, submitted: true }))
    const p = plugin({ now: () => localTime(14, 0), randomInt: () => 1, submit }, { settings: { autoCheckin: true }, dataDir })
    await p.schedule('afternoon-1400')
    const state = await readAutoCheckinState(dataDir)
    expect(state).toMatchObject({ result: 'failed' })
    expect(state?.paused).toBeUndefined()
  })

  it('reads today state before decrypting the CLI session when done or paused', async () => {
    const doneDir = tempDataDir()
    await writeAutoCheckinState(doneDir, { version: 1, day: '2026-12-24', subject: '1000012345', targetMinute: 840, result: 'done' })
    const readDone = vi.fn(async () => session)
    const donePlugin = plugin({ now: () => localTime(14, 30), readSession: readDone, readActiveUserId: async () => '1000012345' }, { settings: { autoCheckin: true }, dataDir: doneDir })
    await donePlugin.schedule('afternoon-1430')
    expect(readDone).not.toHaveBeenCalled()

    const pausedDir = tempDataDir()
    await writeAutoCheckinState(pausedDir, { version: 1, day: '2026-12-23', subject: '1000012345', targetMinute: 840, paused: { at: 1, reason: 'test' } })
    const readPaused = vi.fn(async () => session)
    const pausedPlugin = plugin({ now: () => localTime(14, 30), readSession: readPaused }, { settings: { autoCheckin: true }, dataDir: pausedDir })
    await pausedPlugin.schedule('afternoon-1430')
    expect(readPaused).not.toHaveBeenCalled()

    const switchedDir = tempDataDir()
    await writeAutoCheckinState(switchedDir, { version: 1, day: '2026-12-24', subject: '999', targetMinute: 840, result: 'done' })
    const submitAfterSwitch = vi.fn(async () => ({ kind: 'claimed' as const, streakDays: 1, rewardAmount: 200, lastCheckinDate: '2026-12-24' }))
    const switched = plugin({
      now: () => localTime(14, 0),
      readActiveUserId: async () => '1000012345',
      submit: submitAfterSwitch,
      randomInt: (max) => max === AUTO_CHECKIN_SLOTS.length ? 1 : 0
    }, { settings: { autoCheckin: true }, dataDir: switchedDir })
    await switched.schedule('afternoon-1400')
    expect(submitAfterSwitch).toHaveBeenCalledTimes(1)
    expect(await readAutoCheckinState(switchedDir)).toMatchObject({ subject: '1000012345', result: 'done' })
  })

})
