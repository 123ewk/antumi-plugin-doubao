import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  DOUBAO_ORIGIN,
  buildDoubaoHeaders,
  combineSignals,
  doubaoPost,
  readDoubaoEnvelope,
  type DoubaoHttpDeps
} from '../../../shared/doubao-api.js'
import type { DoubaoCliSession } from '../../../shared/doubao-auth.js'
import { DoubaoError, authCodeError, normalizeCode } from '../../../shared/doubao-errors.js'
import type { DoubaoDesktopConfig } from './desktop-config.js'
import type { DoubaoFingerprint } from './fingerprint.js'
import { DEFAULT_BDMS_INIT, signDoubaoUrl, type SignDoubaoRequest } from './signer.js'

const LANDING_GET_PATH = '/alice/ug/campaign/landing/get'
const LANDING_REPORT_PATH = '/alice/ug/campaign/landing/report'
const CHECKIN_PATH = '/alice/ug/campaign/landing/checkin'
const DETAIL_PATH = '/alice/ug/campaign/v3/detail/'
const REQUEST_TIMEOUT_MS = 20_000

const LandingGetData = z.looseObject({
  landing_cards: z.array(z.looseObject({
    task_code: z.string().optional(),
    card_code: z.string().optional(),
    card_id: z.string().optional(),
    buttons: z.array(z.looseObject({ button_id: z.string().optional() })).optional()
  })).optional()
})

const CheckinData = z.looseObject({
  checked_in: z.boolean().optional(),
  continuous_days: z.number().int().nonnegative().optional(),
  reward_amount: z.number().optional()
})

const DetailData = z.looseObject({
  tasks: z.array(z.looseObject({
    campaign_code: z.string().optional(),
    daily_checkin: z.looseObject({
      continuous_days: z.number().int().nonnegative().optional(),
      last_checkin_date: z.string().optional(),
      reward: z.looseObject({ reward_amount: z.number().optional() }).nullish()
    }).nullish()
  })).optional()
})

export type SignUrl = (request: SignDoubaoRequest, options?: { signal?: AbortSignal }) => Promise<string>

export type ProtocolSubmitDeps = DoubaoHttpDeps & {
  signal?: AbortSignal
  timeoutMs?: number
  sign?: SignUrl
}

export type ProtocolSubmitOutcome =
  | {
      kind: 'claimed'
      streakDays: number | null
      rewardAmount: number | null
      lastCheckinDate: string | null
    }
  | { kind: 'done'; streakDays: number | null; lastCheckinDate: string | null }
  | { kind: 'inactive' }
  | { kind: 'auth-expired'; submitted: boolean }
  | { kind: 'failed'; reason: 'request' | 'sign' | 'refused'; serviceCode?: number }
  | { kind: 'unconfirmed' }

// Runs the desktop client's landing sequence once: landing/get -> best-effort click report ->
// landing/checkin (signed with a_bogus), then a read-only detail lookup for the actual result.
// The write request is sent at most once; anything ambiguous after it returns `unconfirmed`.
export async function submitDoubaoProtocolCheckin(
  session: DoubaoCliSession,
  config: DoubaoDesktopConfig,
  group: string,
  fingerprint: DoubaoFingerprint,
  deps: ProtocolSubmitDeps = {}
): Promise<ProtocolSubmitOutcome> {
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS
  const webTabId = randomUUID()
  let msToken = ''
  const headers = buildDoubaoHeaders(session.cookieHeader, { userAgent: config.userAgent, chromiumMajor: config.chromiumMajor })
  const sign = deps.sign ?? signDoubaoUrl

  const urlOf = (route: string, signedUrl?: string): string => {
    if (signedUrl) return signedUrl
    const query = new URLSearchParams({ ...config.params, web_tab_id: webTabId })
    if (msToken) query.set('msToken', msToken)
    return `${DOUBAO_ORIGIN}${route}?${query.toString()}`
  }

  const send = async (url: string, payload: string): Promise<{ envelope: Record<string, unknown>; response: Response }> => {
    const response = await doubaoPost(url, headers, payload, combineSignals(timeoutMs, deps.signal), deps)
    const nextToken = response.headers.get('x-ms-token')
    if (nextToken) msToken = nextToken
    const envelope = await readDoubaoEnvelope(response)
    return { envelope, response }
  }

  const post = async (route: string, body: Record<string, unknown>, signed = false): Promise<Record<string, unknown>> => {
    const payload = JSON.stringify(body)
    let url = urlOf(route)
    if (signed) {
      try {
        url = await sign({ sdkSource: config.sdkSource, url, body: payload, userAgent: config.userAgent, fingerprint, initArgs: DEFAULT_BDMS_INIT }, deps.signal ? { signal: deps.signal } : {})
      } catch {
        throw new DoubaoError('invalid', '豆包请求签名失败')
      }
    }
    const { envelope } = await send(url, payload)
    return envelope
  }

  let landing: Record<string, unknown>
  try {
    landing = await post(LANDING_GET_PATH, { scene: group, badge_counts: { incentive: 1 } })
  } catch (error) {
    if (error instanceof DoubaoError && error.kind === 'auth-expired') return { kind: 'auth-expired', submitted: false }
    return { kind: 'failed', reason: 'request' }
  }
  const cards = LandingGetData.safeParse(landing.data).data?.landing_cards ?? []
  const card = cards.find((entry) => entry.task_code === 'daily_signin' || entry.card_code === 'daily_signin')
  if (card?.card_id) {
    const button = card.buttons?.find((entry) => entry.button_id === 'checkin') ?? card.buttons?.[0]
    try {
      await post(LANDING_REPORT_PATH, {
        event_type: 'user_operate',
        biz_event_name: 'check_in',
        card_event: { card_id: card.card_id, button_id: button?.button_id || 'checkin', event_id: randomUUID() }
      }, true)
    } catch {
      // Click telemetry is best-effort, as in the verified desktop sequence; the check-in call is what matters.
    }
  }

  const checkinBody = JSON.stringify({ scene: group })
  let signedUrl: string
  try {
    signedUrl = await sign({
      sdkSource: config.sdkSource,
      url: urlOf(CHECKIN_PATH),
      body: checkinBody,
      userAgent: config.userAgent,
      fingerprint,
      initArgs: DEFAULT_BDMS_INIT
    }, deps.signal ? { signal: deps.signal } : {})
  } catch {
    return { kind: 'failed', reason: 'sign' }
  }

  // The single write attempt. Once this fetch starts, any non-definitive answer is unconfirmed.
  let response: Response
  try {
    response = await doubaoPost(signedUrl, headers, checkinBody, combineSignals(timeoutMs, deps.signal), deps)
    const nextToken = response.headers.get('x-ms-token')
    if (nextToken) msToken = nextToken
  } catch {
    return { kind: 'unconfirmed' }
  }
  if (response.status === 401 || response.status === 403) return { kind: 'auth-expired', submitted: true }
  if (response.status < 200 || response.status >= 300) return { kind: 'unconfirmed' }
  const raw = await response.json().catch(() => null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'unconfirmed' }
  const answer = raw as Record<string, unknown>
  const code = normalizeCode(answer.code as number | string | undefined)
  const auth = authCodeError(code)
  if (auth) return { kind: 'auth-expired', submitted: true }
  const data = CheckinData.safeParse(answer.data).data
  if (code !== 0 || data?.checked_in !== true) {
    return { kind: 'failed', reason: 'refused', ...(code !== null ? { serviceCode: code } : {}) }
  }

  // Confirm with the read-only detail lookup and pick the service's own receipt fields.
  let lastCheckinDate: string | null = null
  let streakDays = data.continuous_days ?? null
  let rewardAmount = data.reward_amount ?? null
  try {
    const detail = await post(DETAIL_PATH, { campaign_group_code: group })
    const tasks = DetailData.safeParse(detail.data).data?.tasks ?? []
    const checkin = tasks.find((entry) => entry.campaign_code === 'daily_signin')?.daily_checkin
    if (checkin) {
      if (checkin.continuous_days !== undefined) streakDays = checkin.continuous_days
      if (checkin.last_checkin_date) lastCheckinDate = checkin.last_checkin_date
      if (checkin.reward?.reward_amount !== undefined) rewardAmount = checkin.reward.reward_amount
    }
  } catch {
    // The write was accepted; the host re-inspects after the claim anyway.
  }
  return { kind: 'claimed', streakDays, rewardAmount, lastCheckinDate }
}
