import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'

// Scheduled auto check-in declares five fixed points in the afternoon local-time window
// 13:30–15:30. One of them is chosen per service day in the plugin's data directory, and a small
// random delay is added before the click so runs do not happen on an exact minute.
export const AUTO_CHECKIN_SLOTS = [
  { id: 'afternoon-1330', hour: 13, minute: 30, cron: '30 13 * * *' },
  { id: 'afternoon-1400', hour: 14, minute: 0, cron: '0 14 * * *' },
  { id: 'afternoon-1430', hour: 14, minute: 30, cron: '30 14 * * *' },
  { id: 'afternoon-1500', hour: 15, minute: 0, cron: '0 15 * * *' },
  { id: 'afternoon-1530', hour: 15, minute: 30, cron: '30 15 * * *' }
] as const

// After the afternoon window, Antumi may be opened later the same day. Antumi has no app-start
// event, so these triggers check every ten minutes after 15:30; the first one after opening runs
// within ten minutes, and none run again once the day is recorded.
export const AUTO_CATCHUP_SCHEDULES = [
  { id: 'afternoon-catchup-early', cron: '40,50 15 * * *' },
  { id: 'afternoon-catchup-late', cron: '*/10 16-23 * * *' },
  { id: 'afternoon-catchup-end', cron: '55 23 * * *' }
] as const
export const AUTO_SCHEDULE_DECLARATIONS = [
  ...AUTO_CHECKIN_SLOTS.map(({ id, cron }) => ({ id, cron })),
  ...AUTO_CATCHUP_SCHEDULES.map(({ id, cron }) => ({ id, cron }))
]
export const AUTO_WINDOW_END_MINUTE = 15 * 60 + 30
export const AUTO_FINE_JITTER_MS = 8_000
const STATE_FILE = 'auto-checkin.json'

const AutoCheckinState = z.object({
  version: z.literal(1),
  day: z.string(),
  subject: z.string(),
  targetMinute: z.number().int().min(0).max(1439),
  attemptedAt: z.number().optional(),
  result: z.enum(['attempted', 'done', 'inactive', 'unconfirmed', 'failed']).optional(),
  // Set on a non-login failure after an actual attempt. Persists across days until the user
  // clears it (the reset command, or turning auto check-in off and back on when observed).
  paused: z.object({
    at: z.number(),
    reason: z.string().max(300),
    code: z.union([z.number(), z.string()]).optional()
  }).optional()
})
export type AutoCheckinState = z.infer<typeof AutoCheckinState>

export function localDateKey(time: number): string {
  const date = new Date(time)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

export async function readAutoCheckinState(dataDir: string): Promise<AutoCheckinState | null> {
  const raw = await readFile(path.join(dataDir, STATE_FILE), 'utf8').catch(() => null)
  if (!raw) return null
  try {
    const parsed = AutoCheckinState.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export async function writeAutoCheckinState(dataDir: string, state: AutoCheckinState): Promise<void> {
  await mkdir(dataDir, { recursive: true })
  const file = path.join(dataDir, STATE_FILE)
  const temp = `${file}.${process.pid}.tmp`
  try {
    await writeFile(temp, JSON.stringify(state), 'utf8')
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

export async function resetAutoCheckinPause(dataDir: string): Promise<boolean> {
  const state = await readAutoCheckinState(dataDir)
  if (!state?.paused) return false
  const { paused: _paused, ...rest } = state
  await writeAutoCheckinState(dataDir, rest)
  return true
}

export type AutoPauseNotice = { title: string; body: string }
export type AutoNotifyHost = { call(method: 'notify', params: { title: string; body: string }): Promise<unknown> }

// Persist the pause before telling the user, so the next scheduled trigger cannot retry. Notification
// is best-effort (a headless run has no one to notify) and never throws back into the schedule.
export async function pauseAutoCheckin(
  host: AutoNotifyHost,
  dataDir: string,
  state: AutoCheckinState,
  at: number,
  reason: string,
  code: number | string | undefined,
  notice: AutoPauseNotice
): Promise<void> {
  const written = await writeAutoCheckinState(dataDir, {
    ...state,
    result: 'failed',
    paused: { at, reason: reason.slice(0, 300), ...(code !== undefined ? { code } : {}) }
  }).then(() => true, () => false)
  if (!written) return
  await host.call('notify', { title: notice.title, body: notice.body.slice(0, 300) }).catch(() => {})
}
