import { z } from 'zod'
import {
  buildDoubaoHeaders,
  buildDoubaoRequestParams,
  buildDoubaoUrl,
  combineSignals,
  doubaoPost,
  readDoubaoEnvelope,
  requireOkCode,
  type DoubaoHttpDeps
} from './doubao-api.js'
import type { DoubaoCliSession } from './doubao-auth.js'
import type { DoubaoClientVersions } from './doubao-client-versions.js'
import { DoubaoError, normalizeCode } from './doubao-errors.js'
import { shanghaiDay } from './doubao-time.js'

const LAUNCH_PATH = '/alice/user/launch'
const DETAIL_PATH = '/alice/ug/campaign/v3/detail/'
const REQUEST_TIMEOUT_MS = 15_000

const LaunchData = z.looseObject({
  ug_campaign_info: z.looseObject({
    campaign_group_code: z.string().optional()
  }).nullish()
})

const DailyCheckin = z.looseObject({
  checked_in_today: z.boolean().optional(),
  continuous_days: z.number().int().nonnegative().optional(),
  last_checkin_date: z.string().optional(),
  reward: z.looseObject({ reward_amount: z.number().optional() }).nullish()
})

const DetailData = z.looseObject({
  tasks: z.array(z.looseObject({
    campaign_code: z.string().optional(),
    daily_checkin: DailyCheckin.nullish()
  })).optional()
})

export type DoubaoActiveStatus = {
  active: true
  group: string
  checkedIn: boolean
  streakDays: number | null
  lastCheckinDate: string | null
  rewardAmount: number | null
}

export type DoubaoStatusLookup =
  | DoubaoActiveStatus
  | { active: false; reason: 'no-campaign' | 'no-task' }

export type DoubaoStatusDeps = DoubaoHttpDeps & {
  signal?: AbortSignal
  timeoutMs?: number
}

// Reads today's check-in state with the read-only endpoints only. A missing campaign group or
// missing daily_signin task means there is no activity now/any more (inactive), never an error or a
// hardcoded fallback campaign.
export async function lookupDoubaoStatus(
  session: DoubaoCliSession,
  versions: DoubaoClientVersions,
  deps: DoubaoStatusDeps = {}
): Promise<DoubaoStatusLookup> {
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS
  const params = buildDoubaoRequestParams(session.deviceId, {
    pc_version: versions.pcVersion,
    runtime_version: versions.runtimeVersion
  })
  const headers = buildDoubaoHeaders(session.cookieHeader)
  const launchResponse = await doubaoPost(
    buildDoubaoUrl(LAUNCH_PATH, params),
    headers,
    JSON.stringify({ aid: '582478' }),
    combineSignals(timeoutMs, deps.signal),
    deps
  )
  const launch = await readDoubaoEnvelope(launchResponse)
  const launchCode = normalizeCode(launch.code as number | string | undefined)
  if (launchCode !== 0) {
    throw new DoubaoError('http', `豆包活动接口返回错误（错误码 ${launchCode ?? 'unknown'}）`, launchCode !== null ? { serviceCode: launchCode } : {})
  }
  const group = LaunchData.safeParse(launch.data).data?.ug_campaign_info?.campaign_group_code?.trim() ?? ''
  if (!group) return { active: false, reason: 'no-campaign' }

  const detailResponse = await doubaoPost(
    buildDoubaoUrl(DETAIL_PATH, params),
    headers,
    JSON.stringify({ campaign_group_code: group }),
    combineSignals(timeoutMs, deps.signal),
    deps
  )
  const detail = await requireOkCode(detailResponse, '豆包签到状态查询失败')
  const tasks = DetailData.safeParse(detail.data).data?.tasks ?? []
  const task = tasks.find((entry) => entry.campaign_code === 'daily_signin')
  const checkin = task?.daily_checkin
  if (!task || !checkin || typeof checkin.checked_in_today !== 'boolean') {
    return { active: false, reason: 'no-task' }
  }
  return {
    active: true,
    group,
    checkedIn: checkin.checked_in_today,
    streakDays: typeof checkin.continuous_days === 'number' ? checkin.continuous_days : null,
    lastCheckinDate: checkin.last_checkin_date ?? null,
    rewardAmount: typeof checkin.reward?.reward_amount === 'number' ? checkin.reward.reward_amount : null
  }
}

// The day the service's answer belongs to: the date the service reported for a completed check-in,
// otherwise today in the service's timezone (Asia/Shanghai).
export function serviceDayOf(status: DoubaoStatusLookup, now: number = Date.now()): string {
  if (status.active && status.checkedIn && status.lastCheckinDate && /^\d{4}-\d{2}-\d{2}$/.test(status.lastCheckinDate)) {
    return status.lastCheckinDate
  }
  return shanghaiDay(now)
}
