import { describe, expect, it, vi } from 'vitest'
import type { DoubaoCliSession } from './doubao-auth.js'
import { DoubaoError } from './doubao-errors.js'
import { lookupDoubaoStatus, serviceDayOf } from './doubao-status.js'
import { shanghaiDay } from './doubao-time.js'
import { lookupDoubaoQuota, normalizeBalance } from './doubao-quota.js'

const session: DoubaoCliSession = {
  userId: '1000012345',
  deviceId: '2000098765',
  cookies: { sessionid: 'tok' },
  cookieHeader: 'sessionid=tok',
  sessionToken: 'tok'
}
const versions = { pcVersion: '9.8.7', runtimeVersion: '6.5.4' }

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function fetchSequence(handler: (url: string, init: { body?: unknown; headers?: unknown } | undefined) => Response | Promise<Response>) {
  return vi.fn(async (input: unknown, init?: { body?: unknown; headers?: unknown }) => handler(String(input), init)) as unknown as typeof fetch
}

describe('Doubao read-only check-in status', () => {
  it('reads launch then detail with the CLI device id and dynamic versions, and reports the day state', async () => {
    const calls: Array<{ url: URL; body: string; headers: Record<string, string> }> = []
    const fetchImpl = fetchSequence((url, init) => {
      const parsed = new URL(url)
      calls.push({ url: parsed, body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      if (parsed.pathname === '/alice/user/launch') return response({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'group-dynamic' } } })
      return response({ code: 0, data: { tasks: [{ campaign_code: 'daily_signin', daily_checkin: { checked_in_today: true, continuous_days: 2, last_checkin_date: '2026-12-22', reward: { reward_amount: 200 } } }] } })
    })
    const status = await lookupDoubaoStatus(session, versions, { fetchImpl })
    expect(status).toEqual({ active: true, group: 'group-dynamic', checkedIn: true, streakDays: 2, lastCheckinDate: '2026-12-22', rewardAmount: 200 })
    expect(calls.map((call) => call.url.pathname)).toEqual(['/alice/user/launch', '/alice/ug/campaign/v3/detail/'])
    expect(JSON.parse(calls[0]!.body)).toEqual({ aid: '582478' })
    expect(JSON.parse(calls[1]!.body)).toEqual({ campaign_group_code: 'group-dynamic' })
    expect(calls[1]!.url.searchParams.get('device_id')).toBe('2000098765')
    expect(calls[1]!.url.searchParams.get('pc_version')).toBe('9.8.7')
    expect(calls[1]!.url.searchParams.get('runtime_version')).toBe('6.5.4')
    expect(calls[1]!.headers.Cookie).toBe('sessionid=tok')
    expect(serviceDayOf(status, Date.parse('2026-12-23T01:00:00Z'))).toBe('2026-12-22')
  })

  it('treats an empty campaign group or a missing daily_signin task as inactive, never a hardcoded fallback', async () => {
    const fetchNoCampaign = fetchSequence(() => response({ code: 0, data: { ug_campaign_info: { campaign_group_code: '' } } }))
    expect(await lookupDoubaoStatus(session, versions, { fetchImpl: fetchNoCampaign })).toEqual({ active: false, reason: 'no-campaign' })
    expect(fetchNoCampaign).toHaveBeenCalledTimes(1)

    const fetchNoTask = fetchSequence((url) => new URL(url).pathname === '/alice/user/launch'
      ? response({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'group-1' } } })
      : response({ code: 0, data: { tasks: [] } }))
    expect(await lookupDoubaoStatus(session, versions, { fetchImpl: fetchNoTask })).toEqual({ active: false, reason: 'no-task' })
  })

  it('keeps matching an active campaign when a task or wrapper keyword is renamed', async () => {
    const renamedTask = fetchSequence((url) => new URL(url).pathname === '/alice/user/launch'
      ? response({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'group-dynamic' } } })
      : response({ code: 0, data: { tasks: [{ campaign_code: 'daily_checkin_v2', daily_checkin: { checked_in_today: false, continuous_days: 4 } }] } }))
    expect(await lookupDoubaoStatus(session, versions, { fetchImpl: renamedTask })).toMatchObject({ active: true, group: 'group-dynamic', checkedIn: false, streakDays: 4 })

    const renamedWrapper = fetchSequence((url) => new URL(url).pathname === '/alice/user/launch'
      ? response({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'group-dynamic' } } })
      : response({ code: 0, data: { tasks: [{ campaign_code: 'sign_in_task', sign_in_state: { is_checked_in: true, streak_days: 5, last_signin_date: '2026-12-22', reward_amount: 200 } }] } }))
    expect(await lookupDoubaoStatus(session, versions, { fetchImpl: renamedWrapper })).toEqual({ active: true, group: 'group-dynamic', checkedIn: true, streakDays: 5, lastCheckinDate: '2026-12-22', rewardAmount: 200 })
  })

  it('reports an unreadable answer instead of falsely showing no activity', async () => {
    const malformedTask = fetchSequence((url) => new URL(url).pathname === '/alice/user/launch'
      ? response({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'group-dynamic' } } })
      : response({ code: 0, data: { tasks: [{ campaign_code: 'daily_signin', daily_checkin: { continuous_days: 1 } }] } }))
    await expect(lookupDoubaoStatus(session, versions, { fetchImpl: malformedTask })).rejects.toMatchObject({ kind: 'invalid' })

    const missingTasks = fetchSequence((url) => new URL(url).pathname === '/alice/user/launch'
      ? response({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'group-dynamic' } } })
      : response({ code: 0, data: {} }))
    await expect(lookupDoubaoStatus(session, versions, { fetchImpl: missingTasks })).rejects.toMatchObject({ kind: 'invalid' })

    const unknownTasks = fetchSequence((url) => new URL(url).pathname === '/alice/user/launch'
      ? response({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'group-dynamic' } } })
      : response({ code: 0, data: { tasks: [{ campaign_code: 'other_task', payload: { foo: 1 } }] } }))
    await expect(lookupDoubaoStatus(session, versions, { fetchImpl: unknownTasks })).rejects.toMatchObject({ kind: 'invalid' })
  })

  it('classifies expired sign-in and HTTP failures', async () => {
    const auth = fetchSequence(() => response({ code: 10003 }))
    await expect(lookupDoubaoStatus(session, versions, { fetchImpl: auth })).rejects.toMatchObject({ kind: 'auth-expired', details: { serviceCode: 10003 } })
    const http = fetchSequence(() => response({}, 503))
    await expect(lookupDoubaoStatus(session, versions, { fetchImpl: http })).rejects.toMatchObject({ kind: 'http', details: { httpStatus: 503 } })
    expect(serviceDayOf({ active: false, reason: 'no-campaign' }, Date.parse('2026-12-23T01:00:00Z'))).toBe(shanghaiDay(Date.parse('2026-12-23T01:00:00Z')))
  })

  it('does not retry a read only lookup when fetch fails', async () => {
    const failing = vi.fn(async () => { throw new Error('offline') }) as unknown as typeof fetch
    await expect(lookupDoubaoStatus(session, versions, { fetchImpl: failing })).rejects.toBeInstanceOf(DoubaoError)
    expect(failing).toHaveBeenCalledTimes(1)
  })
})

describe('Doubao quota reading', () => {
  it('parses balance and plan using only the CLI device id', async () => {
    let seenUrl: URL | null = null
    const fetchImpl = fetchSequence((url) => {
      seenUrl = new URL(url)
      return response({ code: 0, data: { quota_remaining_amount: '9,865', current_subscription: { display: { product_name: '个人订阅', short_name: '免费体验' } } } })
    })
    expect(await lookupDoubaoQuota(session, { fetchImpl })).toEqual({ balance: '9865', plan: '免费体验' })
    expect(seenUrl).not.toBeNull()
    expect(seenUrl!.pathname).toBe('/alice/commerce/sale/subscription/quota/summary/')
    expect(seenUrl!.searchParams.get('device_id')).toBe('2000098765')
    expect(normalizeBalance('1,2,3.5')).toBe('123.5')
    expect(normalizeBalance('abc')).toBeNull()
  })

  it('fails clearly on expired sign-in and treats an omitted balance as a failed read', async () => {
    const auth = fetchSequence(() => response({ code: 10003 }))
    await expect(lookupDoubaoQuota(session, { fetchImpl: auth })).rejects.toMatchObject({ kind: 'auth-expired' })
    const empty = fetchSequence(() => response({ code: 0, data: {} }))
    await expect(lookupDoubaoQuota(session, { fetchImpl: empty })).rejects.toMatchObject({ kind: 'invalid' })
    const planOnly = fetchSequence(() => response({ code: 0, data: { current_subscription: { display: { product_name: '个人订阅', short_name: '免费体验' } } } }))
    await expect(lookupDoubaoQuota(session, { fetchImpl: planOnly })).rejects.toMatchObject({ kind: 'invalid' })
    const zero = fetchSequence(() => response({ code: 0, data: { quota_remaining_amount: 0 } }))
    expect(await lookupDoubaoQuota(session, { fetchImpl: zero })).toEqual({ balance: '0', plan: null })
    const bad = fetchSequence(() => response({ code: 0, data: { quota_remaining_amount: 'abc' } }))
    await expect(lookupDoubaoQuota(session, { fetchImpl: bad })).rejects.toMatchObject({ kind: 'invalid' })
  })
})
