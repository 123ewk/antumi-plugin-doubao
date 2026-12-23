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

const CampaignInfo = z.looseObject({
  campaign_group_code: z.string().optional(),
  group_code: z.string().optional(),
  campaign_group: z.string().optional()
})

const LaunchData = z.looseObject({
  ug_campaign_info: CampaignInfo.nullish()
})

const DetailData = z.looseObject({
  tasks: z.array(z.unknown()).optional()
})

const CHECKED_KEYS = ['checked_in_today', 'checked_in', 'is_checked_in', 'today_checked_in'] as const
const STREAK_KEYS = ['continuous_days', 'streak_days', 'consecutive_days'] as const
const LAST_DATE_KEYS = ['last_checkin_date', 'last_check_in_date', 'last_signin_date'] as const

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

export type DailyCheckinFields = {
  checkedIn: boolean | null
  streakDays: number | null
  lastCheckinDate: string | null
  rewardAmount: number | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function booleanField(record: Record<string, unknown>, keys: readonly string[]): boolean | null {
  for (const key of keys) if (typeof record[key] === 'boolean') return record[key]
  return null
}

function numberField(record: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  }
  return null
}

function stringField(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

// A task's daily check-in block: the known key first, then any nested object carrying a recognizable
// checked boolean, so a renamed campaign_code or wrapper key does not turn an active campaign into
// "no activity". Unknown shapes are left for the caller to report as an unreadable answer.
function checkinObjectOf(task: Record<string, unknown>): Record<string, unknown> | null {
  if (isRecord(task.daily_checkin)) return task.daily_checkin
  for (const value of Object.values(task)) {
    if (isRecord(value) && booleanField(value, CHECKED_KEYS) !== null) return value
  }
  if (booleanField(task, CHECKED_KEYS) !== null) return task
  return null
}

export function findDailyCheckin(tasks: readonly unknown[]): Record<string, unknown> | null {
  const records = tasks.filter(isRecord)
  const exact = records.find((task) => task.campaign_code === 'daily_signin')
  if (exact) {
    const checkin = checkinObjectOf(exact)
    if (!checkin) throw new DoubaoError('invalid', '豆包签到任务格式无法识别')
    return checkin
  }
  const matches = records.flatMap((task) => {
    const checkin = checkinObjectOf(task)
    return checkin ? [checkin] : []
  })
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) {
    const semantic = records.filter((task) => {
      if (!checkinObjectOf(task)) return false
      const label = [task.campaign_code, task.task_code, task.task_kind].filter((value) => typeof value === 'string').join(' ')
      return /sign|check.?in|签到/i.test(label)
    })
    if (semantic.length === 1) return checkinObjectOf(semantic[0]!)!
    throw new DoubaoError('invalid', '豆包签到任务无法唯一识别')
  }
  return null
}

export function readDailyCheckin(checkin: Record<string, unknown>): DailyCheckinFields {
  const reward = isRecord(checkin.reward) ? checkin.reward : null
  return {
    checkedIn: booleanField(checkin, CHECKED_KEYS),
    streakDays: numberField(checkin, STREAK_KEYS),
    lastCheckinDate: stringField(checkin, LAST_DATE_KEYS),
    rewardAmount: numberField(checkin, ['reward_amount']) ?? (reward ? numberField(reward, ['reward_amount']) : null)
  }
}

// Reads today's check-in state with the read-only endpoints only. A missing campaign group or
// missing daily_signin task means there is no activity now/any more (inactive), never an error or a
// hardcoded fallback campaign. If a campaign exists but its task fields changed shape, this throws
// an invalid-answer error so callers show "unknown" instead of falsely reporting no activity.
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
  if (!isRecord(launch.data)) throw new DoubaoError('invalid', '豆包活动接口回答无法识别')
  const info = LaunchData.safeParse(launch.data).data?.ug_campaign_info
  const group = (info?.campaign_group_code ?? info?.group_code ?? info?.campaign_group ?? '').trim()
  if (!group) return { active: false, reason: 'no-campaign' }

  const detailResponse = await doubaoPost(
    buildDoubaoUrl(DETAIL_PATH, params),
    headers,
    JSON.stringify({ campaign_group_code: group }),
    combineSignals(timeoutMs, deps.signal),
    deps
  )
  const detail = await requireOkCode(detailResponse, '豆包签到状态查询失败')
  const data = DetailData.safeParse(detail.data).data
  if (!data || !Array.isArray(data.tasks)) throw new DoubaoError('invalid', '豆包活动详情缺少任务列表')
  const checkin = findDailyCheckin(data.tasks)
  if (!checkin) {
    if (data.tasks.length === 0) return { active: false, reason: 'no-task' }
    throw new DoubaoError('invalid', '豆包活动任务格式无法识别')
  }
  const fields = readDailyCheckin(checkin)
  if (fields.checkedIn === null) throw new DoubaoError('invalid', '豆包签到任务缺少今日签到状态')
  return {
    active: true,
    group,
    checkedIn: fields.checkedIn,
    streakDays: fields.streakDays,
    lastCheckinDate: fields.lastCheckinDate,
    rewardAmount: fields.rewardAmount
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
