import { execFile } from 'node:child_process'
import os from 'node:os'
import { windowsPowerShell } from '../../../shared/doubao-auth.js'

// Values the bdms SDK reads from the browser environment. Hardware-dependent values are read from
// the real machine (screen bounds, CPU count, total memory, UI locale, process age) instead of the
// fixed numbers the old prototype used.

export type DoubaoFingerprint = {
  screenWidth: number
  screenHeight: number
  hardwareConcurrency: number
  deviceMemoryGiB: number
  platform: string
  language: string
  uptimeMs: number
}

export type ScreenMetrics = { width: number; height: number }

export type FingerprintDeps = {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  screenMetrics?: () => Promise<ScreenMetrics | null>
  cpus?: number
  totalMemory?: number
  language?: string
  uptimeMs?: number
}

const SCREEN_TIMEOUT_MS = 5_000

function queryScreen(env: NodeJS.ProcessEnv): Promise<ScreenMetrics | null> {
  return new Promise((resolve) => {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
      '[Console]::Out.Write("$($b.Width)x$($b.Height)")'
    ].join('; ')
    execFile(
      windowsPowerShell(env),
      ['-NoProfile', '-NonInteractive', '-Sta', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: SCREEN_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) {
          queryVideoController(env).then(resolve, () => resolve(null))
          return
        }
        const match = /(\d+)x(\d+)/.exec(stdout.trim())
        if (!match) {
          resolve(null)
          return
        }
        const width = Number(match[1])
        const height = Number(match[2])
        resolve(width > 0 && height > 0 ? { width, height } : null)
      }
    )
  })
}

function queryVideoController(env: NodeJS.ProcessEnv): Promise<ScreenMetrics | null> {
  return new Promise((resolve) => {
    const script = 'Get-CimInstance Win32_VideoController | Where-Object { $_.CurrentHorizontalResolution -gt 0 } | Select-Object -First 1 | ForEach-Object { [Console]::Out.Write("$($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution)") }'
    execFile(
      windowsPowerShell(env),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: SCREEN_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        const match = /(\d+)x(\d+)/.exec(stdout.trim())
        if (!match) {
          resolve(null)
          return
        }
        const width = Number(match[1])
        const height = Number(match[2])
        resolve(width > 0 && height > 0 ? { width, height } : null)
      }
    )
  })
}

export async function collectFingerprint(deps: FingerprintDeps = {}): Promise<DoubaoFingerprint | null> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return null
  const env = deps.env ?? process.env
  const screen = await (deps.screenMetrics ?? (() => queryScreen(env)))().catch(() => null)
  if (!screen) return null
  const cpus = deps.cpus ?? os.cpus().length
  const totalMemory = deps.totalMemory ?? os.totalmem()
  const language = deps.language ?? Intl.DateTimeFormat().resolvedOptions().locale
  if (cpus <= 0 || totalMemory <= 0 || !language) return null
  const deviceMemoryGiB = Math.max(1, Math.floor(totalMemory / 1024 ** 3))
  return {
    screenWidth: screen.width,
    screenHeight: screen.height,
    hardwareConcurrency: cpus,
    deviceMemoryGiB,
    platform: 'Win32',
    language,
    uptimeMs: deps.uptimeMs ?? Math.round(process.uptime() * 1000)
  }
}
