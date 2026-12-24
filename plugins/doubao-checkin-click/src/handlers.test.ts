import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { testPlugin, type TestPluginOptions } from '@antumi/plugin-sdk/testing'
import manifest from '../manifest.json' with { type: 'json' }
import type { DoubaoCliSession } from '../../../shared/doubao-auth.js'
import type { DoubaoStatusLookup } from '../../../shared/doubao-status.js'
import { AUTO_CHECKIN_SLOTS, AUTO_FINE_JITTER_MS, readAutoCheckinState } from '../../../shared/doubao-auto-checkin.js'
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

const tempDirs: string[] = []
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const tempDataDir = () => { const dir = mkdtempSync(path.join(os.tmpdir(), 'doubao-auto-checkin-')); tempDirs.push(dir); return dir }
const localTime = (hour: number, minute: number) => new Date(2026, 11, 24, hour, minute, 0, 0).getTime()

function plugin(overrides: ClickHandlerDeps = {}, options: Pick<TestPluginOptions, 'settings' | 'dataDir' | 'answers'> = {}) {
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
  return testPlugin({ manifest, answers: { notify: async () => ({ shown: 1 }), ...options.answers }, ...options, ...createHandlers(deps) })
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

describe('scheduled auto check-in', () => {
  it('does nothing by default when the user has not turned it on', async () => {
    const dataDir = tempDataDir()
    const readSession = vi.fn(async () => session)
    const p = plugin({ now: () => localTime(14, 0), readSession }, { dataDir })
    await p.schedule('afternoon-1400')
    await p.schedule('afternoon-catchup-late')
    expect(readSession).not.toHaveBeenCalled()
    expect(await readAutoCheckinState(dataDir)).toBeNull()
  })

  it('picks a random afternoon slot, clicks once with jitter, records the day and stops later slots', async () => {
    const dataDir = tempDataDir()
    let current = localTime(13, 30)
    let reads = 0
    const clickButton = vi.fn(async () => ({ ok: true as const, clicked: true as const }))
    const closeApp = vi.fn(async () => true)
    const sleep = vi.fn(async () => {})
    const p = plugin({
      now: () => current,
      readSession: async () => session,
      resolveVersions: async () => versions,
      lookupStatus: async () => (++reads <= 1 ? available : done),
      listProcesses: async () => [],
      clickButton,
      closeApp,
      sleep,
      randomInt: (max) => max === AUTO_CHECKIN_SLOTS.length ? 1 : 1234
    }, { settings: { autoCheckin: true }, dataDir })
    await p.schedule('afternoon-1330')
    expect(clickButton).not.toHaveBeenCalled()
    expect(await readAutoCheckinState(dataDir)).toMatchObject({ day: '2026-12-24', targetMinute: 14 * 60 })
    current = localTime(13, 50)
    await p.schedule('afternoon-1400')
    expect(clickButton).not.toHaveBeenCalled()
    current = localTime(14, 0)
    await p.schedule('afternoon-1400')
    expect(clickButton).toHaveBeenCalledTimes(1)
    expect(closeApp).toHaveBeenCalledTimes(1)
    expect(sleep).toHaveBeenCalledWith(AUTO_FINE_JITTER_MS >= 1234 ? 1234 : expect.any(Number))
    expect(await readAutoCheckinState(dataDir)).toMatchObject({ result: 'done' })
    await p.schedule('afternoon-1430')
    expect(clickButton).toHaveBeenCalledTimes(1)
  })

  it('catches up at the first ten-minute trigger after 15:30 when Antumi opens later that day', async () => {
    const dataDir = tempDataDir()
    let reads = 0
    const clickButton = vi.fn(async () => ({ ok: true as const, clicked: true as const }))
    const p = plugin({
      now: () => localTime(16, 10),
      readSession: async () => session,
      resolveVersions: async () => versions,
      lookupStatus: async () => (++reads <= 1 ? available : done),
      listProcesses: async () => [],
      clickButton,
      closeApp: async () => true,
      sleep: async () => {}
    }, { settings: { autoCheckin: true }, dataDir })
    await p.schedule('afternoon-catchup-late')
    expect(clickButton).toHaveBeenCalledTimes(1)
    expect(await readAutoCheckinState(dataDir)).toMatchObject({ result: 'done' })
    await p.schedule('afternoon-catchup-end')
    expect(clickButton).toHaveBeenCalledTimes(1)
  })

  it('skips an already running normal app and retries at a later slot without marking the day attempted', async () => {
    const dataDir = tempDataDir()
    let running = [{ processId: 1, commandLine: '"C:\\Doubao.exe"' }]
    let checked = false
    const clickButton = vi.fn(async () => { checked = true; return { ok: true as const, clicked: true as const } })
    const p = plugin({
      now: () => localTime(14, 0),
      readSession: async () => session,
      resolveVersions: async () => versions,
      lookupStatus: async () => (checked ? done : available),
      listProcesses: async () => running,
      clickButton,
      closeApp: async () => true,
      sleep: async () => {},
      randomInt: (max) => max === AUTO_CHECKIN_SLOTS.length ? 1 : 0
    }, { settings: { autoCheckin: true }, dataDir })
    await p.schedule('afternoon-1400')
    expect(clickButton).not.toHaveBeenCalled()
    expect(await readAutoCheckinState(dataDir)).toMatchObject({ day: '2026-12-24' })
    expect((await readAutoCheckinState(dataDir))?.result).toBeUndefined()
    running = []
    await p.schedule('afternoon-1430')
    expect(clickButton).toHaveBeenCalledTimes(1)
  })

  it('records inactive, done and failed outcomes without retrying them later that day', async () => {
    const inactiveDir = tempDataDir()
    const clickButton = vi.fn()
    const inactive = plugin({
      now: () => localTime(14, 0),
      readSession: async () => session,
      resolveVersions: async () => versions,
      lookupStatus: async () => ({ active: false, reason: 'no-campaign' }),
      clickButton,
      randomInt: () => 1
    }, { settings: { autoCheckin: true }, dataDir: inactiveDir })
    await inactive.schedule('afternoon-1400')
    expect(clickButton).not.toHaveBeenCalled()
    expect(await readAutoCheckinState(inactiveDir)).toMatchObject({ result: 'inactive' })

    const failedDir = tempDataDir()
    let reads = 0
    const failedClick = vi.fn(async () => ({ ok: false as const, code: 'button-not-found' }))
    const failed = plugin({
      now: () => localTime(14, 0),
      readSession: async () => session,
      resolveVersions: async () => versions,
      lookupStatus: async () => (++reads <= 1 ? available : done),
      listProcesses: async () => [],
      clickButton: failedClick,
      closeApp: async () => true,
      sleep: async () => {},
      randomInt: () => 1
    }, { settings: { autoCheckin: true }, dataDir: failedDir })
    await failed.schedule('afternoon-1400')
    expect(failedClick).toHaveBeenCalledTimes(1)
    expect(await readAutoCheckinState(failedDir)).toMatchObject({ result: 'failed' })
    await failed.schedule('afternoon-1430')
    expect(failedClick).toHaveBeenCalledTimes(1)
  })
  it('pauses after an explicit click failure, notifies, stays paused on later days and resets through the command', async () => {
    const dataDir = tempDataDir()
    let current = localTime(14, 0)
    let checked = false
    const clickButton = vi.fn(async (): Promise<{ ok: true; clicked: true } | { ok: false; code: string }> => ({ ok: false, code: 'button-not-found' }))
    const p = plugin({
      now: () => current,
      readSession: async () => session,
      resolveVersions: async () => versions,
      lookupStatus: async () => (checked ? done : available),
      listProcesses: async () => [],
      clickButton,
      closeApp: async () => true,
      sleep: async () => {},
      randomInt: () => 1
    }, { settings: { autoCheckin: true }, dataDir })
    await p.schedule('afternoon-1400')
    expect(clickButton).toHaveBeenCalledTimes(1)
    expect(await readAutoCheckinState(dataDir)).toMatchObject({ paused: { code: 'button-not-found' } })
    expect(p.calls.some((call) => call.method === 'notify')).toBe(true)
    current = new Date(2026, 11, 25, 14, 0, 0, 0).getTime()
    await p.schedule('afternoon-1400')
    expect(clickButton).toHaveBeenCalledTimes(1)
    expect(await p.command('reset-auto-checkin')).toMatchObject({ notice: expect.stringContaining('已清除') })
    expect((await readAutoCheckinState(dataDir))?.paused).toBeUndefined()
    checked = false
    clickButton.mockImplementation(async () => { checked = true; return { ok: true as const, clicked: true as const } })
    current = new Date(2026, 11, 26, 14, 0, 0, 0).getTime()
    await p.schedule('afternoon-1400')
    expect(clickButton).toHaveBeenCalledTimes(2)
  })

})
