import { z } from 'zod'
import { DoubaoError } from './doubao-errors.js'
import {
  buildDoubaoHeaders,
  buildDoubaoRequestParams,
  buildDoubaoUrl,
  combineSignals,
  doubaoPost,
  requireOkCode,
  type DoubaoHttpDeps
} from './doubao-api.js'
import type { DoubaoCliSession } from './doubao-auth.js'

const QUOTA_SUMMARY_PATH = '/alice/commerce/sale/subscription/quota/summary/'
const REQUEST_TIMEOUT_MS = 15_000

const QuotaSummary = z.looseObject({
  data: z.looseObject({
    quota_remaining_amount: z.union([z.string(), z.number()]).optional(),
    current_subscription: z.looseObject({
      display: z.looseObject({
        product_name: z.string().optional(),
        short_name: z.string().optional()
      }).nullish()
    }).nullish()
  }).nullish()
})

export function normalizeBalance(raw: string | number | undefined): string | null {
  if (raw === undefined) return null
  const text = String(raw).replace(/,/g, '').trim()
  return /^\d+(?:\.\d+)?$/.test(text) ? text : null
}

export type DoubaoQuota = {
  plan: string | null
  balance: string
}

export type DoubaoQuotaDeps = DoubaoHttpDeps & {
  signal?: AbortSignal
  timeoutMs?: number
}

export async function lookupDoubaoQuota(session: DoubaoCliSession, deps: DoubaoQuotaDeps = {}): Promise<DoubaoQuota> {
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS
  const params = buildDoubaoRequestParams(session.deviceId)
  const response = await doubaoPost(
    buildDoubaoUrl(QUOTA_SUMMARY_PATH, params),
    buildDoubaoHeaders(session.cookieHeader),
    '{}',
    combineSignals(timeoutMs, deps.signal),
    deps
  )
  const envelope = await requireOkCode(response, '无法读取豆包额度余额')
  const parsed = QuotaSummary.safeParse(envelope)
  if (!parsed.success) throw new DoubaoError('invalid', '豆包额度回答无法识别')
  const data = parsed.data.data
  const raw = data?.quota_remaining_amount
  // Some accounts (for example team/subscription accounts) return a plan with no balance field.
  // The plugin quota contract requires a wallet or a window, so an omitted balance is shown as 0.
  const balance = raw === undefined ? '0' : normalizeBalance(raw)
  if (balance === null) throw new DoubaoError('invalid', '豆包额度余额格式无法识别')
  const display = data?.current_subscription?.display
  return {
    balance,
    plan: display?.short_name?.trim() || display?.product_name?.trim() || null
  }
}
