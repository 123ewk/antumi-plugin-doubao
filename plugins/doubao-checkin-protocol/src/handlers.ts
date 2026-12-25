import { randomInt } from 'node:crypto'
import { PluginError, pickText, type PluginCallFields, type PluginCheckins, type PluginCommands, type PluginQuotas, type PluginSchedules } from '@antumi/plugin-sdk'
import { doubaoCliLoginRoot, pluginHome, readDoubaoCliSession, resolveActiveDoubaoUserId, type DoubaoCliSession } from '../../../shared/doubao-auth.js'
import { resolveDoubaoClientVersions, type DoubaoClientVersions } from '../../../shared/doubao-client-versions.js'
import { DoubaoError } from '../../../shared/doubao-errors.js'
import { lookupDoubaoQuota } from '../../../shared/doubao-quota.js'
import { lookupDoubaoStatus, serviceDayOf, type DoubaoStatusDeps, type DoubaoStatusLookup } from '../../../shared/doubao-status.js'
import { shanghaiDay } from '../../../shared/doubao-time.js'
import {
  AUTO_CATCHUP_SCHEDULES,
  AUTO_CHECKIN_SLOTS,
  AUTO_FINE_JITTER_MS,
  AUTO_WINDOW_END_MINUTE,
  localDateKey,
  pauseAutoCheckin,
  readAutoCheckinState,
  resetAutoCheckinPause,
  writeAutoCheckinState,
  type AutoCheckinState
} from '../../../shared/doubao-auto-checkin.js'
import { resolveDoubaoDesktopConfig, type DoubaoDesktopConfig } from './desktop-config.js'
import { collectFingerprint, type DoubaoFingerprint } from './fingerprint.js'
import { submitDoubaoProtocolCheckin, type SignUrl } from './doubao-protocol-checkin.js'

export type ProtocolHandlerDeps = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  now?: () => number
  readSession?: () => Promise<DoubaoCliSession | 'unsupported-sign-in' | null>
  readActiveUserId?: () => Promise<string | null>
  resolveVersions?: () => Promise<DoubaoClientVersions | null>
  resolveDesktop?: () => Promise<DoubaoDesktopConfig | null>
  collectFingerprint?: () => Promise<DoubaoFingerprint | null>
  lookupStatus?: (session: DoubaoCliSession, versions: DoubaoClientVersions, deps: DoubaoStatusDeps) => Promise<DoubaoStatusLookup>
  lookupQuota?: typeof lookupDoubaoQuota
  submit?: typeof submitDoubaoProtocolCheckin
  fetchImpl?: typeof fetch
  sign?: SignUrl
  sleep?: (ms: number) => Promise<void>
  randomInt?: (maxExclusive: number) => number
}

function text(context: Pick<PluginCallFields, 'locale'>, zh: string, en: string): string {
  return pickText({ 'zh-CN': zh, en }, context.locale)
}

function errorDetail(error: DoubaoError): string {
  const code = error.details.serviceCode
  return code !== undefined ? `（错误码 ${code}）` : ''
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function createHandlers(deps: ProtocolHandlerDeps = {}): { quotas: PluginQuotas; checkins: PluginCheckins; schedules: PluginSchedules; commands: PluginCommands } {
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const home = deps.home ?? pluginHome(env)
  const now = deps.now ?? Date.now
  const readSession = deps.readSession ?? (() => readDoubaoCliSession({ platform, env, home }))
  const readActiveUserId = deps.readActiveUserId ?? (() => resolveActiveDoubaoUserId(doubaoCliLoginRoot(env, platform, home)))
  const resolveVersions = deps.resolveVersions ?? (() => resolveDoubaoClientVersions({ platform, env, home }))
  const resolveDesktop = deps.resolveDesktop ?? (() => resolveDoubaoDesktopConfig({ platform, env, home }))
  const readFingerprint = deps.collectFingerprint ?? (() => collectFingerprint({ platform, env }))
  const readStatus = deps.lookupStatus ?? lookupDoubaoStatus
  const readQuota = deps.lookupQuota ?? lookupDoubaoQuota
  const submit = deps.submit ?? submitDoubaoProtocolCheckin
  const sleep = deps.sleep ?? defaultSleep
  const nextRandomInt = deps.randomInt ?? ((maxExclusive: number) => randomInt(maxExclusive))

  const quotaError = (error: unknown, context: PluginCallFields): PluginError => {
    if (error instanceof DoubaoError) {
      if (error.kind === 'auth-expired') return new PluginError(text(context, '豆包登录已过期，请在终端重新运行 doubao login', 'Your Doubao sign-in has expired; run doubao login again in a terminal'))
      if (error.kind === 'network' && context.signal.aborted) return new PluginError(text(context, '已取消', 'Canceled'))
      return new PluginError(text(context, `读取豆包额度失败${errorDetail(error)}，请稍后再试`, 'Could not read the Doubao balance — try again later'))
    }
    return new PluginError(text(context, '读取豆包额度失败，请稍后再试', 'Could not read the Doubao balance — try again later'))
  }

  const runAutoCheckin = async (context: PluginCallFields, inWindow: boolean): Promise<void> => {
    if (platform !== 'win32' || context.settings.autoCheckin !== true || context.signal.aborted) return
    const dataDir = context.dataDir
    const current = now()
    const day = localDateKey(current)
    // Check today's local state before decrypting the CLI sign-in; a completed or paused day must
    // not pay for DPAPI on every schedule wake-up.
    let state = await readAutoCheckinState(dataDir).catch(() => null)
    if (state?.paused) return
    if (state?.day === day && state.result) {
      const activeUserId = await readActiveUserId().catch(() => null)
      if (activeUserId === null || activeUserId === state.subject) return
    }
    const session = await readSession().catch(() => null)
    if (!session || session === 'unsupported-sign-in') return
    const local = new Date(current)
    const localMinute = local.getHours() * 60 + local.getMinutes()
    const save = (next: AutoCheckinState) => writeAutoCheckinState(dataDir, next).then(() => true, () => false)
    if (!state || state.day !== day || state.subject !== session.userId) {
      let targetMinute = localMinute
      if (inWindow) {
        const slot = AUTO_CHECKIN_SLOTS[nextRandomInt(AUTO_CHECKIN_SLOTS.length)]
        if (!slot) return
        targetMinute = slot.hour * 60 + slot.minute
      }
      state = { version: 1, day, subject: session.userId, targetMinute }
      if (!(await save(state))) return
    }
    if (state.result) return
    if (inWindow) {
      if (localMinute < state.targetMinute || localMinute > AUTO_WINDOW_END_MINUTE) return
    } else if (localMinute <= AUTO_WINDOW_END_MINUTE) {
      return
    }
    const versions = await resolveVersions().catch(() => null)
    if (!versions || context.signal.aborted) return
    let status: DoubaoStatusLookup
    try {
      status = await readStatus(session, versions, { signal: context.signal, fetchImpl: deps.fetchImpl })
    } catch {
      return
    }
    if (!status.active || status.checkedIn) {
      await save({ ...state, attemptedAt: current, result: status.active ? 'done' : 'inactive' })
      return
    }
    const config = await resolveDesktop().catch(() => null)
    if (!config) return
    const fingerprint = await readFingerprint().catch(() => null)
    if (!fingerprint || context.signal.aborted) return
    const attempted: AutoCheckinState = { ...state, attemptedAt: current, result: 'attempted' }
    if (!(await save(attempted))) return
    const delay = inWindow ? nextRandomInt(AUTO_FINE_JITTER_MS + 1) : 0
    if (delay > 0) await sleep(delay)
    if (context.signal.aborted) return
    const finish = async (result: NonNullable<AutoCheckinState['result']>) => { await save({ ...attempted, result }) }
    const pause = async (reason: string, code?: string | number) => {
      const title = text(context, '豆包定时自动签到已暂停', 'Doubao scheduled auto check-in paused')
      const body = text(context, `原因：${reason}。为避免反复尝试消耗当天领取资格或触发风控，后续定时自动签到已暂停。登录过期不会暂停；修复后可在 Antumi 命令面板运行「重置定时自动签到」恢复。`, `Reason: ${reason}. Scheduled auto check-in is paused to avoid repeated attempts that may use today's eligibility or trigger risk controls. Login expiry does not pause it. After fixing, run "Reset scheduled check-in" in the Antumi command palette to resume.`)
      await pauseAutoCheckin(context.host, dataDir, attempted, current, reason, code, { title, body })
    }
    let outcome: Awaited<ReturnType<typeof submit>>
    try {
      outcome = await submit(session, config, status.group, fingerprint, {
        signal: context.signal,
        fetchImpl: deps.fetchImpl,
        ...(deps.sign ? { sign: deps.sign } : {})
      })
    } catch {
      await pause(text(context, '签到提交异常，结果未确认', 'The check-in submission failed with an unconfirmed result'), 'unconfirmed')
      return
    }
    if (outcome.kind === 'claimed' || outcome.kind === 'done') await finish('done')
    else if (outcome.kind === 'inactive') await finish('inactive')
    else if (outcome.kind === 'auth-expired') await finish('failed')
    else if (outcome.kind === 'unconfirmed') await pause(text(context, '签到提交结果未确认', 'The check-in submission result is unconfirmed'), 'unconfirmed')
    else {
      const codeNote = outcome.serviceCode !== undefined ? text(context, `（错误码 ${outcome.serviceCode}）`, ` (code ${outcome.serviceCode})`) : ''
      const reason = outcome.reason === 'request'
        ? text(context, '无法读取豆包签到活动', 'Could not read the Doubao check-in campaign')
        : outcome.reason === 'sign'
          ? text(context, '无法生成豆包请求签名', 'Could not sign the Doubao request')
          : text(context, `豆包没有接受这次签到${codeNote}`, `Doubao did not accept the check-in${codeNote}`)
      await pause(reason, outcome.serviceCode ?? outcome.reason)
    }
  }
  const scheduleHandler = (inWindow: boolean) => async (context: PluginCallFields): Promise<void> => {
    // A scheduled run is best-effort: expected failures must not trip Antumi's consecutive-failure pause.
    try { await runAutoCheckin(context, inWindow) } catch { /* recorded state or skipped; background schedule has no user-facing error */ }
  }
  const schedules: PluginSchedules = Object.fromEntries([
    ...AUTO_CHECKIN_SLOTS.map((slot) => [slot.id, scheduleHandler(true)]),
    ...AUTO_CATCHUP_SCHEDULES.map((slot) => [slot.id, scheduleHandler(false)])
  ])

  const commands: PluginCommands = {
    'reset-auto-checkin': async (_args, context) => {
      const cleared = await resetAutoCheckinPause(context.dataDir).catch(() => false)
      return {
        notice: cleared
          ? text(context, '已清除定时自动签到的暂停状态，后续定时会重新尝试', 'Scheduled auto check-in pause cleared; later runs will try again')
          : text(context, '定时自动签到当前没有暂停', 'Scheduled auto check-in is not paused')
      }
    }
  }

  return {
    quotas: {
      async doubao(context) {
        if (platform !== 'win32') throw new PluginError(text(context, '豆包额度目前仅支持 Windows', 'Doubao usage is only supported on Windows'))
        const session = await readSession().catch(() => null)
        if (session === 'unsupported-sign-in') throw new PluginError(text(context, '豆包额度目前仅支持 Windows', 'Doubao usage is only supported on Windows'))
        if (!session) throw new PluginError(text(context, '没有找到豆包 CLI 登录态，请先在终端运行 doubao login', 'No Doubao CLI sign-in was found; run doubao login in a terminal first'))
        try {
          const quota = await readQuota(session, { signal: context.signal, fetchImpl: deps.fetchImpl })
          return { subject: session.userId, plan: quota.plan, wallet: { balance: quota.balance } }
        } catch (error) {
          throw quotaError(error, context)
        }
      }
    },
    checkins: {
      daily: {
        async inspect(context) {
          if (platform !== 'win32') return { state: 'needs_action', message: text(context, '豆包签到目前仅支持 Windows', 'Doubao check-in is only available on Windows') }
          const session = await readSession().catch(() => null)
          if (session === 'unsupported-sign-in' || !session) {
            return { state: 'needs_action', message: text(context, '没有找到豆包 CLI 登录态，请先在终端运行 doubao login', 'No Doubao CLI sign-in was found; run doubao login in a terminal first') }
          }
          const versions = await resolveVersions().catch(() => null)
          if (!versions) {
            return { state: 'needs_action', message: text(context, '请先在这台电脑上安装并打开一次豆包桌面端', 'Install the Doubao desktop app and open it once on this computer first') }
          }
          try {
            const status = await readStatus(session, versions, { signal: context.signal, fetchImpl: deps.fetchImpl })
            if (!status.active) return { state: 'inactive' }
            const serviceDay = serviceDayOf(status, now())
            return {
              state: status.checkedIn ? 'done' : 'available',
              subject: session.userId,
              serviceDay,
              ...(status.streakDays !== null ? { streakDays: status.streakDays } : {})
            }
          } catch (error) {
            if (error instanceof DoubaoError && error.kind === 'auth-expired') {
              return { state: 'needs_action', message: text(context, '豆包登录已过期，请在终端重新运行 doubao login', 'Your Doubao sign-in has expired; run doubao login again in a terminal') }
            }
            return { state: 'unknown', message: text(context, '暂时查不到豆包签到状态', 'Could not read Doubao check-in status right now') }
          }
        },
        async claim({ expectedSubject, expectedDay, ...context }) {
          if (platform !== 'win32') return { state: 'failed', message: text(context, '豆包签到目前仅支持 Windows', 'Doubao check-in is only available on Windows') }
          const session = await readSession().catch(() => null)
          if (session === 'unsupported-sign-in' || !session) {
            return { state: 'failed', message: text(context, '没有找到豆包 CLI 登录态，未提交', 'No Doubao CLI sign-in was found; nothing was submitted') }
          }
          const today = shanghaiDay(now())
          if (session.userId !== expectedSubject || today !== expectedDay) {
            return { state: 'failed', subject: session.userId, message: text(context, '账号或日期已经变化，未提交', 'The account or day has changed; nothing was submitted') }
          }
          const versions = await resolveVersions().catch(() => null)
          if (!versions) {
            return { state: 'failed', subject: session.userId, message: text(context, '缺少豆包桌面端版本信息，未提交', 'The Doubao desktop app version is unavailable; nothing was submitted') }
          }
          let status: DoubaoStatusLookup
          try {
            status = await readStatus(session, versions, { signal: context.signal, fetchImpl: deps.fetchImpl })
          } catch (error) {
            if (error instanceof DoubaoError && error.kind === 'auth-expired') {
              return { state: 'failed', subject: session.userId, message: text(context, '豆包登录已过期，未提交', 'Your Doubao sign-in has expired; nothing was submitted') }
            }
            return { state: 'failed', subject: session.userId, message: text(context, '未能确认签到状态，未提交', 'Could not confirm the check-in state; nothing was submitted') }
          }
          if (!status.active) return { state: 'inactive' }
          if (status.checkedIn) {
            return {
              state: 'done',
              subject: session.userId,
              serviceDay: serviceDayOf(status, now()),
              ...(status.streakDays !== null ? { streakDays: status.streakDays } : {})
            }
          }
          const config = await resolveDesktop().catch(() => null)
          if (!config) {
            return { state: 'failed', subject: session.userId, message: text(context, '缺少豆包桌面端签名组件或设备信息，未提交', 'The Doubao desktop signing component or device parameters are unavailable; nothing was submitted') }
          }
          const fingerprint = await readFingerprint().catch(() => null)
          if (!fingerprint) {
            return { state: 'failed', subject: session.userId, message: text(context, '无法读取本机显示环境，未提交', 'Could not read this computer’s display environment; nothing was submitted') }
          }
          try {
            const outcome = await submit(session, config, status.group, fingerprint, {
              signal: context.signal,
              fetchImpl: deps.fetchImpl,
              ...(deps.sign ? { sign: deps.sign } : {})
            })
            switch (outcome.kind) {
              case 'claimed':
                return {
                  state: 'claimed',
                  subject: session.userId,
                  ...(outcome.lastCheckinDate && /^\d{4}-\d{2}-\d{2}$/.test(outcome.lastCheckinDate) ? { serviceDay: outcome.lastCheckinDate } : {}),
                  ...(outcome.streakDays !== null ? { streakDays: outcome.streakDays } : {}),
                  ...(outcome.rewardAmount !== null ? { reward: { amount: outcome.rewardAmount, unit: text(context, '积分', 'points') } } : {})
                }
              case 'done':
                return {
                  state: 'done',
                  subject: session.userId,
                  ...(outcome.lastCheckinDate && /^\d{4}-\d{2}-\d{2}$/.test(outcome.lastCheckinDate) ? { serviceDay: outcome.lastCheckinDate } : {}),
                  ...(outcome.streakDays !== null ? { streakDays: outcome.streakDays } : {})
                }
              case 'inactive':
                return { state: 'inactive' }
              case 'auth-expired':
                return { state: 'failed', subject: session.userId, message: text(context, '豆包登录已过期，未提交或未确认', 'Your Doubao sign-in has expired; the claim was not submitted or confirmed') }
              case 'failed': {
                const codeNote = outcome.serviceCode !== undefined ? text(context, `（错误码 ${outcome.serviceCode}）`, ` (code ${outcome.serviceCode})`) : ''
                const message = outcome.reason === 'request'
                  ? text(context, '无法读取豆包签到活动，未提交', 'Could not read the Doubao check-in campaign; nothing was submitted')
                  : outcome.reason === 'sign'
                    ? text(context, '无法生成豆包请求签名，未提交', 'Could not sign the Doubao request; nothing was submitted')
                    : text(context, `豆包没有接受这次签到，未提交${codeNote}`, `Doubao did not accept the check-in; nothing was submitted${codeNote}`)
                return { state: 'failed', subject: session.userId, message }
              }
              case 'unconfirmed':
                return { state: 'unconfirmed', subject: session.userId }
            }
          } catch {
            return { state: 'unconfirmed', subject: session.userId }
          }
        }
      }
    },
    schedules,
    commands
  }
}
