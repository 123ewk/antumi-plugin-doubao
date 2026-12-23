import { describe, expect, it, vi } from 'vitest'
import type { DoubaoCliSession } from '../../../shared/doubao-auth.js'
import { submitDoubaoProtocolCheckin } from './doubao-protocol-checkin.js'
import type { DoubaoDesktopConfig } from './desktop-config.js'
import type { DoubaoFingerprint } from './fingerprint.js'

const session: DoubaoCliSession = {
  userId: '1000012345',
  deviceId: '2000098765',
  cookies: { sessionid: 'tok' },
  cookieHeader: 'sessionid=tok',
  sessionToken: 'tok'
}

const config: DoubaoDesktopConfig = {
  params: {
    aid: '582478',
    device_id: '2000098765',
    pc_version: '3.2.1',
    doubao_pc_version: '3.2.1',
    chromium_version: '999.0.1.2',
    runtime_version: '7.7.7',
    web_id: '9876543210123456',
    tea_uuid: '2234567890123456',
    fp: 'verify_1234567890123456',
    version_code: '20800'
  },
  userAgent: 'Mozilla/5.0 Chrome/999.0.0.0 SamanthaDoubao/3.2.1',
  chromiumMajor: '999',
  pcVersion: '3.2.1',
  chromiumVersion: '999.0.1.2',
  sdkVersion: '1.2.0',
  sdkSource: 'fake'
}

const fingerprint: DoubaoFingerprint = {
  screenWidth: 1920,
  screenHeight: 1080,
  hardwareConcurrency: 4,
  deviceMemoryGiB: 8,
  platform: 'Win32',
  language: 'zh-CN',
  uptimeMs: 1000
}

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

describe('Doubao protocol check-in submission', () => {
  it('runs landing/get -> report -> signed checkin once and confirms through detail', async () => {
    const calls: Array<{ url: URL; body: string; headers: Record<string, string> }> = []
    const fetchImpl = vi.fn(async (input: unknown, init?: { body?: unknown; headers?: unknown }) => {
      const url = new URL(String(input))
      calls.push({ url, body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      if (url.pathname === '/alice/ug/campaign/landing/get') {
        return response({ code: 0, data: { landing_cards: [{ task_code: 'daily_signin', card_id: 'card-1', buttons: [{ button_id: 'checkin' }] }] } }, 200, { 'x-ms-token': 'ms-1' })
      }
      if (url.pathname === '/alice/ug/campaign/landing/report') return response({ code: 0 })
      if (url.pathname === '/alice/ug/campaign/landing/checkin') return response({ code: 0, data: { checked_in: true, continuous_days: 3, reward_amount: 200 } })
      if (url.pathname === '/alice/ug/campaign/v3/detail/') {
        return response({ code: 0, data: { tasks: [{ campaign_code: 'daily_signin', daily_checkin: { continuous_days: 3, last_checkin_date: '2026-12-23', reward: { reward_amount: 200 } } }] } })
      }
      return response({ code: 404 }, 404)
    }) as unknown as typeof fetch
    const sign = vi.fn(async (request: { url: string }) => `${request.url}&a_bogus=signed`)
    const outcome = await submitDoubaoProtocolCheckin(session, config, 'group-1', fingerprint, { fetchImpl, sign })
    expect(outcome).toEqual({ kind: 'claimed', streakDays: 3, rewardAmount: 200, lastCheckinDate: '2026-12-23' })
    expect(calls.map((call) => call.url.pathname)).toEqual([
      '/alice/ug/campaign/landing/get',
      '/alice/ug/campaign/landing/report',
      '/alice/ug/campaign/landing/checkin',
      '/alice/ug/campaign/v3/detail/'
    ])
    expect(sign).toHaveBeenCalledTimes(2)
    const checkin = calls[2]!
    expect(checkin.url.searchParams.get('a_bogus')).toBe('signed')
    expect(checkin.url.searchParams.get('msToken')).toBe('ms-1')
    expect(checkin.url.searchParams.get('device_id')).toBe('2000098765')
    expect(checkin.headers.Cookie).toBe('sessionid=tok')
    expect(JSON.parse(checkin.body)).toEqual({ scene: 'group-1' })
  })

  it('returns unconfirmed without retrying when the single check-in request fails or gets an unclear answer', async () => {
    let checkinCalls = 0
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/ug/campaign/landing/get') return response({ code: 0, data: { landing_cards: [] } })
      if (url.pathname === '/alice/ug/campaign/landing/checkin') {
        checkinCalls += 1
        throw new Error('connection reset')
      }
      return response({ code: 0 })
    }) as unknown as typeof fetch
    const outcome = await submitDoubaoProtocolCheckin(session, config, 'group-1', fingerprint, {
      fetchImpl,
      sign: async (request) => `${request.url}&a_bogus=signed`
    })
    expect(outcome).toEqual({ kind: 'unconfirmed' })
    expect(checkinCalls).toBe(1)
  })

  it('treats a changed success response shape as unconfirmed, not a refusal', async () => {
    let checkinCalls = 0
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/ug/campaign/landing/get') return response({ code: 0, data: { landing_cards: [] } })
      if (url.pathname === '/alice/ug/campaign/landing/checkin') {
        checkinCalls += 1
        return response({ code: 0, data: { checked_now: true } })
      }
      return response({ code: 0 })
    }) as unknown as typeof fetch
    const outcome = await submitDoubaoProtocolCheckin(session, config, 'group-1', fingerprint, {
      fetchImpl,
      sign: async (request) => `${request.url}&a_bogus=signed`
    })
    expect(outcome).toEqual({ kind: 'unconfirmed' })
    expect(checkinCalls).toBe(1)
  })

  it('reports a definite service refusal as failed and confirmed detail fields with renamed keys', async () => {
    const refused = vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/ug/campaign/landing/get') return response({ code: 0, data: { landing_cards: [] } })
      if (url.pathname === '/alice/ug/campaign/landing/checkin') return response({ code: 710010702, data: null })
      return response({ code: 0 })
    }) as unknown as typeof fetch
    expect(await submitDoubaoProtocolCheckin(session, config, 'group-1', fingerprint, {
      fetchImpl: refused,
      sign: async (request) => `${request.url}&a_bogus=signed`
    })).toEqual({ kind: 'failed', reason: 'refused', serviceCode: 710010702 })

    const renamedDetail = vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/ug/campaign/landing/get') return response({ code: 0, data: { landing_cards: [] } })
      if (url.pathname === '/alice/ug/campaign/landing/checkin') return response({ code: 0, data: { checked_in: true } })
      if (url.pathname === '/alice/ug/campaign/v3/detail/') {
        return response({ code: 0, data: { tasks: [{ campaign_code: 'daily_checkin_v2', sign_in_state: { checked_in_today: true, streak_days: 6, last_signin_date: '2026-12-23', reward_amount: 200 } }] } })
      }
      return response({ code: 0 })
    }) as unknown as typeof fetch
    expect(await submitDoubaoProtocolCheckin(session, config, 'group-1', fingerprint, {
      fetchImpl: renamedDetail,
      sign: async (request) => `${request.url}&a_bogus=signed`
    })).toEqual({ kind: 'claimed', streakDays: 6, rewardAmount: 200, lastCheckinDate: '2026-12-23' })
  })

  it('reports a signing failure before any check-in request is sent', async () => {
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/ug/campaign/landing/get') return response({ code: 0, data: { landing_cards: [] } })
      return response({ code: 0 })
    }) as unknown as typeof fetch
    const outcome = await submitDoubaoProtocolCheckin(session, config, 'group-1', fingerprint, {
      fetchImpl,
      sign: async () => { throw new Error('sdk failed') }
    })
    expect(outcome).toEqual({ kind: 'failed', reason: 'sign' })
    expect(fetchImpl).not.toHaveBeenCalledWith(expect.stringContaining('/landing/checkin'), expect.anything(), expect.anything(), expect.anything(), expect.anything())
  })
})
