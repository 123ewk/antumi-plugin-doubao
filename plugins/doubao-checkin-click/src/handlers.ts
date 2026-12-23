import { PluginError, pickText, type PluginCallFields, type PluginCheckins, type PluginQuotas } from '@antumi/plugin-sdk'
import { pluginHome, readDoubaoCliSession, type DoubaoCliSession } from '../../../shared/doubao-auth.js'
import { resolveDoubaoClientVersions, type DoubaoClientVersions } from '../../../shared/doubao-client-versions.js'
import { DoubaoError } from '../../../shared/doubao-errors.js'
import { lookupDoubaoQuota } from '../../../shared/doubao-quota.js'
import { lookupDoubaoStatus, serviceDayOf, type DoubaoStatusDeps, type DoubaoStatusLookup } from '../../../shared/doubao-status.js'
import { shanghaiDay } from '../../../shared/doubao-time.js'
import {
  clickCheckinButton,
  closeDoubaoApp,
  hasRunningWithoutAccessibility,
  listDoubaoProcesses,
  resolveInstalledExecutable,
  type ClickAppDeps
} from './app.js'

export type ClickHandlerDeps = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  now?: () => number
  readSession?: () => Promise<DoubaoCliSession | 'unsupported-sign-in' | null>
  resolveVersions?: () => Promise<DoubaoClientVersions | null>
  lookupStatus?: (session: DoubaoCliSession, versions: DoubaoClientVersions, deps: DoubaoStatusDeps) => Promise<DoubaoStatusLookup>
  lookupQuota?: typeof lookupDoubaoQuota
  resolveExecutable?: () => Promise<string | null>
  listProcesses?: (signal?: AbortSignal) => Promise<Array<{ processId: number; commandLine: string }>>
  clickButton?: (executable: string, signal?: AbortSignal) => Promise<{ ok: true; clicked: true } | { ok: false; code: string }>
  closeApp?: () => Promise<boolean>
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

function text(context: Pick<PluginCallFields, 'locale'>, zh: string, en: string): string {
  return pickText({ 'zh-CN': zh, en }, context.locale)
}

function errorDetail(error: DoubaoError): string {
  const code = error.details.serviceCode
  return code !== undefined ? `（错误码 ${code}）` : ''
}

function receiverFields(status: DoubaoStatusLookup, subject: string) {
  if (!status.active) return {}
  return {
    subject,
    ...(status.lastCheckinDate && /^\d{4}-\d{2}-\d{2}$/.test(status.lastCheckinDate) ? { serviceDay: status.lastCheckinDate } : {}),
    ...(status.streakDays !== null ? { streakDays: status.streakDays } : {})
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function createHandlers(deps: ClickHandlerDeps = {}): { quotas: PluginQuotas; checkins: PluginCheckins } {
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const home = deps.home ?? pluginHome(env)
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? defaultSleep
  const appDeps: ClickAppDeps = { platform, env }
  const readSession = deps.readSession ?? (() => readDoubaoCliSession({ platform, env, home }))
  const resolveVersions = deps.resolveVersions ?? (() => resolveDoubaoClientVersions({ platform, env, home }))
  const readStatus = deps.lookupStatus ?? lookupDoubaoStatus
  const readQuota = deps.lookupQuota ?? lookupDoubaoQuota
  const resolveExecutable = deps.resolveExecutable ?? (() => resolveInstalledExecutable(appDeps))
  const listProcesses = deps.listProcesses ?? ((signal?: AbortSignal) => listDoubaoProcesses(appDeps, signal))
  const clickButton = deps.clickButton ?? ((executable: string, signal?: AbortSignal) => clickCheckinButton(executable, appDeps, signal))
  const closeApp = deps.closeApp ?? (() => closeDoubaoApp(appDeps))

  const quotaError = (error: unknown, context: PluginCallFields): PluginError => {
    if (error instanceof DoubaoError) {
      if (error.kind === 'auth-expired') return new PluginError(text(context, '豆包登录已过期，请在终端重新运行 doubao login', 'Your Doubao sign-in has expired; run doubao login again in a terminal'))
      if (error.kind === 'network' && context.signal.aborted) return new PluginError(text(context, '已取消', 'Canceled'))
      return new PluginError(text(context, `读取豆包额度失败${errorDetail(error)}，请稍后再试`, 'Could not read the Doubao balance — try again later'))
    }
    return new PluginError(text(context, '读取豆包额度失败，请稍后再试', 'Could not read the Doubao balance — try again later'))
  }

  const confirmAfterClick = async (
    session: DoubaoCliSession,
    versions: DoubaoClientVersions,
    context: PluginCallFields
  ): Promise<DoubaoStatusLookup | null> => {
    for (let attempt = 0; attempt < 12; attempt++) {
      await sleep(attempt === 0 ? 700 : 1200)
      if (context.signal.aborted) return null
      try {
        const status = await readStatus(session, versions, { signal: context.signal, fetchImpl: deps.fetchImpl, timeoutMs: 8000 })
        if (status.active && status.checkedIn) return status
        if (!status.active) return null
      } catch {
        // Keep polling until the claim deadline; a network blip right after the click is expected.
      }
    }
    return null
  }

  const clickError = (code: string, context: PluginCallFields): string => {
    switch (code) {
      case 'app-missing': return text(context, '没有找到豆包桌面端，未提交', 'The Doubao desktop app was not found; nothing was submitted')
      case 'accessibility-unavailable': return text(context, '豆包桌面端正在运行但没有开启辅助访问，请先完全退出豆包后重试，未提交', 'Doubao is running without accessibility enabled; quit it completely and try again; nothing was submitted')
      case 'button-not-found': return text(context, '没有在豆包桌面端里找到签到按钮，未提交', 'The check-in button was not found in Doubao; nothing was submitted')
      case 'launch-timeout':
      case 'window-timeout': return text(context, '豆包桌面端启动或主窗口显示超时，未提交', 'Doubao did not start or show its window in time; nothing was submitted')
      case 'click-failed': return text(context, '没有点击到豆包签到按钮，未提交', 'Could not click Doubao’s check-in button; nothing was submitted')
      default: return text(context, '自动点击签到失败，未确认结果', 'Could not click check-in automatically; the result is unconfirmed')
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
            if (status.checkedIn) {
              return { state: 'done', subject: session.userId, serviceDay, ...(status.streakDays !== null ? { streakDays: status.streakDays } : {}) }
            }
            const executable = await resolveExecutable().catch(() => null)
            if (!executable) {
              return { state: 'needs_action', message: text(context, '请先在这台电脑上安装豆包桌面端', 'Install the Doubao desktop app on this computer first') }
            }
            const processes = await listProcesses(context.signal).catch(() => null)
            if (processes === null) {
              return { state: 'unknown', message: text(context, '无法检查豆包桌面端状态，请稍后再试', 'Could not check the Doubao desktop app state; try again later') }
            }
            if (hasRunningWithoutAccessibility(processes)) {
              return { state: 'needs_action', message: text(context, '请先完全退出正在运行的豆包桌面端，再点签到', 'Quit the running Doubao desktop app completely, then try again') }
            }
            return { state: 'available', subject: session.userId, serviceDay, ...(status.streakDays !== null ? { streakDays: status.streakDays } : {}) }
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
          const executable = await resolveExecutable().catch(() => null)
          if (!executable) {
            return { state: 'failed', subject: session.userId, message: text(context, '没有找到豆包桌面端，未提交', 'The Doubao desktop app was not found; nothing was submitted') }
          }
          const processes = await listProcesses(context.signal).catch(() => null)
          if (processes === null) {
            return { state: 'failed', subject: session.userId, message: text(context, '无法检查豆包桌面端状态，未提交', 'Could not check the Doubao desktop app state; nothing was submitted') }
          }
          if (hasRunningWithoutAccessibility(processes)) {
            return { state: 'failed', subject: session.userId, message: text(context, '豆包桌面端正在运行，请先完全退出后再试，未提交', 'The Doubao desktop app is running; quit it completely and try again; nothing was submitted') }
          }

          const clicked = await clickButton(executable, context.signal).catch(() => ({ ok: false as const, code: 'automation-failed' }))
          if (!clicked.ok) {
            if (clicked.code === 'already-checked-in') {
              const confirm = await confirmAfterClick(session, versions, context)
              await closeApp().catch(() => false)
              if (confirm?.active && confirm.checkedIn) {
                return {
                  state: 'done',
                  subject: session.userId,
                  serviceDay: serviceDayOf(confirm, now()),
                  ...(confirm.streakDays !== null ? { streakDays: confirm.streakDays } : {}),
                  ...(confirm.rewardAmount !== null ? { reward: { amount: confirm.rewardAmount, unit: text(context, '积分', 'points') } } : {})
                }
              }
              return { state: 'unconfirmed', subject: session.userId }
            }
            if (clicked.code === 'automation-failed') {
              return { state: 'unconfirmed', subject: session.userId, message: clickError(clicked.code, context) }
            }
            return { state: 'failed', subject: session.userId, message: clickError(clicked.code, context) }
          }

          const confirmed = await confirmAfterClick(session, versions, context)
          if (!confirmed) {
            return { state: 'unconfirmed', subject: session.userId, message: text(context, '已点击签到，但暂时未能确认结果，请查看豆包客户端', 'Clicked check-in, but could not confirm the result yet; check the Doubao app') }
          }
          await closeApp().catch(() => false)
          if (!confirmed.active) return { state: 'inactive' }
          const fields = receiverFields(confirmed, session.userId)
          return {
            state: 'claimed',
            ...fields,
            ...(confirmed.rewardAmount !== null ? { reward: { amount: confirmed.rewardAmount, unit: text(context, '积分', 'points') } } : {})
          }
        }
      }
    }
  }
}
